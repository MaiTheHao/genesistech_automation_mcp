import path from "node:path";
import { DomainError } from "../shared/errors.ts";
import type { ResolvedNode } from "../config/index.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import { redactTextSecrets } from "./redaction.ts";

export interface DbQueryOptions {
  sql: string;
  limit?: number;
  contextXmlPath?: string;
}

export interface DbQueryResult {
  ok: boolean;
  nodeId: string;
  credentialSource: string;
  columns: string[];
  rows: Array<Record<string, string | null>>;
  rowCount: number;
  truncated: boolean;
}

export interface TelemetryMetricsOptions {
  gatewayId?: string;
  naturalIds?: string[];
  limit?: number;
  staleThresholdSeconds?: number;
}

export interface TelemetryMetricRow {
  gatewayId?: string | null;
  naturalId: string;
  currentValue: string | null;
  updatedAt: string | null;
  ageSeconds?: number;
  stale?: boolean;
  extra: Record<string, string | null>;
}

export interface TelemetryMetricsResult {
  ok: boolean;
  nodeId: string;
  credentialSource: string;
  count: number;
  metrics: TelemetryMetricRow[];
}

const READONLY_START_RE = /^(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN)\b/i;
const FORBIDDEN_SQL_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|TRUNCATE|CREATE|REPLACE|GRANT|REVOKE|SET|CALL|EXEC|EXECUTE|LOAD_FILE|OUTFILE|DUMPFILE|LOCK|UNLOCK|HANDLER)\b/i;
const SAFE_IDENT_RE = /^[A-Za-z0-9._:-]+$/;

export function validateReadOnlySql(rawSql: string): string {
  if (typeof rawSql !== "string") {
    throw new DomainError("INVALID_ARGUMENT", "sql phải là string");
  }
  if (/[\0]/.test(rawSql)) {
    throw new DomainError("INVALID_ARGUMENT", "sql chứa ký tự NUL không hợp lệ");
  }
  if (/--|\/\*/.test(rawSql)) {
    throw new DomainError("INVALID_ARGUMENT", "sql không được chứa comment (-- hoặc /* */)", {
      hint: "Gửi câu truy vấn read-only thuần không kèm comment.",
    });
  }
  const trimmed = rawSql.trim().replace(/;\s*$/, "").trim();
  if (!trimmed) {
    throw new DomainError("INVALID_ARGUMENT", "sql không được rỗng");
  }
  if (trimmed.includes(";")) {
    throw new DomainError("INVALID_ARGUMENT", "Không cho phép multi-statement SQL (chứa dấu ';')", {
      hint: "Chỉ chạy một câu truy vấn read-only mỗi lần.",
    });
  }
  if (!READONLY_START_RE.test(trimmed)) {
    throw new DomainError(
      "INVALID_ARGUMENT",
      "Chỉ cho phép truy vấn read-only (SELECT, SHOW, DESCRIBE, DESC, EXPLAIN)",
      { hint: "smrc_db chỉ hỗ trợ truy vấn đọc dữ liệu." },
    );
  }
  if (FORBIDDEN_SQL_RE.test(trimmed)) {
    throw new DomainError(
      "INVALID_ARGUMENT",
      "Câu truy vấn chứa từ khóa ghi hoặc không được phép trong chế độ read-only",
    );
  }
  return trimmed;
}

function validateLimit(raw: number | undefined, defaultVal = 100): number {
  const limit = raw ?? defaultVal;
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
    throw new DomainError("INVALID_ARGUMENT", `limit phải là số nguyên trong [1, 500], nhận: ${String(raw)}`);
  }
  return limit;
}

function parseTsv(stdout: string, limit: number): {
  columns: string[];
  rows: Array<Record<string, string | null>>;
  truncated: boolean;
} {
  const lines = stdout
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    return { columns: [], rows: [], truncated: false };
  }
  const columns = lines[0]!.split("\t");
  const dataLines = lines.slice(1);
  const truncated = dataLines.length > limit;
  const bounded = truncated ? dataLines.slice(0, limit) : dataLines;
  const rows = bounded.map((line) => {
    const cells = line.split("\t");
    const rec: Record<string, string | null> = {};
    for (let i = 0; i < columns.length; i++) {
      const col = columns[i] ?? `col_${i}`;
      const rawCell = cells[i];
      rec[col] = rawCell === undefined || rawCell === "NULL" ? null : rawCell;
    }
    return rec;
  });
  return { columns, rows, truncated };
}

export class SmrcDbService {
  resolveContextXmlPath(node: ResolvedNode, override?: string): string {
    if (override && override.trim()) return override.trim();
    return node.tomcat.contextXmlPath ?? path.posix.join(node.tomcat.configDir, "context.xml");
  }

  resolveRootContextPath(node: ResolvedNode): string {
    const dir =
      node.tomcat.contextConfigDir ?? path.posix.join(node.tomcat.configDir, "Catalina", "localhost");
    return path.posix.join(dir, "ROOT.xml");
  }

  query(node: ResolvedNode, options: DbQueryOptions): DbQueryResult {
    const sql = validateReadOnlySql(options.sql);
    const limit = validateLimit(options.limit, 100);
    const primaryXml = this.resolveContextXmlPath(node, options.contextXmlPath);
    const fallbackXml = this.resolveRootContextPath(node);
    const smrcCfg = node.smrc;

    const hostEnv = smrcCfg?.dbHostEnv ?? "SMRC_DB_HOST";
    const portEnv = smrcCfg?.dbPortEnv ?? "SMRC_DB_PORT";
    const nameEnv = smrcCfg?.dbNameEnv ?? "SMRC_DB_NAME";
    const userEnv = smrcCfg?.dbUserEnv ?? "SMRC_DB_USER";
    const passEnv = smrcCfg?.dbPasswordEnv ?? "SMRC_DB_PASSWORD";

    const script = [
      "set -eu",
      "umask 077",
      `PRIMARY_XML=${shQuote(primaryXml)}`,
      `FALLBACK_XML=${shQuote(fallbackXml)}`,
      "CRED_SOURCE=''",
      "DB_URL=''",
      "DB_USER=''",
      "DB_PASS=''",
      "extract_from_xml() {",
      "  _f=\"$1\"",
      "  [ -f \"$_f\" ] || return 1",
      "  _block=$(awk 'BEGIN{RS=\"<Resource\"} /jdbc:/ {print \"<Resource\" $0; exit}' \"$_f\" 2>/dev/null || true)",
      "  [ -n \"$_block\" ] || return 1",
      "  _attr() {",
      "    printf '%s' \"$_block\" | grep -oiE \"[[:space:]]($1)[[:space:]]*=[[:space:]]*(\\\"[^\\\"]*\\\"|'[^']*')\" | head -n 1 | sed -E \"s/^[[:space:]]*[^=]+=[[:space:]]*//; s/^[\\\"']//; s/[\\\"']$//; s/&amp;/\\\\&/g\"",
      "  }",
      "  DB_URL=$(_attr 'jdbcUrl|url')",
      "  DB_USER=$(_attr 'username|user')",
      "  DB_PASS=$(_attr 'password')",
      "  [ -n \"$DB_URL\" ] && [ -n \"$DB_USER\" ] && return 0",
      "  return 1",
      "}",
      "if extract_from_xml \"$PRIMARY_XML\"; then",
      "  CRED_SOURCE=\"context_xml:$PRIMARY_XML\"",
      "elif extract_from_xml \"$FALLBACK_XML\"; then",
      "  CRED_SOURCE=\"context_xml:$FALLBACK_XML\"",
      "else",
      `  DB_HOST=\${${hostEnv}:-127.0.0.1}`,
      `  DB_PORT=\${${portEnv}:-3306}`,
      `  DB_NAME=\${${nameEnv}:-}`,
      `  DB_USER=\${${userEnv}:-}`,
      `  DB_PASS=\${${passEnv}:-}`,
      "  if [ -n \"$DB_NAME\" ] && [ -n \"$DB_USER\" ]; then",
      "    CRED_SOURCE='host_env'",
      "  else",
      "    echo '__DB_ERROR__:MISSING_DB_CREDENTIALS'",
      "    exit 0",
      "  fi",
      "fi",
      "if [ -n \"$DB_URL\" ]; then",
      "  _clean=$(printf '%s' \"$DB_URL\" | sed -E 's#^jdbc:(mariadb|mysql)://##; s#\\?.*$##')",
      "  _hp=${_clean%%/*}",
      "  DB_NAME=${_clean#*/}",
      "  DB_HOST=${_hp%%:*}",
      "  case \"$_hp\" in *:*) DB_PORT=${_hp#*:} ;; *) DB_PORT=3306 ;; esac",
      "fi",
      "CLI=$(command -v mariadb || command -v mysql || true)",
      "if [ -z \"$CLI\" ]; then",
      "  echo '__DB_ERROR__:MISSING_DB_CLIENT'",
      "  exit 0",
      "fi",
      "printf '__CRED_SOURCE__:%s\\n' \"$CRED_SOURCE\"",
      "export MYSQL_PWD=\"$DB_PASS\"",
      `SQL_QUERY=${shQuote(sql)}`,
      `"$CLI" --batch --raw -h "$DB_HOST" -P "$DB_PORT" -u "$DB_USER" "$DB_NAME" -e "$SQL_QUERY" | head -n ${limit + 2}`,
    ].join("\n");

    const transport = getTransportService().forNode(node);
    const res = transport.run(`sh -lc ${shQuote(script)}`, {
      sudo: true,
      check: false,
      capture: true,
    });

    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `Truy vấn DB thất bại trên ${node.id}`, {
        details: {
          status: res.status,
          stderr: redactTextSecrets(res.stderr.trim()),
        },
        hint: "Kiểm tra context.xml, quyền mariadb/mysql client và cú pháp SQL.",
      });
    }

    const lines = res.stdout.split(/\r?\n/);
    let credentialSource = "unknown";
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("__DB_ERROR__:")) {
        const code = line.slice("__DB_ERROR__:".length).trim();
        if (code === "MISSING_DB_CREDENTIALS") {
          throw new DomainError(
            "CONFIG_ERROR",
            `Không tìm thấy DB credential trong ${primaryXml}, ${fallbackXml} hoặc host env`,
            {
              hint: "Kiểm tra <Resource> chứa jdbcUrl/url + username/password trong context.xml, cấu hình tomcat.contextXmlPath, hoặc node.smrc.db*Env (SMRC_DB_*).",
              details: { candidates: [primaryXml, fallbackXml] },
            },
          );
        }
        if (code === "MISSING_DB_CLIENT") {
          throw new DomainError(
            "TRANSPORT_ERROR",
            `Node ${node.id} không có mariadb hoặc mysql CLI`,
            { hint: "Cài mariadb-client trên node SMRC." },
          );
        }
        throw new DomainError("TRANSPORT_ERROR", `DB error trên ${node.id}: ${code}`);
      }
      if (line.startsWith("__CRED_SOURCE__:")) {
        credentialSource = line.slice("__CRED_SOURCE__:".length).trim();
        continue;
      }
      dataLines.push(line);
    }

    const parsed = parseTsv(dataLines.join("\n"), limit);
    return {
      ok: true,
      nodeId: node.id,
      credentialSource,
      columns: parsed.columns,
      rows: parsed.rows,
      rowCount: parsed.rows.length,
      truncated: parsed.truncated,
    };
  }

  getTelemetryMetrics(node: ResolvedNode, options: TelemetryMetricsOptions = {}): TelemetryMetricsResult {
    const limit = validateLimit(options.limit, 50);
    const threshold = options.staleThresholdSeconds ?? 600;
    const conditions: string[] = [];

    if (options.gatewayId) {
      const gw = options.gatewayId.trim();
      if (!SAFE_IDENT_RE.test(gw)) {
        throw new DomainError("INVALID_ARGUMENT", `gatewayId không hợp lệ: ${options.gatewayId}`);
      }
      conditions.push(`gateway_id = '${gw}'`);
    }
    if (options.naturalIds && options.naturalIds.length > 0) {
      const cleanIds: string[] = [];
      for (const raw of options.naturalIds) {
        const id = raw.trim();
        if (!SAFE_IDENT_RE.test(id)) {
          throw new DomainError("INVALID_ARGUMENT", `naturalId không hợp lệ: ${raw}`);
        }
        cleanIds.push(`'${id}'`);
      }
      conditions.push(`natural_id IN (${cleanIds.join(", ")})`);
    }

    const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    const sql = `SELECT gateway_id, natural_id, current_value, updated_at FROM hardware_configs${where} ORDER BY updated_at DESC LIMIT ${limit}`;
    const res = this.query(node, { sql, limit });
    const nowMs = Date.now();
    const metrics: TelemetryMetricRow[] = res.rows.map((row) => {
      const gatewayId = row.gateway_id ?? row.gatewayId ?? null;
      const naturalId = row.natural_id ?? row.naturalId ?? "";
      const currentValue = row.current_value ?? row.currentValue ?? null;
      const updatedAt = row.updated_at ?? row.updatedAt ?? null;
      let ageSeconds: number | undefined;
      let stale: boolean | undefined;
      if (updatedAt) {
        const parsedMs = Date.parse(updatedAt.includes("T") ? updatedAt : updatedAt.replace(" ", "T") + "Z");
        if (Number.isFinite(parsedMs)) {
          ageSeconds = Math.max(0, Math.round((nowMs - parsedMs) / 1000));
          stale = ageSeconds > threshold;
        }
      }
      const extra: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(row)) {
        if (
          ![
            "gateway_id",
            "gatewayId",
            "natural_id",
            "naturalId",
            "current_value",
            "currentValue",
            "updated_at",
            "updatedAt",
          ].includes(k)
        ) {
          extra[k] = v;
        }
      }
      return {
        ...(gatewayId !== null ? { gatewayId } : {}),
        naturalId,
        currentValue,
        updatedAt,
        ...(ageSeconds !== undefined ? { ageSeconds } : {}),
        ...(stale !== undefined ? { stale } : {}),
        extra,
      };
    });

    return {
      ok: true,
      nodeId: node.id,
      credentialSource: res.credentialSource,
      count: metrics.length,
      metrics,
    };
  }
}

export const smrcDbService = new SmrcDbService();
