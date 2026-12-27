import { DomainError } from "../shared/errors.ts";
import { getConfigService, type ResolvedNode } from "../config/index.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import { redactJsonSecrets, redactTextSecrets } from "./redaction.ts";

export interface SmrcApiResult {
  ok: boolean;
  dryRun: boolean;
  nodeId: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  url: string;
  httpStatus?: number;
  body?: unknown;
  payload?: unknown;
}

interface AuthOptions {
  token?: string;
}

export interface UpsertRoomOptions extends AuthOptions {
  roomCode: string;
  payload: Record<string, unknown>;
  method?: "POST" | "PUT";
  dryRun?: boolean;
  allowWrite?: boolean;
}

export interface HardwareConfigFilter extends AuthOptions {
  gatewayId?: string;
}

export interface DeleteHardwareConfigsOptions extends AuthOptions {
  gatewayId?: string;
  configId?: string | number;
  dryRun?: boolean;
  allowWrite?: boolean;
}

export interface TriggerSetupOptions extends AuthOptions {
  gatewayId: string;
  payload?: Record<string, unknown>;
  endpoint?: string;
  dryRun?: boolean;
  allowWrite?: boolean;
}

export interface TriggerTelemetryOptions extends AuthOptions {
  gatewayId: string;
  dryRun?: boolean;
  allowWrite?: boolean;
}

interface RawHttpResult {
  httpStatus: number;
  bodyText: string;
  curlError?: string;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const DEFAULT_API_TOKEN_ENV = "SMRC_API_TOKEN";
const DEFAULT_API_USER_ENV = "SMRC_API_USER";
const DEFAULT_API_PASSWORD_ENV = "SMRC_API_PASSWORD";
const CURL_ATTEMPTS = 3;

function assertSafeSegment(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || !SAFE_SEGMENT_RE.test(trimmed)) {
    throw new DomainError("INVALID_ARGUMENT", `${label} không hợp lệ: ${value}`, {
      hint: "Chỉ dùng chữ, số, '.', '_', '-'.",
    });
  }
  return trimmed;
}

function assertWritableOrDryRun(
  node: ResolvedNode,
  options: { allowWrite?: boolean; dryRun?: boolean },
  action: string,
): void {
  if (options.dryRun) return;
  if (node.access === "ro" && !options.allowWrite) {
    throw new DomainError(
      "READONLY_NODE",
      `Node ${node.cluster}/${node.id} là read-only; từ chối ${action}`,
      {
        hint: "Truyền allow_write=true nếu bạn có chủ đích ghi node RO, hoặc dry_run=true để xem kế hoạch.",
        retryWith: { allow_write: true },
      },
    );
  }
}

function normalizeBasePath(raw: string | undefined): string {
  const base = (raw ?? "/api/v1").trim();
  if (!base.startsWith("/") || /[\s\r\n\0]/.test(base)) {
    throw new DomainError("INVALID_ARGUMENT", `apiBasePath không hợp lệ: ${base}`);
  }
  return base.replace(/\/+$/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractAccessToken(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const data = body.data;
  if (isRecord(data) && typeof data.token === "string" && data.token.trim()) {
    return data.token.trim();
  }
  if (typeof body.token === "string" && body.token.trim()) {
    return body.token.trim();
  }
  return undefined;
}

export class SmrcAdminService {
  resolveBaseUrl(node: ResolvedNode): string {
    const basePath = normalizeBasePath(node.smrc?.apiBasePath);
    return `http://127.0.0.1:${node.tomcat.httpPort}${basePath}`;
  }

  private envValue(name: string | undefined): string | undefined {
    if (!name) return undefined;
    try {
      return getConfigService().envValue(name);
    } catch {
      return undefined;
    }
  }

  private requestRaw(
    node: ResolvedNode,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
    bearerToken?: string,
  ): RawHttpResult {
    const scriptLines = [
      "set -eu",
      "umask 077",
      "T=$(mktemp -d)",
      "trap 'rm -rf \"$T\"' EXIT",
      `URL=${shQuote(url)}`,
      `METHOD=${shQuote(method)}`,
    ];

    const curlArgs = [
      "curl -sS -o \"$T/body.out\" -w '%{http_code}' --connect-timeout 10 --max-time 30 -X \"$METHOD\"",
      "-H 'Accept: application/json'",
    ];

    if (bearerToken) {
      scriptLines.push(`printf 'Authorization: Bearer %s\\n' ${shQuote(bearerToken)} > "$T/auth.hdr"`);
      curlArgs.push("-H @\"$T/auth.hdr\"");
    }

    if (payload !== undefined) {
      const jsonBody = JSON.stringify(payload);
      scriptLines.push(`printf '%s' ${shQuote(jsonBody)} > "$T/req.json"`);
      curlArgs.push("-H 'Content-Type: application/json' --data-binary @\"$T/req.json\"");
    }

    scriptLines.push(
      "ATTEMPT=0",
      "while :; do",
      `  CODE=$(${curlArgs.join(" ")} "$URL" 2>"$T/curl.err" || echo 000)`,
      '  if [ "$CODE" != "000" ]; then break; fi',
      `  if [ "$ATTEMPT" -ge ${CURL_ATTEMPTS - 1} ]; then break; fi`,
      "  ATTEMPT=$((ATTEMPT+1))",
      "  sleep 1",
      "done",
      "printf '__HTTP_STATUS__:%s\\n' \"$CODE\"",
      "cat \"$T/body.out\" 2>/dev/null || true",
      'if [ "$CODE" = "000" ]; then printf \'\\n__CURL_ERROR__:%s\\n\' "$(tr \'\\n\' \' \' < "$T/curl.err" 2>/dev/null | head -c 300)"; fi',
    );

    const transport = getTransportService().forNode(node);
    const res = transport.run(`sh -lc ${shQuote(scriptLines.join("\n"))}`, {
      check: false,
      capture: true,
    });

    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `SMRC API ${method} ${url} thất bại trên ${node.id}`, {
        details: {
          status: res.status,
          stderr: redactTextSecrets(res.stderr.trim()),
        },
      });
    }

    let httpStatus = 0;
    let curlError: string | undefined;
    const bodyLines: string[] = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.startsWith("__HTTP_STATUS__:")) {
        httpStatus = Number(line.slice("__HTTP_STATUS__:".length).trim()) || 0;
        continue;
      }
      if (line.startsWith("__CURL_ERROR__:")) {
        const text = line.slice("__CURL_ERROR__:".length).trim();
        if (text) curlError = text;
        continue;
      }
      bodyLines.push(line);
    }
    return {
      httpStatus,
      bodyText: bodyLines.join("\n").trim(),
      ...(curlError !== undefined ? { curlError } : {}),
    };
  }

  private parseBody(bodyText: string): unknown {
    if (!bodyText) return undefined;
    try {
      return redactJsonSecrets(JSON.parse(bodyText));
    } catch {
      return redactTextSecrets(bodyText);
    }
  }

  private signIn(node: ResolvedNode, username: string, password: string): string {
    const url = `${this.resolveBaseUrl(node)}/auth/signin`;
    const res = this.requestRaw(node, "POST", url, { username, password });
    if (res.httpStatus === 0) {
      throw new DomainError("TRANSPORT_ERROR", `Không kết nối được SMRC API đăng nhập (${url}) trên ${node.id}`, {
        hint: "Tomcat/SMRC có thể đang khởi động hoặc restart. Kiểm tra health/logs rồi thử lại.",
        details: {
          httpStatus: 0,
          url,
          ...(res.curlError ? { curlError: redactTextSecrets(res.curlError) } : {}),
        },
      });
    }
    let rawParsed: unknown;
    try {
      rawParsed = res.bodyText ? JSON.parse(res.bodyText) : undefined;
    } catch {
      rawParsed = undefined;
    }
    const safeBody = this.parseBody(res.bodyText);
    if (res.httpStatus < 200 || res.httpStatus >= 300) {
      throw new DomainError("AUTH_ERROR", `Đăng nhập SMRC API thất bại (HTTP ${res.httpStatus}) trên ${node.id}`, {
        hint: "Kiểm tra SMRC_API_USER/SMRC_API_PASSWORD hoặc node.smrc.apiUserEnv/apiPasswordEnv.",
        details: { httpStatus: res.httpStatus, url, ...(safeBody !== undefined ? { body: safeBody } : {}) },
      });
    }
    const token = extractAccessToken(rawParsed);
    if (!token) {
      throw new DomainError(
        "AUTH_ERROR",
        `SMRC signin không trả về access token (HTTP ${res.httpStatus}) trên ${node.id}`,
        {
          hint: "Tài khoản có thể yêu cầu MFA hoặc phản hồi khác định dạng; dùng SMRC_API_TOKEN (smrc.apiTokenEnv) hoặc truyền token trực tiếp.",
          details: { httpStatus: res.httpStatus, url, ...(safeBody !== undefined ? { body: safeBody } : {}) },
        },
      );
    }
    return token;
  }

  private resolveToken(node: ResolvedNode, explicitToken?: string): { token?: string; source: string } {
    if (explicitToken && explicitToken.trim()) {
      return { token: explicitToken.trim(), source: "explicit" };
    }
    const token = this.envValue(node.smrc?.apiTokenEnv ?? DEFAULT_API_TOKEN_ENV);
    if (token) return { token, source: "token_env" };
    const username = this.envValue(node.smrc?.apiUserEnv ?? DEFAULT_API_USER_ENV);
    const password = this.envValue(node.smrc?.apiPasswordEnv ?? DEFAULT_API_PASSWORD_ENV);
    if (username && password) {
      return { token: this.signIn(node, username, password), source: "signin" };
    }
    return { source: "none" };
  }

  private executeHttp(
    node: ResolvedNode,
    method: "GET" | "POST" | "PUT" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
    options: AuthOptions = {},
  ): SmrcApiResult {
    const auth = this.resolveToken(node, options.token);
    const res = this.requestRaw(node, method, url, payload, auth.token);
    const parsedBody = this.parseBody(res.bodyText);

    if (res.httpStatus === 0) {
      throw new DomainError("TRANSPORT_ERROR", `Không kết nối được SMRC API ${method} ${url} trên ${node.id}`, {
        hint: "Tomcat/SMRC có thể đang khởi động hoặc restart (đã thử lại ngắn). Chạy health/logs để kiểm tra rồi thử lại.",
        details: {
          httpStatus: 0,
          url,
          ...(res.curlError ? { curlError: redactTextSecrets(res.curlError) } : {}),
        },
      });
    }

    if (res.httpStatus === 401 || res.httpStatus === 403) {
      const hint =
        auth.source === "none"
          ? "SMRC API yêu cầu xác thực. Cấu hình SMRC_API_TOKEN (node.smrc.apiTokenEnv) hoặc SMRC_API_USER + SMRC_API_PASSWORD (node.smrc.apiUserEnv/apiPasswordEnv), hoặc truyền token trong tham số tool."
          : auth.source === "signin"
            ? "Đăng nhập bằng user/password thành công nhưng token bị SMRC từ chối; kiểm tra quyền tài khoản hoặc dùng SMRC_API_TOKEN."
            : "Token SMRC API không hợp lệ hoặc đã hết hạn; cập nhật token hoặc dùng SMRC_API_USER/SMRC_API_PASSWORD để tự đăng nhập.";
      throw new DomainError(
        "AUTH_ERROR",
        `SMRC API ${method} ${url} trả về HTTP ${res.httpStatus} (cần xác thực) trên ${node.id}`,
        {
          hint,
          details: {
            httpStatus: res.httpStatus,
            url,
            authSource: auth.source,
            ...(parsedBody !== undefined ? { body: parsedBody } : {}),
          },
        },
      );
    }

    return {
      ok: res.httpStatus >= 200 && res.httpStatus < 300,
      dryRun: false,
      nodeId: node.id,
      method,
      url,
      httpStatus: res.httpStatus,
      ...(parsedBody !== undefined ? { body: parsedBody } : {}),
    };
  }

  listRooms(node: ResolvedNode, options: AuthOptions = {}): SmrcApiResult {
    const url = `${this.resolveBaseUrl(node)}/rooms`;
    return this.executeHttp(node, "GET", url, undefined, options);
  }

  upsertRoom(node: ResolvedNode, options: UpsertRoomOptions): SmrcApiResult {
    const roomCode = assertSafeSegment(options.roomCode, "roomCode");
    const method = options.method ?? "POST";
    if (method !== "POST" && method !== "PUT") {
      throw new DomainError("INVALID_ARGUMENT", `method phải là POST hoặc PUT, nhận: ${String(method)}`);
    }
    assertWritableOrDryRun(node, options, `upsertRoom(${roomCode})`);
    const base = this.resolveBaseUrl(node);
    const url = method === "PUT" ? `${base}/rooms/${roomCode}` : `${base}/rooms`;
    const body = { roomCode, ...options.payload };
    if (options.dryRun) {
      return { ok: true, dryRun: true, nodeId: node.id, method, url, payload: redactJsonSecrets(body) };
    }
    return this.executeHttp(node, method, url, body, options);
  }

  listHardwareConfigs(node: ResolvedNode, options: HardwareConfigFilter = {}): SmrcApiResult {
    const base = this.resolveBaseUrl(node);
    let url = `${base}/hardware-configs`;
    if (options.gatewayId) {
      const gw = assertSafeSegment(options.gatewayId, "gatewayId");
      url = `${url}?gatewayId=${encodeURIComponent(gw)}`;
    }
    return this.executeHttp(node, "GET", url, undefined, options);
  }

  deleteHardwareConfigs(node: ResolvedNode, options: DeleteHardwareConfigsOptions): SmrcApiResult {
    if (!options.gatewayId && options.configId === undefined) {
      throw new DomainError("INVALID_ARGUMENT", "Cần truyền gatewayId hoặc configId để xóa hardware-configs");
    }
    assertWritableOrDryRun(node, options, "deleteHardwareConfigs");
    const base = this.resolveBaseUrl(node);
    let url: string;
    if (options.configId !== undefined) {
      const id = assertSafeSegment(String(options.configId), "configId");
      url = `${base}/hardware-configs/${id}`;
    } else {
      const gw = assertSafeSegment(options.gatewayId!, "gatewayId");
      url = `${base}/hardware-configs/gateway/${gw}`;
    }
    if (options.dryRun) {
      return { ok: true, dryRun: true, nodeId: node.id, method: "DELETE", url };
    }
    return this.executeHttp(node, "DELETE", url, undefined, options);
  }

  triggerSetup(node: ResolvedNode, options: TriggerSetupOptions): SmrcApiResult {
    const gw = assertSafeSegment(options.gatewayId, "gatewayId");
    assertWritableOrDryRun(node, options, `triggerSetup(${gw})`);
    const base = this.resolveBaseUrl(node);
    const suffix = options.endpoint
      ? (options.endpoint.startsWith("/") ? options.endpoint : `/${options.endpoint}`)
      : `/hardware-configs/setup/gateway/${gw}`;
    if (/[\s\r\n\0]/.test(suffix)) {
      throw new DomainError("INVALID_ARGUMENT", `endpoint không hợp lệ: ${options.endpoint}`);
    }
    const url = `${base}${suffix}`;
    const payload = options.payload ?? { gatewayId: gw };
    if (options.dryRun) {
      return { ok: true, dryRun: true, nodeId: node.id, method: "POST", url, payload: redactJsonSecrets(payload) };
    }
    return this.executeHttp(node, "POST", url, payload, options);
  }

  triggerTelemetry(node: ResolvedNode, options: TriggerTelemetryOptions): SmrcApiResult {
    const gw = assertSafeSegment(options.gatewayId, "gatewayId");
    assertWritableOrDryRun(node, options, `triggerTelemetry(${gw})`);
    const url = `${this.resolveBaseUrl(node)}/telemetries/gateway/${gw}`;
    if (options.dryRun) {
      return { ok: true, dryRun: true, nodeId: node.id, method: "POST", url };
    }
    return this.executeHttp(node, "POST", url, undefined, options);
  }
}

export const smrcAdminService = new SmrcAdminService();
