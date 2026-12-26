import {
  DEFAULT_PROTOCOL_VERSION,
  ERROR_CODES,
  InvalidParamsError,
  JSONRPC_VERSION,
  LATEST_PROTOCOL_VERSION,
  MCP_INSTRUCTIONS,
  MCP_SERVER_INFO,
  ResourceNotFoundError,
  SUPPORTED_PROTOCOL_VERSIONS,
  failure,
  hasRequestId,
  isRecord,
  success,
  type JsonRpcId,
  type JsonRpcResponse,
  type McpRequestContext,
} from "./protocol.ts";
import { callTool, hasTool, listTools } from "./tools.ts";
import { listResources, listResourceTemplates, readResource } from "./resources.ts";
import { getPrompt, listPrompts } from "./prompts.ts";
import { scrubSecrets } from "./dto.ts";
import { isDomainError } from "../shared/errors.ts";

type ProgressToken = string | number;
type ProgressUpdate = { progress: number; total?: number; message?: string };

export interface McpHandleOptions {
  signal?: AbortSignal;
  onProgress?: (token: ProgressToken, update: ProgressUpdate) => void;
}

function extractId(message: Record<string, unknown>): { hasId: boolean; id: JsonRpcId; valid: boolean } {
  const hasId = hasRequestId(message);
  if (!hasId) return { hasId, id: null, valid: true };
  const raw = message.id;
  if (typeof raw === "string" || typeof raw === "number" || raw === null) {
    return { hasId, id: raw, valid: true };
  }
  return { hasId, id: null, valid: false };
}

function invalidParams(id: JsonRpcId, message: string): JsonRpcResponse {
  return failure(id, ERROR_CODES.invalidParams, message, { code: "INVALID_ARGUMENT" });
}

export class McpServer {
  async handle(message: unknown, options: McpHandleOptions = {}): Promise<JsonRpcResponse | null> {
    if (!isRecord(message)) {
      return failure(null, ERROR_CODES.invalidRequest, "Invalid Request");
    }
    const { hasId, id, valid } = extractId(message);
    if (!valid) {
      return failure(null, ERROR_CODES.invalidRequest, "Invalid Request: id must be string, number or null");
    }
    if (message.jsonrpc !== "2.0") {
      return hasId
        ? failure(id, ERROR_CODES.invalidRequest, 'Invalid Request: jsonrpc must be "2.0"')
        : null;
    }
    if (typeof message.method !== "string") {
      return hasId
        ? failure(id, ERROR_CODES.invalidRequest, "Invalid Request: method must be a string")
        : null;
    }
    if (!hasId) {
      // JSON-RPC notifications (initialized, cancelled, ...): never reply.
      return null;
    }

    const method = message.method;
    const params = message.params;
    switch (method) {
      case "initialize": {
        if (params !== undefined && !isRecord(params)) {
          return invalidParams(id, "Invalid params: initialize params must be an object");
        }
        let protocolVersion: string;
        if (
          isRecord(params) &&
          typeof params.protocolVersion === "string" &&
          params.protocolVersion.length > 0
        ) {
          protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(params.protocolVersion)
            ? params.protocolVersion
            : LATEST_PROTOCOL_VERSION;
        } else {
          protocolVersion = DEFAULT_PROTOCOL_VERSION;
        }
        return success(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: { ...MCP_SERVER_INFO },
          instructions: MCP_INSTRUCTIONS,
        });
      }
      case "ping":
        return success(id, {});
      case "tools/list":
        return success(id, { tools: listTools() });
      case "tools/call": {
        if (!isRecord(params)) {
          return invalidParams(id, "Invalid params: expected object with name and arguments");
        }
        const name = params.name;
        if (typeof name !== "string" || !name) {
          return invalidParams(id, "Invalid params: tool name is required");
        }
        const rawArguments = params.arguments;
        if (rawArguments !== undefined && rawArguments !== null && !isRecord(rawArguments)) {
          return invalidParams(id, "Invalid params: arguments must be an object");
        }
        if (!hasTool(name)) {
          return invalidParams(id, `Unknown tool: ${name}`);
        }
        const meta = isRecord(params._meta) ? params._meta : undefined;
        const rawToken = meta?.progressToken;
        const progressToken: ProgressToken | undefined =
          typeof rawToken === "string" || typeof rawToken === "number" ? rawToken : undefined;
        const signal = options.signal ?? new AbortController().signal;
        const ctx: McpRequestContext = {
          signal,
          ...(progressToken !== undefined && options.onProgress
            ? { progress: (update) => options.onProgress!(progressToken, update) }
            : {}),
        };
        const args = (rawArguments ?? {}) as Record<string, unknown>;
        try {
          const result = await callTool(name, args, ctx);
          if (ctx.signal.aborted) return null;
          const text = JSON.stringify(result) ?? "null";
          return success(id, { content: [{ type: "text", text }] });
        } catch (error) {
          if (ctx.signal.aborted) return null;
          if (error instanceof InvalidParamsError) {
            return invalidParams(id, error.message);
          }
          if (isDomainError(error)) {
            const payload = error.toPayload();
            const text = scrubSecrets(
              JSON.stringify({
                error: {
                  ...payload,
                  message: scrubSecrets(payload.message),
                },
              }),
            );
            return success(id, { content: [{ type: "text", text }], isError: true });
          }
          const messageText = error instanceof Error ? error.message : String(error);
          return success(id, {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  error: { code: "TRANSPORT_ERROR", message: scrubSecrets(messageText) },
                }),
              },
            ],
            isError: true,
          });
        }
      }
      case "resources/list":
        return success(id, { resources: listResources() });
      case "resources/templates/list":
        return success(id, { resourceTemplates: listResourceTemplates() });
      case "resources/read": {
        if (!isRecord(params) || typeof params.uri !== "string" || !params.uri) {
          return invalidParams(id, "Invalid params: uri is required");
        }
        try {
          return success(id, readResource(params.uri));
        } catch (error) {
          if (error instanceof ResourceNotFoundError) {
            return failure(id, ERROR_CODES.resourceNotFound, error.message, {
              code: "UNKNOWN_RESOURCE",
            });
          }
          if (error instanceof InvalidParamsError) {
            return invalidParams(id, error.message);
          }
          const messageText = scrubSecrets(error instanceof Error ? error.message : String(error));
          return failure(id, ERROR_CODES.internalError, messageText);
        }
      }
      case "prompts/list":
        return success(id, { prompts: listPrompts() });
      case "prompts/get": {
        if (!isRecord(params) || typeof params.name !== "string" || !params.name) {
          return invalidParams(id, "Invalid params: prompt name is required");
        }
        let promptArgs: Record<string, string> | undefined;
        if (params.arguments !== undefined && params.arguments !== null) {
          if (!isRecord(params.arguments)) {
            return invalidParams(id, "Invalid params: prompt arguments must be an object");
          }
          const out: Record<string, string> = {};
          for (const [key, value] of Object.entries(params.arguments)) {
            if (typeof value !== "string") {
              return invalidParams(id, `Invalid params: prompt argument "${key}" must be a string`);
            }
            out[key] = value;
          }
          promptArgs = out;
        }
        try {
          return success(id, getPrompt(params.name, promptArgs));
        } catch (error) {
          if (error instanceof InvalidParamsError) {
            return invalidParams(id, error.message);
          }
          const messageText = scrubSecrets(error instanceof Error ? error.message : String(error));
          return failure(id, ERROR_CODES.internalError, messageText);
        }
      }
      case "notifications/initialized":
      case "notifications/cancelled":
        return null;
      default:
        return failure(id, ERROR_CODES.methodNotFound, `Method not found: ${method}`);
    }
  }
}

export interface ServeStdioOptions {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  errorOutput?: NodeJS.WritableStream;
}

const MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export function serveStdio(options: ServeStdioOptions = {}): McpServer {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const server = new McpServer();
  let buffer = "";
  const inflight = new Map<string, AbortController>();
  const pending = new Set<Promise<void>>();

  const logError = (prefix: string, error: unknown): void => {
    const messageText = error instanceof Error ? error.message : String(error);
    errorOutput.write(`[genesistech-mcp] ${prefix}: ${messageText}\n`);
  };

  const writeFrame = (frame: unknown): void => {
    try {
      output.write(`${JSON.stringify(frame)}\n`);
    } catch (error) {
      logError("output error", error);
    }
  };

  const writeResponse = (response: JsonRpcResponse | null): void => {
    if (response === null) return;
    writeFrame(response);
  };

  const keyForId = (id: string | number): string =>
    `${typeof id === "number" ? "n" : "s"}:${String(id)}`;

  const sendProgress = (token: ProgressToken, update: ProgressUpdate): void => {
    writeFrame({
      jsonrpc: JSONRPC_VERSION,
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress: update.progress,
        ...(update.total !== undefined ? { total: update.total } : {}),
        ...(update.message !== undefined ? { message: update.message } : {}),
      },
    });
  };

  const processMessage = async (parsed: unknown): Promise<void> => {
    if (
      isRecord(parsed) &&
      parsed.method === "notifications/cancelled" &&
      !hasRequestId(parsed)
    ) {
      const params = isRecord(parsed.params) ? parsed.params : undefined;
      const requestId = params?.requestId ?? params?.id;
      if (typeof requestId === "string" || typeof requestId === "number") {
        inflight.get(keyForId(requestId))?.abort();
      }
      return;
    }
    const idValue = isRecord(parsed) ? parsed.id : undefined;
    if (
      isRecord(parsed) &&
      hasRequestId(parsed) &&
      (typeof idValue === "string" || typeof idValue === "number")
    ) {
      const key = keyForId(idValue);
      const controller = new AbortController();
      inflight.set(key, controller);
      try {
        const response = await server.handle(parsed, {
          signal: controller.signal,
          onProgress: sendProgress,
        });
        if (!controller.signal.aborted) writeResponse(response);
      } catch (error) {
        logError("internal error", error);
        if (!controller.signal.aborted) {
          const messageText = error instanceof Error ? error.message : String(error);
          writeResponse(failure(idValue, ERROR_CODES.internalError, scrubSecrets(messageText)));
        }
      } finally {
        inflight.delete(key);
      }
      return;
    }
    try {
      const response = await server.handle(parsed);
      writeResponse(response);
    } catch (error) {
      logError("internal error", error);
      if (isRecord(parsed) && hasRequestId(parsed)) {
        const rawId = parsed.id;
        const id: JsonRpcId =
          typeof rawId === "string" || typeof rawId === "number" || rawId === null ? rawId : null;
        const messageText = error instanceof Error ? error.message : String(error);
        writeResponse(failure(id, ERROR_CODES.internalError, scrubSecrets(messageText)));
      }
    }
  };

  const schedule = (parsed: unknown): void => {
    let task!: Promise<void>;
    task = processMessage(parsed)
      .catch((error) => {
        logError("message error", error);
      })
      .finally(() => {
        pending.delete(task);
      });
    pending.add(task);
  };

  const dispatchLine = (rawLine: string): void => {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line) return;
    if (Buffer.byteLength(line, "utf8") > MAX_BUFFER_BYTES) {
      writeResponse(failure(null, ERROR_CODES.parseError, "Parse error: message too large"));
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      logError("parse error", error);
      writeResponse(failure(null, ERROR_CODES.parseError, "Parse error"));
      return;
    }
    schedule(parsed);
  };

  const drain = (): void => {
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      dispatchLine(line);
      newline = buffer.indexOf("\n");
    }
    if (Buffer.byteLength(buffer, "utf8") > MAX_BUFFER_BYTES) {
      buffer = "";
      writeResponse(failure(null, ERROR_CODES.parseError, "Parse error: message too large"));
    }
  };

  input.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    drain();
  });

  input.on("end", () => {
    const rest = buffer.trim();
    buffer = "";
    if (rest) dispatchLine(rest);
  });

  input.on("error", (error: unknown) => {
    logError("stdin error", error);
  });
  if (typeof (output as NodeJS.WritableStream & { on?: unknown }).on === "function") {
    (output as NodeJS.WritableStream).on("error", (error: unknown) => {
      logError("stdout error", error);
    });
  }

  return server;
}
