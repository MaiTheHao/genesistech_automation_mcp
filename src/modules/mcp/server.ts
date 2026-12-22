import {
  DEFAULT_PROTOCOL_VERSION,
  ERROR_CODES,
  InvalidParamsError,
  MCP_SERVER_INFO,
  failure,
  hasRequestId,
  isRecord,
  success,
  type JsonRpcId,
  type JsonRpcResponse,
} from "./protocol.ts";
import { callTool, hasTool, listTools } from "./tools.ts";

function extractId(message: Record<string, unknown>): { hasId: boolean; id: JsonRpcId; valid: boolean } {
  const hasId = hasRequestId(message);
  if (!hasId) return { hasId, id: null, valid: true };
  const raw = message.id;
  if (typeof raw === "string" || typeof raw === "number" || raw === null) {
    return { hasId, id: raw, valid: true };
  }
  return { hasId, id: null, valid: false };
}

export class McpServer {
  async handle(message: unknown): Promise<JsonRpcResponse | null> {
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
      // JSON-RPC notification (e.g. notifications/initialized): never reply.
      return null;
    }

    const method = message.method;
    const params = message.params;
    switch (method) {
      case "initialize": {
        if (params !== undefined && !isRecord(params)) {
          return failure(id, ERROR_CODES.invalidParams, "Invalid params: initialize params must be an object");
        }
        const requested =
          isRecord(params) && typeof params.protocolVersion === "string" && params.protocolVersion
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        return success(id, {
          protocolVersion: requested,
          capabilities: { tools: {} },
          serverInfo: { ...MCP_SERVER_INFO },
        });
      }
      case "ping":
        return success(id, {});
      case "tools/list":
        return success(id, { tools: listTools() });
      case "tools/call": {
        if (!isRecord(params)) {
          return failure(id, ERROR_CODES.invalidParams, "Invalid params: expected object with name and arguments");
        }
        const name = params.name;
        if (typeof name !== "string" || !name) {
          return failure(id, ERROR_CODES.invalidParams, "Invalid params: tool name is required");
        }
        const rawArguments = params.arguments;
        if (rawArguments !== undefined && rawArguments !== null && !isRecord(rawArguments)) {
          return failure(id, ERROR_CODES.invalidParams, "Invalid params: arguments must be an object");
        }
        if (!hasTool(name)) {
          return failure(id, ERROR_CODES.invalidParams, `Unknown tool: ${name}`);
        }
        try {
          const result = await callTool(name, rawArguments ?? {});
          const text = JSON.stringify(result) ?? "null";
          return success(id, { content: [{ type: "text", text }] });
        } catch (error) {
          if (error instanceof InvalidParamsError) {
            return failure(id, ERROR_CODES.invalidParams, error.message);
          }
          const messageText = error instanceof Error ? error.message : String(error);
          return success(id, { content: [{ type: "text", text: messageText }], isError: true });
        }
      }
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

export function serveStdio(options: ServeStdioOptions = {}): McpServer {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const server = new McpServer();
  let buffer = "";
  let chain: Promise<void> = Promise.resolve();

  const logError = (prefix: string, error: unknown): void => {
    const messageText = error instanceof Error ? error.message : String(error);
    errorOutput.write(`[genesistech-mcp] ${prefix}: ${messageText}\n`);
  };

  const writeResponse = (response: JsonRpcResponse | null): void => {
    if (response === null) return;
    output.write(`${JSON.stringify(response)}\n`);
  };

  const processLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      logError("parse error", error);
      writeResponse(failure(null, ERROR_CODES.parseError, "Parse error"));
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
        writeResponse(failure(id, ERROR_CODES.internalError, messageText));
      }
    }
  };

  input.on("data", (chunk: Buffer | string) => {
    buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      chain = chain.then(() => processLine(line));
      newline = buffer.indexOf("\n");
    }
  });

  input.on("end", () => {
    const rest = buffer.trim();
    buffer = "";
    if (rest) chain = chain.then(() => processLine(rest));
  });

  input.on("error", (error: unknown) => {
    logError("stdin error", error);
  });
  if (typeof (output as NodeJS.WritableStream & { on?: unknown }).on === "function") {
    output.on("error", (error: unknown) => {
      logError("stdout error", error);
    });
  }

  return server;
}
