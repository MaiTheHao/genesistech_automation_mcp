export const JSONRPC_VERSION = "2.0" as const;

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export type SupportedProtocolVersion = (typeof SUPPORTED_PROTOCOL_VERSIONS)[number];

export const LATEST_PROTOCOL_VERSION: SupportedProtocolVersion = "2025-06-18";
export const DEFAULT_PROTOCOL_VERSION: SupportedProtocolVersion = "2024-11-05";

export const MCP_SERVER_INFO = {
  name: "genesistech-deploy-tool",
  version: "3.0.0",
} as const;

export const ERROR_CODES = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  resourceNotFound: -32002,
} as const;

export const MCP_INSTRUCTIONS = `GenesisTech control plane for SMRC/SMRS/SMRSIOT Tomcat nodes.
Selectors: <node> or <cluster>/<node>; pass \`cluster\` to scope lists or disambiguate.
Rules:
- Never guess node data; use \`inventory\` (summary default; format="full" for details) or \`genesistech://inventory\`.
- Read first: \`health\` (reports ssh/service/probes layers), \`logs\` (supports since/context/trace_id/ip), \`get_log_levels\`, \`smrsiot\` (includes preflight), \`smrc\`, \`smrc_db\` (read-only SQL & telemetry freshness).
- Mutations: \`service\`, \`deploy\`, \`set_log_levels\`, \`app_config\`, \`smrc_admin\`, \`reconfigure_gateway\`. Always run \`dry_run=true\` first, confirm plan with user, then apply.
- access="ro" rejects writes unless \`allow_write=true\` (only when user explicitly requests a write).
- On isError, parse JSON \`{error:{code,message,hint,retryWith}}\` and follow \`retryWith\`.
- Live log follow/fetch are CLI-only; \`logs\` returns bounded snapshots (use \`preset="smrsiot_telemetry"\` for SMRSIOT journal logs).`;

export type JsonRpcId = string | number | null;

export interface JsonRpcSuccessResponse {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: typeof JSONRPC_VERSION;
  id: JsonRpcId;
  error: {
    code: number;
    message: string;
    data?: unknown;
  };
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface McpRequestContext {
  signal: AbortSignal;
  progress?: (update: {
    progress: number;
    total?: number;
    message?: string;
    phase?: string;
    nodeId?: string;
  }) => void;
  onProgress?: (update: {
    progress: number;
    total?: number;
    message?: string;
    phase?: string;
    nodeId?: string;
  }) => void;
}

export function success(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return { jsonrpc: JSONRPC_VERSION, id, result };
}

export function failure(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcErrorResponse {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasRequestId(message: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(message, "id") && message.id !== undefined;
}

export class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidParamsError";
  }
}

export class ResourceNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResourceNotFoundError";
  }
}
