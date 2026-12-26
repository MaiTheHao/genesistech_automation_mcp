import fs from "node:fs";
import path from "node:path";
import { DomainError } from "../shared/errors.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import type { ResolvedNode } from "../config/index.ts";
import { runtimeService } from "../runtime/index.ts";
import { escapeXmlAttr, redactXmlAttributes, redactTextSecrets } from "./redaction.ts";

export interface TelemetrySourceStatus {
  source: string;
  processed?: number;
  total?: number;
  ok?: boolean;
  raw: string;
}

export interface GetTelemetryStatusOptions {
  lines?: number;
  file?: string;
}

export interface GetTelemetryStatusResult {
  nodeId: string;
  file: string;
  lastRunAt?: string;
  gatewaysExpected?: number;
  sources: TelemetrySourceStatus[];
  errorCount: number;
  recentLines: string[];
}

export interface GetContextConfigOptions {
  context?: string;
  key?: string;
}

export interface ContextParam {
  name: string;
  value: string;
  override?: string;
  tag: "Parameter" | "Environment" | "Resource";
  redacted: boolean;
}

export interface GetContextConfigResult {
  nodeId: string;
  context: string;
  path: string;
  params: ContextParam[];
}

export interface SetContextConfigOptions {
  context?: string;
  set: Record<string, string>;
  noRestart?: boolean;
  dryRun?: boolean;
  allowWrite?: boolean;
  timeoutSeconds?: number;
}

export interface SetContextConfigChange {
  name: string;
  before: string | null;
  after: string;
  action: "update" | "insert";
}

export interface SetContextConfigResult {
  ok: boolean;
  dryRun: boolean;
  nodeId: string;
  context: string;
  path: string;
  changes: SetContextConfigChange[];
  backupPath?: string;
  restarted: boolean;
  ready?: unknown;
}

export interface RateLimitProbeOptions {
  path?: string;
  count?: number;
}

export interface RateLimitProbeResult {
  nodeId: string;
  url: string;
  count: number;
  statusCounts: Record<string, number>;
  rateLimited: boolean;
  elapsedMs: number;
}

function validateContextName(raw: string | undefined, fallback = "ROOT"): string {
  const context = (raw ?? fallback).trim();
  if (!context) {
    throw new DomainError("INVALID_ARGUMENT", "context không được rỗng");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(context)) {
    throw new DomainError("INVALID_ARGUMENT", `context không hợp lệ: ${context}`, {
      hint: "Chỉ dùng chữ/số/._-",
    });
  }
  return context;
}

function validateLines(raw: number | undefined): number {
  const lines = raw ?? 1500;
  if (!Number.isInteger(lines) || lines < 1 || lines > 20000) {
    throw new DomainError("INVALID_ARGUMENT", `lines không hợp lệ: ${String(raw)}`, {
      hint: "lines phải là số nguyên trong [1,20000]",
    });
  }
  return lines;
}

function validateCount(raw: number | undefined): number {
  const count = raw ?? 70;
  if (!Number.isInteger(count) || count < 1 || count > 200) {
    throw new DomainError("INVALID_ARGUMENT", `count không hợp lệ: ${String(raw)}`, {
      hint: "count phải là số nguyên trong [1,200]",
    });
  }
  return count;
}

function validatePath(raw: string | undefined): string {
  const p = (raw ?? "/api/v1/public/time").trim();
  if (!/^\/[A-Za-z0-9._~:\/?#[\]@!$&'()*+,;=%-]+$/.test(p)) {
    throw new DomainError("INVALID_ARGUMENT", `path không hợp lệ: ${p}`, {
      hint: "path phải bắt đầu bằng / và chỉ chứa ký tự URL an toàn",
    });
  }
  return p;
}

function assertWritableOrDryRun(node: ResolvedNode, options: { allowWrite?: boolean; dryRun?: boolean }, action: string): void {
  if (options.dryRun) return;
  if (node.access === "ro" && !options.allowWrite) {
    throw new DomainError(
      "READONLY_NODE",
      `Node ${node.cluster}/${node.id} là read-only; từ chối ${action}`,
      { hint: "Truyền allow_write=true nếu bạn có chủ đích ghi node RO.", retryWith: { allow_write: true } },
    );
  }
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function parseTimestampPrefix(line: string): string | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)/.exec(line);
  return m?.[1];
}

function parseSources(lines: string[]): TelemetrySourceStatus[] {
  const bySource = new Map<string, TelemetrySourceStatus>();
  for (const line of lines) {
    const m = /Source\s*\[([^\]]+)\]/.exec(line);
    if (!m) continue;
    const source = m[1]!.trim();
    const entry: TelemetrySourceStatus = bySource.get(source) ?? { source, raw: line };
    entry.raw = line;
    const ok = /\bok\b/i.test(line) && !/failed|error/i.test(line);
    const failed = /failed|error/i.test(line);
    if (ok) entry.ok = true;
    if (failed) entry.ok = false;
    const p1 = /processed\s*[=: ]\s*(\d+)\s*(?:\/|of)\s*(\d+)/i.exec(line);
    if (p1) {
      entry.processed = Number(p1[1]);
      entry.total = Number(p1[2]);
      if (entry.ok === undefined) entry.ok = entry.processed === entry.total;
    } else {
      const p2 = /processed\s*[=:]\s*(\d+)/i.exec(line);
      const t2 = /total\s*[=:]\s*(\d+)/i.exec(line);
      if (p2) entry.processed = Number(p2[1]);
      if (t2) entry.total = Number(t2[1]);
      if (entry.ok === undefined && entry.processed !== undefined && entry.total !== undefined) {
        entry.ok = entry.processed === entry.total && !failed;
      }
    }
    bySource.set(source, entry);
  }
  return [...bySource.values()];
}

function parseGatewaysExpected(lines: string[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    const m = /(\d+)\s+gateways?\s+expected/i.exec(line) ?? /gatewaysExpected\s*[=:]\s*(\d+)/i.exec(line);
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function parseLastRunAt(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (/Starting batch collection|GLOBAL_TELEMETRY_COLLECTION_JOB/i.test(line)) {
      return parseTimestampPrefix(line) ?? line.trim().slice(0, 64);
    }
  }
  return undefined;
}

function extractXmlAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  // match key="value" or key='value'
  const re = /([A-Za-z_][A-Za-z0-9:_.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    const key = m[1]!;
    const val = m[2] ?? m[3] ?? "";
    attrs[key] = val;
  }
  return attrs;
}

function parseContextParams(xml: string): ContextParam[] {
  const params: ContextParam[] = [];
  const tagRe = /<(Parameter|Environment|Resource)\b([^>]*?)(?:\/?>)/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xml)) !== null) {
    const tag = m[1] as "Parameter" | "Environment" | "Resource";
    const attrs = extractXmlAttributes(m[0]!);
    const name = attrs.name ?? attrs.key ?? "";
    if (!name) continue;
    // determine if sensitive by name or any sensitive attribute key
    const nameSensitive = /(secret|pass|password|token|jwt|api[_-]?key|private)/i.test(name);
    const redactedAttrs = redactXmlAttributes(attrs);
    // value is the main payload
    let value = redactedAttrs.value ?? redactedAttrs.secret ?? redactedAttrs.password ?? "";
    if (nameSensitive) {
      if ("value" in attrs) value = "<REDACTED>";
      else if ("secret" in attrs) value = "<REDACTED>";
      else if ("password" in attrs) value = "<REDACTED>";
    }
    // For Resource, show useful non-secret attrs compactly
    if (tag === "Resource") {
      const parts: string[] = [];
      for (const [k, v] of Object.entries(redactedAttrs)) {
        if (k === "name") continue;
        parts.push(`${k}=${v}`);
      }
      value = parts.join(" ");
      if (nameSensitive) {
        // keep name redaction signal but resource summary already redacted per attr
      }
    }
    const isRedacted = nameSensitive || Object.entries(attrs).some(([k, v]) => redactXmlAttributes({ [k]: v })[k] !== v);
    const entry: ContextParam = { name, value, tag, redacted: isRedacted };
    if (attrs.override !== undefined) entry.override = redactedAttrs.override;
    params.push(entry);
  }
  return params;
}

export class SmrcService {
  getTelemetryStatus(node: ResolvedNode, options: GetTelemetryStatusOptions = {}): GetTelemetryStatusResult {
    const lines = validateLines(options.lines);
    const fileName = (options.file ?? "application.log").trim();
    if (!fileName || fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) {
      throw new DomainError("INVALID_ARGUMENT", `file không hợp lệ: ${options.file ?? ""}`, {
        hint: "Chỉ truyền tên file log, không truyền đường dẫn.",
      });
    }
    const logPath = path.posix.join(node.tomcat.logsDir, fileName);
    const grepPattern = "GLOBAL_TELEMETRY_COLLECTION_JOB|Starting batch collection|Source \\[|Failed|ERROR";
    const cmd = `tail -n ${lines} ${shQuote(logPath)} 2>/dev/null | grep -E ${shQuote(grepPattern)} || true`;
    const transport = getTransportService().forNode(node);
    const res = transport.run(cmd, { check: false, capture: true });
    if (res.status !== 0) {
      // tail/grep with || true should not fail, but be safe
      throw new DomainError("TRANSPORT_ERROR", `Không đọc được telemetry status trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }
    const recentLines = res.stdout
      .split(/\r?\n/)
      .filter((l) => l.trim().length > 0)
      .map((l) => redactTextSecrets(l));
    const errorCount = recentLines.filter((l) => /\b(Failed|ERROR)\b/i.test(l)).length;
    const sources = parseSources(recentLines);
    const lastRunAt = parseLastRunAt(recentLines);
    const gatewaysExpected = parseGatewaysExpected(recentLines);

    return {
      nodeId: node.id,
      file: fileName,
      ...(lastRunAt !== undefined ? { lastRunAt } : {}),
      ...(gatewaysExpected !== undefined ? { gatewaysExpected } : {}),
      sources,
      errorCount,
      recentLines,
    };
  }

  getContextConfig(node: ResolvedNode, options: GetContextConfigOptions = {}): GetContextConfigResult {
    const context = validateContextName(options.context, "ROOT");
    const xmlPath = path.posix.join(node.tomcat.configDir, "Catalina", "localhost", `${context}.xml`);
    const transport = getTransportService().forNode(node);
    const res = transport.run(`sudo -n cat ${shQuote(xmlPath)}`, { check: false, capture: true });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `Không đọc được context config ${xmlPath} trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }
    const xml = res.stdout;
    let params = parseContextParams(xml);
    if (options.key) {
      const key = options.key.trim();
      params = params.filter((p) => p.name === key);
    }
    return { nodeId: node.id, context, path: xmlPath, params };
  }

  async setContextConfig(node: ResolvedNode, options: SetContextConfigOptions): Promise<SetContextConfigResult> {
    const context = validateContextName(options.context, "ROOT");
    const setEntries = Object.entries(options.set ?? {});
    if (setEntries.length === 0) {
      throw new DomainError("INVALID_ARGUMENT", "set không được rỗng", {
        hint: "Truyền ít nhất một cặp key=value",
      });
    }
    for (const [key, value] of setEntries) {
      if (!/^[A-Za-z0-9._-]+$/.test(key)) {
        throw new DomainError("INVALID_ARGUMENT", `Key không hợp lệ: ${key}`, {
          hint: "Key chỉ gồm chữ/số/._-",
        });
      }
      if (typeof value !== "string") {
        throw new DomainError("INVALID_ARGUMENT", `Giá trị của ${key} phải là string`);
      }
      if (/[\r\n\0]/.test(value)) {
        throw new DomainError("INVALID_ARGUMENT", `Giá trị của ${key} chứa ký tự không hợp lệ (CR/LF/NUL)`);
      }
    }

    assertWritableOrDryRun(node, options, "setContextConfig");

    const xmlPath = path.posix.join(node.tomcat.configDir, "Catalina", "localhost", `${context}.xml`);
    const transport = getTransportService().forNode(node);

    // Read current XML (needed for both dryRun diff and real update; dryRun still must not mutate but spec says "dryRun returns before/after diff with zero mutations" - it doesn't forbid reads; but says "zero transport calls" in pushConfig; for setContextConfig it says "dryRun returns before/after diff with zero mutations" - no explicit zero transport calls, but safer to read? Wait - need to be precise.)
    // Spec: "dryRun returns before/after diff with zero mutations. Real run backs up..." It does NOT say zero transport calls. But to compute diff we must read. That implies read is ok.
    const res = transport.run(`sudo -n cat ${shQuote(xmlPath)}`, { check: false, capture: true });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `Không đọc được ${xmlPath} trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }
    const original = res.stdout;
    if (!original.includes("<Context") || !original.includes("</Context>")) {
      throw new DomainError("XML_INVALID", `File ${xmlPath} không phải Context XML hợp lệ`, {
        details: { path: xmlPath },
      });
    }

    let updated = original;
    const changes: SetContextConfigChange[] = [];
    for (const [name, value] of setEntries) {
      const escapedName = escapeXmlAttr(name);
      const escapedValue = escapeXmlAttr(value);
      // Match Parameter tag with this name (name attr can appear in any position)
      const paramRe = new RegExp(`(<Parameter\\b[^>]*\\bname\\s*=\\s*(?:\"${escapeRegExp(escapedName)}\"|'${escapeRegExp(escapedName)}')[^>]*)(\\/?>)`, "i");
      const existing = paramRe.exec(updated);
      if (existing) {
        const oldAttrs = extractXmlAttributes(existing[0]!);
        const before = oldAttrs.value ?? null;
        // Rebuild tag preserving other attrs except value; simplest: replace value attr or add it
        let newTag = existing[0]!;
        if (/\bvalue\s*=\s*(?:"[^"]*"|'[^']*')/.test(newTag)) {
          newTag = newTag.replace(/\bvalue\s*=\s*(?:"[^"]*"|'[^']*')/, `value="${escapedValue}"`);
        } else {
          newTag = newTag.replace(/(\s*\/?>)$/, ` value="${escapedValue}"$1`);
        }
        updated = updated.replace(existing[0]!, newTag);
        changes.push({ name, before, after: value, action: "update" });
      } else {
        const insert = `  <Parameter name="${escapedName}" value="${escapedValue}" override="false"/>`;
        updated = updated.replace(/<\/Context\s*>/i, `${insert}\n</Context>`);
        changes.push({ name, before: null, after: value, action: "insert" });
      }
    }

    if (options.dryRun) {
      return { ok: true, dryRun: true, nodeId: node.id, context, path: xmlPath, changes, restarted: false };
    }

    const stamp = timestamp();
    const backupPath = path.posix.join(node.deploy.backupDir, stamp, `${context}.xml`);
    const localTmp = path.join(process.env.TMPDIR ?? "/tmp/opencode", `genesistech-ctx-${process.pid}-${Date.now()}.xml`);
    // write local tmp
    await fs.promises.mkdir(path.dirname(localTmp), { recursive: true });
    await fs.promises.writeFile(localTmp, updated, { mode: 0o600 });

    const remoteTmp = `/tmp/genesistech-ctx-${process.pid}-${Date.now()}-${context}.xml`;
    transport.uploadFile(localTmp, remoteTmp);
    try { await fs.promises.unlink(localTmp); } catch { /* ignore */ }

    const script = [
      "set -eu",
      `sudo -n mkdir -p ${shQuote(path.posix.dirname(xmlPath))} ${shQuote(path.posix.dirname(backupPath))}`,
      `if sudo -n test -f ${shQuote(xmlPath)}; then sudo -n cp -a ${shQuote(xmlPath)} ${shQuote(backupPath)}; fi`,
      `sudo -n cp ${shQuote(remoteTmp)} ${shQuote(xmlPath)}`,
      `sudo -n chown ${shQuote(`${node.tomcat.user}:${node.tomcat.group}`)} ${shQuote(xmlPath)}`,
      "sudo -n chmod 0640 " + shQuote(xmlPath),
      `rm -f ${shQuote(remoteTmp)}`,
    ].join("\n");
    const installRes = transport.run(`sh -lc ${shQuote(script)}`, { check: false, capture: true });
    if (installRes.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `Cập nhật ${xmlPath} thất bại trên ${node.id}`, {
        details: { status: installRes.status, stderr: installRes.stderr.trim() },
      });
    }

    let restarted = false;
    let ready: unknown = undefined;
    if (!options.noRestart) {
      const ctl = await runtimeService.controlService(node, "restart", {
        allowWrite: true,
        timeoutSeconds: options.timeoutSeconds ?? 180,
      });
      restarted = true;
      ready = { active: ctl.active, probes: ctl.probes };
    }

    return { ok: true, dryRun: false, nodeId: node.id, context, path: xmlPath, changes, backupPath, restarted, ...(ready ? { ready } : {}) };
  }

  rateLimitProbe(node: ResolvedNode, options: RateLimitProbeOptions = {}): RateLimitProbeResult {
    const reqPath = validatePath(options.path);
    const count = validateCount(options.count);
    const url = `http://127.0.0.1:${node.tomcat.httpPort}${reqPath}`;

    // Bounded loop on node to avoid per-request transport overhead while still bounded.
    const script = [
      "set -eu",
      `URL=${shQuote(url)}`,
      `COUNT=${count}`,
      "i=0",
      "START=$(date +%s%3N 2>/dev/null || python3 -c 'import time; print(int(time.time()*1000))' 2>/dev/null || echo 0)",
      "while [ $i -lt $COUNT ]; do",
      "  CODE=$(curl -s -o /dev/null -w '%{http_code}' \"$URL\" || echo 000)",
      "  printf '%s\\n' \"$CODE\"",
      "  i=$((i+1))",
      "done",
      "END=$(date +%s%3N 2>/dev/null || python3 -c 'import time; print(int(time.time()*1000))' 2>/dev/null || echo 0)",
      "printf '__ELAPSED_MS__:%s\\n' \"$((END-START))\"",
    ].join("\n");

    const transport = getTransportService().forNode(node);
    const res = transport.run(`sh -lc ${shQuote(script)}`, { check: false, capture: true });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `rateLimitProbe thất bại trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }

    const statusCounts: Record<string, number> = {};
    let elapsedMs = 0;
    for (const line of res.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("__ELAPSED_MS__:")) {
        elapsedMs = Number(trimmed.slice("__ELAPSED_MS__:".length).trim()) || 0;
        continue;
      }
      if (/^\d{3}$/.test(trimmed) || trimmed === "000") {
        statusCounts[trimmed] = (statusCounts[trimmed] ?? 0) + 1;
      }
    }

    const rateLimited = (statusCounts["429"] ?? 0) > 0;
    return { nodeId: node.id, url, count, statusCounts, rateLimited, elapsedMs };
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const smrcService = new SmrcService();
