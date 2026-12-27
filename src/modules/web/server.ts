import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { getConfigService } from "../config/index.ts";
import { logsService, type LogsOptions } from "../logs/index.ts";
import { scrubSecrets } from "../mcp/dto.ts";
import {
  InvalidParamsError,
  MCP_SERVER_INFO,
  type McpRequestContext,
} from "../mcp/protocol.ts";
import {
  callTool,
  hasTool,
  listTools,
  type McpToolDefinition,
} from "../mcp/tools.ts";
import { DomainError, isDomainError } from "../shared/errors.ts";

export type CallToolFn = (
  name: string,
  args: Record<string, unknown>,
  ctx?: McpRequestContext,
) => unknown | Promise<unknown>;

export interface ServerOptions {
  host?: string;
  port?: number;
  staticDir?: string;
  callToolFn?: CallToolFn;
  listToolsFn?: () => McpToolDefinition[];
  hasToolFn?: (name: string) => boolean;
}

interface ErrorPayload {
  code: string;
  message: string;
  hint?: string;
  retryWith?: Record<string, unknown>;
  details?: Record<string, unknown>;
}

interface JobProgressEvent {
  type: "progress";
  progress: number;
  total?: number;
  message?: string;
  phase?: string;
  nodeId?: string;
}

interface JobDoneEvent {
  type: "done";
  result: unknown;
}

interface JobErrorEvent {
  type: "error";
  error: ErrorPayload;
}

type JobEvent = JobProgressEvent | JobDoneEvent | JobErrorEvent;

type JobStatus = "running" | "done" | "error";

interface Job {
  jobId: string;
  tool: string;
  status: JobStatus;
  events: JobEvent[];
  result?: unknown;
  error?: ErrorPayload;
  startedAt: string;
  finishedAt?: string;
  listeners: Set<(event: JobEvent) => void>;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_FINISHED_JOBS = 50;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

const SAFE_IDENTIFIER_KEYS = new Set([
  "id",
  "selector",
  "cluster",
  "role",
  "access",
  "connection",
  "nodeId",
  "tool",
  "gatewayNode",
  "smrcNode",
  "gatewayId",
  "backupDir",
  "failedStep",
  "rollbackHint",
  "step",
  "phase",
  "warPath",
  "remoteWar",
  "dropInPath",
  "source",
  "target",
  "file",
  "files",
  "path",
  "context",
  "roomCode",
  "naturalId",
  "host",
  "service",
  "active",
  "key",
  "name",
  "engine",
]);

function deepScrub(value: unknown, key?: string): unknown {
  if (typeof value === "string") {
    if (key && SAFE_IDENTIFIER_KEYS.has(key)) return value;
    return scrubSecrets(value);
  }
  if (Array.isArray(value)) return value.map((item) => deepScrub(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [entryKey, item] of Object.entries(value as Record<string, unknown>)) {
      out[entryKey] = deepScrub(item, entryKey);
    }
    return out;
  }
  return value;
}

function statusForDomainError(error: DomainError): number {
  const code = error.code;
  if (code.includes("READONLY") || code.includes("READ_ONLY") || code.includes("FORBIDDEN")) {
    return 403;
  }
  if (code.includes("NOT_FOUND") || code.startsWith("UNKNOWN_")) {
    return 404;
  }
  switch (code) {
    case "INVALID_ARGUMENT":
    case "INVALID_PRESET":
    case "XML_INVALID":
    case "CONFIG_INVALID":
    case "AMBIGUOUS_SELECTOR":
    case "LOG_LEVELS_UNSUPPORTED":
    case "ENGINE_MISMATCH":
      return 400;
    default:
      return 500;
  }
}

function errorResult(error: unknown): { status: number; payload: ErrorPayload } {
  if (isDomainError(error)) {
    const payload = error.toPayload();
    return {
      status: statusForDomainError(error),
      payload: {
        ...payload,
        message: scrubSecrets(payload.message),
      },
    };
  }
  if (error instanceof InvalidParamsError) {
    return {
      status: 400,
      payload: { code: "INVALID_ARGUMENT", message: scrubSecrets(error.message) },
    };
  }
  if (error instanceof HttpError) {
    return {
      status: error.status,
      payload: { code: error.code, message: scrubSecrets(error.message) },
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    status: 500,
    payload: { code: "INTERNAL_ERROR", message: scrubSecrets(message) },
  };
}

function isOriginAllowed(origin: string, hostHeader: string | undefined): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") return true;
  if (hostHeader && parsed.host.toLowerCase() === hostHeader.toLowerCase()) return true;
  return false;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body)),
    ...headers,
  });
  res.end(body);
}

function sseWrite(res: http.ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = typeof data === "string" ? data : JSON.stringify(data);
  res.write(`event: ${event}\ndata: ${payload}\n\n`);
}

function sseHeaders(res: http.ServerResponse): void {
  if (res.headersSent) return;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const rawLength = req.headers["content-length"];
    if (rawLength !== undefined) {
      const length = Number(rawLength);
      if (Number.isFinite(length) && length > MAX_BODY_BYTES) {
        fail(new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 2MB limit"));
        req.resume();
        return;
      }
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.length;
      if (size > MAX_BODY_BYTES) {
        fail(new HttpError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds 2MB limit"));
        req.resume();
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (error: unknown) => fail(error));
    req.on("aborted", () => fail(new HttpError(400, "REQUEST_ABORTED", "Request aborted")));
  });
}

async function readJsonObject(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "INVALID_ARGUMENT", "Invalid JSON body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "INVALID_ARGUMENT", "JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function rawPathname(rawUrl: string): string {
  let end = rawUrl.length;
  const query = rawUrl.indexOf("?");
  if (query !== -1) end = Math.min(end, query);
  const hash = rawUrl.indexOf("#");
  if (hash !== -1) end = Math.min(end, hash);
  return rawUrl.slice(0, end) || "/";
}

function parseIntParam(query: URLSearchParams, name: string): number | undefined {
  const raw = query.get(name);
  if (raw === null || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new HttpError(400, "INVALID_ARGUMENT", `Invalid ${name}: ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new HttpError(400, "INVALID_ARGUMENT", `Invalid ${name}: ${raw}`);
  }
  return value;
}

function parseBooleanParam(query: URLSearchParams, name: string): boolean | undefined {
  const raw = query.get(name);
  if (raw === null) return undefined;
  if (raw === "" || raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new HttpError(400, "INVALID_ARGUMENT", `Invalid ${name}: ${raw}`);
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

function contentTypeFor(filePath: string): string {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function serveFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  filePath: string,
): void {
  const stat = fs.statSync(filePath);
  const headers: Record<string, string> = {
    "Content-Type": contentTypeFor(filePath),
    "Content-Length": String(stat.size),
  };
  if (req.method === "HEAD") {
    res.writeHead(200, headers);
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on("error", () => {
    if (!res.headersSent) {
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  res.writeHead(200, headers);
  stream.pipe(res);
}

function handleStatic(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawUrl: string,
  staticDir: string | undefined,
): void {
  if (req.method !== "GET" && req.method !== "HEAD") {
    sendJson(res, 405, { error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } });
    return;
  }
  if (!staticDir) {
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
    return;
  }
  const rawPath = rawPathname(rawUrl);
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    sendJson(res, 400, { error: { code: "INVALID_ARGUMENT", message: "Invalid path encoding" } });
    return;
  }
  if (decoded.includes("\0")) {
    sendJson(res, 400, { error: { code: "INVALID_ARGUMENT", message: "Invalid path" } });
    return;
  }
  const segments = decoded.split("/");
  if (segments.some((segment) => segment === "..")) {
    sendJson(res, 403, { error: { code: "FORBIDDEN", message: "Path traversal is not allowed" } });
    return;
  }
  const root = path.resolve(staticDir);
  let rootStat: fs.Stats;
  try {
    rootStat = fs.statSync(root);
  } catch {
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
    return;
  }
  if (!rootStat.isDirectory()) {
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
    return;
  }
  const relative = decoded.replace(/^\/+/, "");
  const candidate = path.resolve(root, relative);
  if (candidate !== root && !candidate.startsWith(root + path.sep)) {
    sendJson(res, 403, { error: { code: "FORBIDDEN", message: "Path traversal is not allowed" } });
    return;
  }
  const resolveExistingFile = (target: string): string | undefined => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return undefined;
    }
    if (stat.isDirectory()) {
      const index = path.join(target, "index.html");
      try {
        return fs.statSync(index).isFile() ? index : undefined;
      } catch {
        return undefined;
      }
    }
    return stat.isFile() ? target : undefined;
  };
  let filePath = resolveExistingFile(candidate);
  if (!filePath) {
    if (path.extname(decoded)) {
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
      return;
    }
    filePath = resolveExistingFile(path.join(root, "index.html"));
    if (!filePath) {
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
      return;
    }
  }
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(filePath);
  } catch {
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
    return;
  }
  if (realFile !== realRoot && !realFile.startsWith(realRoot + path.sep)) {
    sendJson(res, 403, { error: { code: "FORBIDDEN", message: "Path traversal is not allowed" } });
    return;
  }
  try {
    serveFile(req, res, realFile);
  } catch {
    sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
  }
}

export function createControlPlaneServer(options: ServerOptions = {}): http.Server {
  const callToolFn: CallToolFn = options.callToolFn ?? callTool;
  const listToolsFn = options.listToolsFn ?? listTools;
  const hasToolFn = options.hasToolFn ?? hasTool;
  const staticDir = options.staticDir;
  const jobs = new Map<string, Job>();

  const trimFinishedJobs = (): void => {
    const finished = [...jobs.values()].filter((job) => job.status !== "running");
    if (finished.length <= MAX_FINISHED_JOBS) return;
    finished.sort((a, b) => {
      const aTime = a.finishedAt ?? a.startedAt;
      const bTime = b.finishedAt ?? b.startedAt;
      return aTime < bTime ? -1 : aTime > bTime ? 1 : 0;
    });
    const excess = finished.length - MAX_FINISHED_JOBS;
    for (let index = 0; index < excess; index += 1) {
      const job = finished[index];
      if (job) jobs.delete(job.jobId);
    }
  };

  const runJob = async (
    job: Job,
    tool: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<void> => {
    const push = (event: JobEvent): void => {
      job.events.push(event);
      for (const listener of [...job.listeners]) {
        try {
          listener(event);
        } catch {
          // listener errors must not break the job
        }
      }
    };
    const handleProgress = (update: {
      progress: number;
      total?: number;
      message?: string;
      phase?: string;
      nodeId?: string;
    }): void => {
      const event: JobProgressEvent = {
        type: "progress",
        progress: update.progress,
        ...(update.total !== undefined ? { total: update.total } : {}),
        ...(update.message !== undefined
          ? { message: scrubSecrets(update.message) }
          : {}),
        ...(update.phase !== undefined ? { phase: update.phase } : {}),
        ...(update.nodeId !== undefined ? { nodeId: update.nodeId } : {}),
      };
      push(event);
    };
    try {
      const context = { signal, progress: handleProgress, onProgress: handleProgress };
      const result = await callToolFn(tool, args, context);
      const scrubbed = deepScrub(result);
      job.result = scrubbed;
      job.status = "done";
      job.finishedAt = new Date().toISOString();
      push({ type: "done", result: scrubbed });
    } catch (error) {
      const payload = errorResult(error).payload;
      job.error = payload;
      job.status = "error";
      job.finishedAt = new Date().toISOString();
      push({ type: "error", error: payload });
    } finally {
      job.listeners.clear();
      trimFinishedJobs();
    }
  };

  const handleLogsStream = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): void => {
    const query = url.searchParams;
    const nodeSelector = query.get("node")?.trim();
    if (!nodeSelector) {
      throw new HttpError(400, "INVALID_ARGUMENT", "Missing required query parameter: node");
    }
    const cluster = query.get("cluster")?.trim() || undefined;
    const source = query.get("source") ?? "app";
    if (source !== "app" && source !== "journal") {
      throw new HttpError(400, "INVALID_ARGUMENT", "source must be app or journal");
    }
    const lines = parseIntParam(query, "lines");
    const journal = parseIntParam(query, "journal");
    const context = parseIntParam(query, "context");
    const ignoreCase = parseBooleanParam(query, "ignore_case");
    const grep = query.get("grep");
    const file = query.get("file");
    const since = query.get("since");
    const traceId = query.get("trace_id");
    const ip = query.get("ip");
    const presetRaw = query.get("preset");
    let preset: LogsOptions["preset"];
    if (presetRaw !== null && presetRaw !== "") {
      if (presetRaw !== "smrsiot_telemetry" && presetRaw !== "smrc_telemetry") {
        throw new HttpError(
          400,
          "INVALID_ARGUMENT",
          "preset must be smrsiot_telemetry or smrc_telemetry",
        );
      }
      preset = presetRaw;
    }
    const node = getConfigService().resolveNode(
      nodeSelector,
      cluster ? { cluster } : {},
    );
    const logOptions: LogsOptions = { follow: true };
    if (lines !== undefined) logOptions.lines = lines;
    if (journal !== undefined) logOptions.journal = journal;
    if (source === "journal" && logOptions.journal === undefined) {
      logOptions.journal = lines ?? 80;
    }
    if (grep) logOptions.grep = grep;
    if (file) logOptions.file = file;
    if (since) logOptions.since = since;
    if (context !== undefined) logOptions.context = context;
    if (ignoreCase !== undefined) logOptions.ignoreCase = ignoreCase;
    if (traceId) logOptions.traceId = traceId;
    if (ip) logOptions.ip = ip;
    if (preset !== undefined) logOptions.preset = preset;

    sseHeaders(res);
    res.write(": connected\n\n");

    let child: ChildProcess | undefined;
    let stopped = false;
    let buffer = "";
    const stopChild = (): void => {
      if (stopped) return;
      stopped = true;
      if (child) {
        try {
          child.kill("SIGTERM");
        } catch {
          // child already exited
        }
      }
    };
    req.on("close", stopChild);

    const emitLine = (line: string): void => {
      sseWrite(res, "line", { line: scrubSecrets(line) });
    };

    try {
      const follow = logsService.follow(node, logOptions);
      child = follow.child;
      sseWrite(res, "meta", {
        nodeId: node.id,
        source: logOptions.journal ? "journal" : "app",
        preset,
        journal: logOptions.journal,
        files: follow.files,
        startedAt: new Date().toISOString(),
      });
      child.stdout?.on("data", (chunk: Buffer | string) => {
        buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          emitLine(line);
          newline = buffer.indexOf("\n");
        }
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        const text = (typeof chunk === "string" ? chunk : chunk.toString("utf8")).trim();
        if (text) {
          sseWrite(res, "error", {
            code: "TRANSPORT_ERROR",
            message: scrubSecrets(text),
          });
        }
      });
      child.on("error", (error: Error) => {
        sseWrite(res, "error", {
          code: "TRANSPORT_ERROR",
          message: scrubSecrets(error.message),
        });
        if (!res.writableEnded) res.end();
      });
      child.on("close", () => {
        if (buffer.length > 0) {
          emitLine(buffer.replace(/\r$/, ""));
          buffer = "";
        }
        if (!res.writableEnded) res.end();
      });
    } catch (error) {
      const payload = errorResult(error).payload;
      sseWrite(res, "error", payload);
      if (!res.writableEnded) res.end();
    }
  };

  const handleJobEvents = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    jobId: string,
  ): void => {
    const job = jobs.get(jobId);
    if (!job) {
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: `Unknown job: ${jobId}` } });
      return;
    }
    sseHeaders(res);
    res.write(": connected\n\n");

    let ended = false;
    const sendEvent = (event: JobEvent): void => {
      sseWrite(res, event.type, event);
    };
    const listener = (event: JobEvent): void => {
      if (ended) return;
      sendEvent(event);
      if (event.type === "done" || event.type === "error") {
        ended = true;
        job.listeners.delete(listener);
        if (!res.writableEnded) res.end();
      }
    };
    res.on("close", () => {
      ended = true;
      job.listeners.delete(listener);
    });

    for (const event of job.events) {
      sendEvent(event);
      if (event.type === "done" || event.type === "error") {
        ended = true;
        if (!res.writableEnded) res.end();
        return;
      }
    }
    if (job.status !== "running") {
      ended = true;
      if (!res.writableEnded) res.end();
      return;
    }
    job.listeners.add(listener);
    void req;
  };

  const handleRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> => {
    const origin = req.headers.origin;
    if (origin !== undefined && !isOriginAllowed(origin, req.headers.host)) {
      sendJson(res, 403, {
        error: { code: "FORBIDDEN_ORIGIN", message: "Origin not allowed" },
      });
      return;
    }
    const rawUrl = req.url ?? "/";
    const url = new URL(rawUrl, "http://localhost");
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    if (pathname === "/api/health" && method === "GET") {
      sendJson(res, 200, {
        ok: true,
        version: MCP_SERVER_INFO.version,
        tools: listToolsFn().map((tool) => tool.name),
      });
      return;
    }

    if (pathname === "/api/tools" && method === "GET") {
      sendJson(res, 200, { tools: listToolsFn() });
      return;
    }

    const toolMatch = /^\/api\/tools\/([^/]+)$/.exec(pathname);
    if (toolMatch && method === "POST") {
      let toolName: string;
      try {
        toolName = decodeURIComponent(toolMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "INVALID_ARGUMENT", "Invalid tool name encoding");
      }
      if (!hasToolFn(toolName)) {
        sendJson(res, 404, {
          error: { code: "NOT_FOUND", message: `Unknown tool: ${toolName}` },
        });
        return;
      }
      const args = await readJsonObject(req);
      const controller = new AbortController();
      const onClose = (): void => {
        if (!res.writableEnded) controller.abort();
      };
      res.on("close", onClose);
      try {
        const result = await callToolFn(toolName, args, { signal: controller.signal });
        if (res.writableEnded || res.destroyed) return;
        sendJson(res, 200, { ok: true, tool: toolName, result: deepScrub(result) });
      } catch (error) {
        if (res.writableEnded || res.destroyed) return;
        if (error instanceof HttpError) throw error;
        const { status, payload } = errorResult(error);
        sendJson(res, status, { error: payload });
      } finally {
        res.off("close", onClose);
      }
      return;
    }

    if (pathname === "/api/logs/stream" && method === "GET") {
      handleLogsStream(req, res, url);
      return;
    }

    if (pathname === "/api/jobs" && method === "POST") {
      const body = await readJsonObject(req);
      const tool = body.tool;
      if (typeof tool !== "string" || !tool) {
        throw new HttpError(400, "INVALID_ARGUMENT", "Missing required field: tool");
      }
      if (!hasToolFn(tool)) {
        sendJson(res, 404, {
          error: { code: "NOT_FOUND", message: `Unknown tool: ${tool}` },
        });
        return;
      }
      let args: Record<string, unknown> = {};
      if (body.args !== undefined && body.args !== null) {
        if (typeof body.args !== "object" || Array.isArray(body.args)) {
          throw new HttpError(400, "INVALID_ARGUMENT", "args must be an object");
        }
        args = body.args as Record<string, unknown>;
      }
      const jobId = crypto.randomUUID();
      const job: Job = {
        jobId,
        tool,
        status: "running",
        events: [],
        startedAt: new Date().toISOString(),
        listeners: new Set(),
      };
      jobs.set(jobId, job);
      void runJob(job, tool, args, new AbortController().signal);
      sendJson(res, 202, { jobId, tool, status: "running" });
      return;
    }

    const jobEventsMatch = /^\/api\/jobs\/([^/]+)\/events$/.exec(pathname);
    if (jobEventsMatch && method === "GET") {
      let jobId: string;
      try {
        jobId = decodeURIComponent(jobEventsMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "INVALID_ARGUMENT", "Invalid job id encoding");
      }
      handleJobEvents(req, res, jobId);
      return;
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)$/.exec(pathname);
    if (jobMatch && method === "GET") {
      let jobId: string;
      try {
        jobId = decodeURIComponent(jobMatch[1] ?? "");
      } catch {
        throw new HttpError(400, "INVALID_ARGUMENT", "Invalid job id encoding");
      }
      const job = jobs.get(jobId);
      if (!job) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: `Unknown job: ${jobId}` } });
        return;
      }
      sendJson(res, 200, {
        jobId: job.jobId,
        tool: job.tool,
        status: job.status,
        events: job.events,
        ...(job.result !== undefined ? { result: job.result } : {}),
        ...(job.error !== undefined ? { error: job.error } : {}),
        startedAt: job.startedAt,
        ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
      });
      return;
    }

    if (pathname.startsWith("/api/") || pathname === "/api") {
      sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } });
      return;
    }

    handleStatic(req, res, rawUrl, staticDir);
  };

  return http.createServer((req, res) => {
    void handleRequest(req, res).catch((error: unknown) => {
      const { status, payload } = errorResult(error);
      if (!res.headersSent) {
        sendJson(res, status, { error: payload });
      } else if (!res.writableEnded) {
        sseWrite(res, "error", payload);
        res.end();
      }
    });
  });
}
