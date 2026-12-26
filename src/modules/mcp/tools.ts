import { getConfigService, type ResolvedNode } from "../config/index.ts";
import { runtimeService } from "../runtime/index.ts";
import { verifyService } from "../verify/index.ts";
import { deployService } from "../deploy/index.ts";
import { logsService } from "../logs/index.ts";
import { logLevelsService } from "../loglevels/index.ts";
import { smrsiotService, smrcService } from "../smrs/index.ts";
import { DomainError } from "../shared/errors.ts";
import { InvalidParamsError, isRecord, type McpRequestContext } from "./protocol.ts";
import {
  scrubSecrets,
  toDeployDto,
  toHealthSummary,
  toLogLevelsApplyDto,
  toNodeSummary,
  truncateLogTail,
  type HealthNodeResult,
} from "./dto.ts";

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations?: McpToolAnnotations;
}

const NODE = {
  type: "string",
  description: "Node selector: <node> or <cluster>/<node>",
} as const;

const CLUSTER = {
  type: "string",
  description: "Cluster id",
} as const;

function booleanProp(description: string): Record<string, unknown> {
  return { type: "boolean", description };
}

function integerProp(description: string, minimum = 0): Record<string, unknown> {
  return { type: "integer", minimum, description };
}

function stringArrayProp(description: string): Record<string, unknown> {
  return { type: "array", items: { type: "string" }, description };
}

const READ_ONLY_BASE = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
} as const;

const MUTATING: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const TOOLS: McpToolDefinition[] = [
  {
    name: "inventory",
    description: "List clusters and nodes (summary default; format=full for configs).",
    annotations: { title: "Inventory", ...READ_ONLY_BASE, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        cluster: CLUSTER,
        node: NODE,
        format: { type: "string", enum: ["summary", "full"], description: "Response detail" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "validate",
    description: "Validate cluster and node config files.",
    annotations: { title: "Validate Config", ...READ_ONLY_BASE, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: { cluster: CLUSTER },
      additionalProperties: false,
    },
  },
  {
    name: "health",
    description: "Check service/probe status or full node verification.",
    annotations: { title: "Health", ...READ_ONLY_BASE, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        cluster: CLUSTER,
        node: NODE,
        mode: { type: "string", enum: ["status", "verify"], description: "Check mode" },
        format: { type: "string", enum: ["summary", "full"], description: "Response detail" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "logs",
    description: "Read a bounded log tail or journal snapshot.",
    annotations: { title: "Logs", ...READ_ONLY_BASE, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        source: { type: "string", enum: ["app", "journal"], description: "Log source" },
        preset: {
          type: "string",
          enum: ["smrsiot_telemetry", "smrc_telemetry"],
          description: "Telemetry log preset",
        },
        lines: integerProp("Lines to read (default 120)"),
        max_chars: integerProp("Max returned chars (default 8192)", 1),
        grep: { type: "string", description: "Extended regex filter" },
        file: { type: "string", description: "Log file(s) relative to logsDir or absolute" },
      },
      required: ["node"],
      additionalProperties: false,
    },
  },
  {
    name: "get_log_levels",
    description: "Read logging engine and current log levels.",
    annotations: { title: "Get Log Levels", ...READ_ONLY_BASE, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: { node: NODE, cluster: CLUSTER },
      required: ["node"],
      additionalProperties: false,
    },
  },
  {
    name: "smrsiot",
    description: "SMRSIOT read-only inspect: telemetry, devices, config, diag.",
    annotations: { title: "SMRSIOT", ...READ_ONLY_BASE, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        action: {
          type: "string",
          enum: ["telemetry", "devices", "config", "diag_w1", "diag_i2c"],
          description: "Inspection action",
        },
        natural_id: { type: "string", description: "Device naturalId" },
        bus: integerProp("I2C bus number"),
        files: stringArrayProp("Config files"),
        context: { type: "string", description: "App context override" },
      },
      required: ["node", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "smrc",
    description: "SMRC read-only inspect: telemetry status, context config, rate limit.",
    annotations: { title: "SMRC", ...READ_ONLY_BASE, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        action: {
          type: "string",
          enum: ["telemetry_status", "context_config", "rate_limit_probe"],
          description: "Inspection action",
        },
        context: { type: "string", description: "Context name" },
        key: { type: "string", description: "Context parameter name filter" },
        path: { type: "string", description: "Probe URL path" },
        count: integerProp("Probe request count"),
        lines: integerProp("Log lines to scan"),
      },
      required: ["node", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "service",
    description: "Start, stop or restart the Tomcat service.",
    annotations: { title: "Service Control", ...MUTATING },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        action: { type: "string", enum: ["start", "stop", "restart"], description: "Service action" },
        timeout_seconds: integerProp("Readiness timeout seconds"),
        dry_run: booleanProp("Plan only"),
        allow_write: booleanProp("Allow mutation on ro node"),
      },
      required: ["node", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "deploy",
    description: "Deploy WAR (and optional config) with backup and readiness wait.",
    annotations: { title: "Deploy", ...MUTATING },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        app: { type: "string", description: "App name or context on hybrid node" },
        artifact: { type: "string", description: "Local WAR path override" },
        context: { type: "string", description: "Tomcat context override" },
        with_config: booleanProp("Upload declared deploy.config files"),
        build: booleanProp("Force build"),
        no_build: booleanProp("Skip build"),
        with_tests: booleanProp("Run maven tests"),
        timeout_seconds: integerProp("Readiness timeout seconds"),
        dry_run: booleanProp("Plan only"),
        allow_write: booleanProp("Allow mutation on ro node"),
      },
      required: ["node"],
      additionalProperties: false,
    },
  },
  {
    name: "set_log_levels",
    description: "Apply runtime log levels via systemd drop-in.",
    annotations: { title: "Set Log Levels", ...MUTATING },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        preset: { type: "string", enum: ["dev", "staging", "prod"], description: "Log preset" },
        set: stringArrayProp("KEY=VALUE overrides"),
        no_restart: booleanProp("Write drop-in without restart"),
        dry_run: booleanProp("Plan only"),
        allow_write: booleanProp("Allow mutation on ro node"),
        timeout_seconds: integerProp("Readiness timeout seconds"),
      },
      required: ["node"],
      additionalProperties: false,
    },
  },
  {
    name: "app_config",
    description: "SMRSIOT config pull/push or SMRC context parameters.",
    annotations: { title: "App Config", ...MUTATING },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        action: {
          type: "string",
          enum: ["pull_smrsiot", "push_smrsiot", "set_smrc_context"],
          description: "Config action",
        },
        files: stringArrayProp("Config files"),
        context: { type: "string", description: "SMRC context name" },
        set: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "SMRC context parameter map",
        },
        no_restart: booleanProp("Skip restart"),
        dry_run: booleanProp("Plan only"),
        allow_write: booleanProp("Allow mutation on ro node"),
        timeout_seconds: integerProp("Readiness timeout seconds"),
      },
      required: ["node", "action"],
      additionalProperties: false,
    },
  },
];

const LEGACY_TOOLS: McpToolDefinition[] = [
  {
    name: "list_clusters",
    description: "Deprecated: use inventory.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { ...READ_ONLY_BASE, openWorldHint: false },
  },
  {
    name: "list_nodes",
    description: "Deprecated: use inventory format=full.",
    inputSchema: {
      type: "object",
      properties: { cluster: CLUSTER },
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY_BASE, openWorldHint: false },
  },
  {
    name: "get_node",
    description: "Deprecated: use inventory node=<id> format=full.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string", description: "Node selector" },
        cluster: CLUSTER,
      },
      required: ["selector"],
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY_BASE, openWorldHint: false },
  },
  {
    name: "validate_config",
    description: "Deprecated: use validate.",
    inputSchema: {
      type: "object",
      properties: { cluster: CLUSTER },
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY_BASE, openWorldHint: false },
  },
  {
    name: "verify_node",
    description: "Deprecated: use health mode=verify.",
    inputSchema: {
      type: "object",
      properties: { selector: { type: "string" }, cluster: CLUSTER },
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY_BASE, openWorldHint: true },
  },
  {
    name: "node_status",
    description: "Deprecated: use health mode=status.",
    inputSchema: {
      type: "object",
      properties: { selector: { type: "string" }, cluster: CLUSTER },
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY_BASE, openWorldHint: true },
  },
  {
    name: "service_control",
    description: "Deprecated: use service.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        cluster: CLUSTER,
        action: { type: "string", enum: ["start", "stop", "restart"] },
        timeout_seconds: integerProp("Readiness timeout seconds"),
        allow_write: booleanProp("Allow mutation on ro node"),
        dry_run: booleanProp("Plan only"),
      },
      required: ["selector", "action"],
      additionalProperties: false,
    },
    annotations: { ...MUTATING },
  },
  {
    name: "deploy_node",
    description: "Deprecated: use deploy.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        cluster: CLUSTER,
        app: { type: "string" },
        artifact: { type: "string" },
        context: { type: "string" },
        with_config: booleanProp("Upload config files"),
        build: booleanProp("Force build"),
        no_build: booleanProp("Skip build"),
        with_tests: booleanProp("Run maven tests"),
        timeout_seconds: integerProp("Readiness timeout seconds"),
        dry_run: booleanProp("Plan only"),
        allow_write: booleanProp("Allow mutation on ro node"),
      },
      required: ["selector"],
      additionalProperties: false,
    },
    annotations: { ...MUTATING },
  },
  {
    name: "get_logs",
    description: "Deprecated: use logs.",
    inputSchema: {
      type: "object",
      properties: {
        selector: { type: "string" },
        cluster: CLUSTER,
        lines: integerProp("Lines per file"),
        grep: { type: "string" },
        file: { type: "string" },
        journal: {
          type: ["boolean", "integer"],
          description: "true for 80 journal lines, or line count",
        },
      },
      required: ["selector"],
      additionalProperties: false,
    },
    annotations: { ...READ_ONLY_BASE, openWorldHint: true },
  },
];

function readString(args: Record<string, unknown>, keys: string[], label: string): string | undefined {
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string" || value.trim() === "") {
      throw new InvalidParamsError(`${label} must be a non-empty string`);
    }
    return value.trim();
  }
  return undefined;
}

function requireString(args: Record<string, unknown>, keys: string[], label: string): string {
  const value = readString(args, keys, label);
  if (value === undefined) throw new InvalidParamsError(`Missing required parameter: ${keys[0]}`);
  return value;
}

function readNumber(args: Record<string, unknown>, keys: string[], label: string): number | undefined {
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value) || value < 0) {
      throw new InvalidParamsError(`${label} must be an integer >= 0`);
    }
    return value;
  }
  return undefined;
}

function readBoolean(args: Record<string, unknown>, keys: string[], label: string): boolean | undefined {
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "boolean") throw new InvalidParamsError(`${label} must be a boolean`);
    return value;
  }
  return undefined;
}

function readStringArray(args: Record<string, unknown>, keys: string[], label: string): string[] | undefined {
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
      throw new InvalidParamsError(`${label} must be an array of strings`);
    }
    return value.map((item) => (item as string).trim()).filter(Boolean);
  }
  return undefined;
}

function readStringRecord(
  args: Record<string, unknown>,
  keys: string[],
  label: string,
): Record<string, string> | undefined {
  for (const key of keys) {
    const value = args[key];
    if (value === undefined || value === null) continue;
    if (!isRecord(value)) throw new InvalidParamsError(`${label} must be an object of string values`);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v !== "string") {
        throw new InvalidParamsError(`${label}.${k} must be a string`);
      }
      out[k] = v;
    }
    return out;
  }
  return undefined;
}

function nodeFromArgs(args: Record<string, unknown>): ResolvedNode {
  const selector = requireString(args, ["node", "selector"], "node");
  const cluster = readString(args, ["cluster"], "cluster");
  return getConfigService().resolveNode(selector, cluster ? { cluster } : {});
}

function makeProgress(ctx: McpRequestContext): (event: { message?: string }) => void {
  let step = 0;
  return (event) => {
    step += 1;
    ctx.progress?.({
      progress: step,
      ...(event.message !== undefined ? { message: event.message } : {}),
    });
  };
}

function inventoryHandler(args: Record<string, unknown>): unknown {
  const format = readString(args, ["format"], "format") ?? "summary";
  if (format !== "summary" && format !== "full") {
    throw new InvalidParamsError("format must be summary or full");
  }
  const config = getConfigService();
  const selector = readString(args, ["node", "selector"], "node");
  const cluster = readString(args, ["cluster"], "cluster");
  if (selector) {
    const node = config.resolveNode(selector, cluster ? { cluster } : {});
    const pub = config.describeNode(node);
    return { node: format === "full" ? pub : toNodeSummary(pub) };
  }
  const nodes = config.listNodes(cluster);
  const allNodes = cluster ? config.listNodes() : nodes;
  const clusters = config
    .listClusters()
    .filter((item) => cluster === undefined || item.id === cluster)
    .map((item) => ({
      id: item.id,
      ...(item.description !== undefined ? { description: item.description } : {}),
      nodeCount: allNodes.filter((node) => node.cluster === item.id).length,
    }));
  const described = nodes.map((node) => config.describeNode(node));
  return {
    clusters,
    nodes: format === "full" ? described : described.map((node) => toNodeSummary(node)),
  };
}

function validateHandler(args: Record<string, unknown>): unknown {
  const cluster = readString(args, ["cluster"], "cluster");
  return getConfigService().validate(cluster);
}

async function healthHandler(args: Record<string, unknown>, ctx: McpRequestContext): Promise<unknown> {
  const mode = readString(args, ["mode"], "mode") ?? "status";
  if (mode !== "status" && mode !== "verify") {
    throw new InvalidParamsError("mode must be status or verify");
  }
  const format = readString(args, ["format"], "format") ?? "summary";
  if (format !== "summary" && format !== "full") {
    throw new InvalidParamsError("format must be summary or full");
  }
  const config = getConfigService();
  const selector = readString(args, ["node", "selector"], "node");
  const cluster = readString(args, ["cluster"], "cluster");
  const targets = selector
    ? [config.resolveNode(selector, cluster ? { cluster } : {})]
    : config.listNodes(cluster);
  const total = targets.length;
  const results: HealthNodeResult[] = [];
  for (let index = 0; index < targets.length; index += 1) {
    if (ctx.signal.aborted) throw new DomainError("CANCELLED", "Operation cancelled");
    const node = targets[index]!;
    const pub = config.describeNode(node);
    let entry: HealthNodeResult;
    if (mode === "verify") {
      try {
        const verified = verifyService.verify(node);
        entry = {
          selector: pub.selector,
          cluster: node.cluster,
          id: node.id,
          ok: verified.ok,
          checks: verified.checks,
        };
      } catch (error) {
        const detail = scrubSecrets(error instanceof Error ? error.message : String(error));
        entry = {
          selector: pub.selector,
          cluster: node.cluster,
          id: node.id,
          ok: false,
          checks: [{ name: "error", ok: false, detail }],
          error: detail,
        };
      }
    } else {
      try {
        const status = runtimeService.status(node);
        entry = {
          selector: pub.selector,
          cluster: node.cluster,
          id: node.id,
          ok: status.ok,
          active: status.active,
          probes: status.probes,
        };
      } catch (error) {
        const detail = scrubSecrets(error instanceof Error ? error.message : String(error));
        entry = {
          selector: pub.selector,
          cluster: node.cluster,
          id: node.id,
          ok: false,
          active: "error",
          probes: [],
          error: detail,
        };
      }
    }
    results.push(entry);
    ctx.progress?.({
      progress: index + 1,
      total,
      message: `${pub.selector} ${entry.ok ? "ok" : "failed"}`,
    });
  }
  if (format === "full") {
    const summary = toHealthSummary(mode as "status" | "verify", results);
    return {
      ok: summary.ok,
      mode,
      checked: summary.checked,
      healthy: summary.healthy,
      results,
    };
  }
  return toHealthSummary(mode as "status" | "verify", results);
}

function logsHandler(args: Record<string, unknown>): unknown {
  const node = nodeFromArgs(args);
  const source = readString(args, ["source"], "source") ?? "app";
  if (source !== "app" && source !== "journal") {
    throw new InvalidParamsError("source must be app or journal");
  }
  const presetRaw = readString(args, ["preset"], "preset");
  if (presetRaw !== undefined && presetRaw !== "smrsiot_telemetry" && presetRaw !== "smrc_telemetry") {
    throw new InvalidParamsError("preset must be smrsiot_telemetry or smrc_telemetry");
  }
  const preset = presetRaw as "smrsiot_telemetry" | "smrc_telemetry" | undefined;
  const lines = readNumber(args, ["lines"], "lines") ?? 120;
  const maxChars = readNumber(args, ["max_chars", "maxChars"], "max_chars") ?? 8192;
  if (maxChars < 1) throw new InvalidParamsError("max_chars must be >= 1");
  const grep = readString(args, ["grep"], "grep");
  const file = readString(args, ["file"], "file");

  let text: string;
  let files: string[] | undefined;
  if (preset !== undefined) {
    const result = logsService.readPreset(node, {
      preset,
      lines,
      ...(grep !== undefined ? { grep } : {}),
      ...(file !== undefined ? { file } : {}),
      ...(source === "journal" ? { journal: lines } : {}),
    });
    text = result.text;
    files = result.files;
  } else if (source === "journal") {
    const result = logsService.journal(node, lines, grep);
    text = result.text;
  } else {
    const result = logsService.read(node, {
      lines,
      ...(grep !== undefined ? { grep } : {}),
      ...(file !== undefined ? { file } : {}),
    });
    text = result.text;
    files = result.files;
  }
  const tail = truncateLogTail(scrubSecrets(text), maxChars);
  return {
    nodeId: node.id,
    source,
    ...(preset !== undefined ? { preset } : {}),
    ...(files !== undefined ? { files } : {}),
    ...(source === "journal" ? { journal: lines } : {}),
    ...tail,
  };
}

function getLogLevelsHandler(args: Record<string, unknown>): unknown {
  return logLevelsService.getConfig(nodeFromArgs(args));
}

function smrsiotHandler(args: Record<string, unknown>): unknown {
  const node = nodeFromArgs(args);
  const action = requireString(args, ["action"], "action");
  const naturalId = readString(args, ["natural_id", "naturalId"], "natural_id");
  const bus = readNumber(args, ["bus"], "bus");
  const files = readStringArray(args, ["files"], "files");
  const context = readString(args, ["context"], "context");
  switch (action) {
    case "telemetry":
      return smrsiotService.getTelemetry(node, context !== undefined ? { context } : {});
    case "devices":
      return smrsiotService.getDevices(node, naturalId !== undefined ? { naturalId } : {});
    case "config":
      return smrsiotService.getConfig(node, files !== undefined ? { files } : {});
    case "diag_w1":
      return smrsiotService.diagW1(node);
    case "diag_i2c":
      return smrsiotService.diagI2c(node, bus !== undefined ? { bus } : {});
    default:
      throw new InvalidParamsError("action must be one of: telemetry, devices, config, diag_w1, diag_i2c");
  }
}

function smrcHandler(args: Record<string, unknown>): unknown {
  const node = nodeFromArgs(args);
  const action = requireString(args, ["action"], "action");
  const context = readString(args, ["context"], "context");
  const key = readString(args, ["key"], "key");
  const probePath = readString(args, ["path"], "path");
  const count = readNumber(args, ["count"], "count");
  const lines = readNumber(args, ["lines"], "lines");
  switch (action) {
    case "telemetry_status":
      return smrcService.getTelemetryStatus(node, lines !== undefined ? { lines } : {});
    case "context_config":
      return smrcService.getContextConfig(node, {
        ...(context !== undefined ? { context } : {}),
        ...(key !== undefined ? { key } : {}),
      });
    case "rate_limit_probe":
      return smrcService.rateLimitProbe(node, {
        ...(probePath !== undefined ? { path: probePath } : {}),
        ...(count !== undefined ? { count } : {}),
      });
    default:
      throw new InvalidParamsError("action must be one of: telemetry_status, context_config, rate_limit_probe");
  }
}

async function serviceHandler(args: Record<string, unknown>, ctx: McpRequestContext): Promise<unknown> {
  const node = nodeFromArgs(args);
  const action = requireString(args, ["action"], "action");
  if (action !== "start" && action !== "stop" && action !== "restart") {
    throw new InvalidParamsError("action must be one of: start, stop, restart");
  }
  const timeoutSeconds = readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds");
  const dryRun = readBoolean(args, ["dry_run", "dryRun"], "dry_run") ?? false;
  const allowWrite = readBoolean(args, ["allow_write", "allowWrite"], "allow_write");
  const config = getConfigService();
  const pub = config.describeNode(node);
  if (dryRun) {
    return {
      dryRun: true,
      action,
      nodeId: node.id,
      selector: pub.selector,
      service: node.tomcat.service,
      access: node.access,
      timeoutSeconds: timeoutSeconds ?? 180,
    };
  }
  const result = await runtimeService.controlService(node, action, {
    timeoutSeconds,
    allowWrite,
    signal: ctx.signal,
    onProgress: makeProgress(ctx),
  });
  return { dryRun: false, ...result };
}

async function deployHandler(args: Record<string, unknown>, ctx: McpRequestContext): Promise<unknown> {
  const selector = requireString(args, ["node", "selector"], "node");
  const cluster = readString(args, ["cluster"], "cluster");
  const options = {
    app: readString(args, ["app"], "app"),
    artifact: readString(args, ["artifact"], "artifact"),
    context: readString(args, ["context"], "context"),
    withConfig: readBoolean(args, ["with_config", "withConfig"], "with_config"),
    build: readBoolean(args, ["build"], "build"),
    noBuild: readBoolean(args, ["no_build", "noBuild"], "no_build"),
    withTests: readBoolean(args, ["with_tests", "withTests"], "with_tests"),
    timeoutSeconds: readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds"),
    dryRun: readBoolean(args, ["dry_run", "dryRun"], "dry_run") ?? false,
    allowWrite: readBoolean(args, ["allow_write", "allowWrite"], "allow_write"),
    signal: ctx.signal,
    onProgress: makeProgress(ctx),
  };
  const result = await deployService.deploy(selector, options, cluster ? { cluster } : {});
  return toDeployDto(result);
}

async function setLogLevelsHandler(args: Record<string, unknown>, ctx: McpRequestContext): Promise<unknown> {
  const node = nodeFromArgs(args);
  const preset = readString(args, ["preset"], "preset");
  const set = readStringArray(args, ["set"], "set");
  const noRestart = readBoolean(args, ["no_restart", "noRestart"], "no_restart");
  const dryRun = readBoolean(args, ["dry_run", "dryRun"], "dry_run");
  const allowWrite = readBoolean(args, ["allow_write", "allowWrite"], "allow_write");
  const timeoutSeconds = readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds");
  const result = await logLevelsService.apply(node, {
    preset,
    set,
    noRestart,
    dryRun,
    allowWrite,
    timeoutSeconds,
    signal: ctx.signal,
    onProgress: makeProgress(ctx),
  });
  return toLogLevelsApplyDto(result);
}

async function appConfigHandler(args: Record<string, unknown>, ctx: McpRequestContext): Promise<unknown> {
  const node = nodeFromArgs(args);
  const action = requireString(args, ["action"], "action");
  const files = readStringArray(args, ["files"], "files");
  const context = readString(args, ["context"], "context");
  const set = readStringRecord(args, ["set"], "set");
  const noRestart = readBoolean(args, ["no_restart", "noRestart"], "no_restart");
  const dryRun = readBoolean(args, ["dry_run", "dryRun"], "dry_run") ?? false;
  const allowWrite = readBoolean(args, ["allow_write", "allowWrite"], "allow_write");
  const timeoutSeconds = readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds");
  if (ctx.signal.aborted) throw new DomainError("CANCELLED", "Operation cancelled");
  switch (action) {
    case "pull_smrsiot":
      return smrsiotService.pullConfig(node, { files, dryRun });
    case "push_smrsiot":
      return await smrsiotService.pushConfig(node, {
        files,
        noRestart,
        dryRun,
        allowWrite,
        timeoutSeconds,
      });
    case "set_smrc_context":
      return await smrcService.setContextConfig(node, {
        context,
        set: set ?? {},
        noRestart,
        dryRun,
        allowWrite,
        timeoutSeconds,
      });
    default:
      throw new InvalidParamsError("action must be one of: pull_smrsiot, push_smrsiot, set_smrc_context");
  }
}

type ToolHandler = (args: Record<string, unknown>, ctx: McpRequestContext) => unknown | Promise<unknown>;

const BASE_HANDLERS: Record<string, ToolHandler> = {
  inventory: inventoryHandler,
  validate: validateHandler,
  health: healthHandler,
  logs: logsHandler,
  get_log_levels: getLogLevelsHandler,
  smrsiot: smrsiotHandler,
  smrc: smrcHandler,
  service: serviceHandler,
  deploy: deployHandler,
  set_log_levels: setLogLevelsHandler,
  app_config: appConfigHandler,
};

const LEGACY_HANDLERS: Record<string, ToolHandler> = {
  async list_clusters(_args, ctx) {
    const result = inventoryHandler({}) as { clusters: unknown };
    return result.clusters;
  },
  async list_nodes(args, ctx) {
    const cluster = readString(args, ["cluster"], "cluster");
    const result = inventoryHandler({
      ...(cluster !== undefined ? { cluster } : {}),
      format: "full",
    }) as { nodes: unknown };
    return result.nodes;
  },
  async get_node(args, ctx) {
    const selector = requireString(args, ["selector", "node"], "selector");
    const cluster = readString(args, ["cluster"], "cluster");
    const result = inventoryHandler({
      node: selector,
      ...(cluster !== undefined ? { cluster } : {}),
      format: "full",
    }) as { node: unknown };
    return result.node;
  },
  validate_config: validateHandler,
  async verify_node(args, ctx) {
    const selector = readString(args, ["selector", "node"], "selector");
    const cluster = readString(args, ["cluster"], "cluster");
    if (selector === undefined && cluster === undefined) {
      throw new InvalidParamsError("Provide selector or cluster");
    }
    const result = (await healthHandler(
      {
        ...(selector !== undefined ? { node: selector } : {}),
        ...(cluster !== undefined ? { cluster } : {}),
        mode: "verify",
        format: "full",
      },
      ctx,
    )) as { ok: boolean; results: unknown };
    return { ok: result.ok, results: result.results };
  },
  async node_status(args, ctx) {
    const selector = readString(args, ["selector", "node"], "selector");
    const cluster = readString(args, ["cluster"], "cluster");
    if (selector === undefined && cluster === undefined) {
      throw new InvalidParamsError("Provide selector or cluster");
    }
    const result = (await healthHandler(
      {
        ...(selector !== undefined ? { node: selector } : {}),
        ...(cluster !== undefined ? { cluster } : {}),
        mode: "status",
        format: "full",
      },
      ctx,
    )) as {
      ok: boolean;
      results: Array<HealthNodeResult>;
    };
    return {
      ok: result.ok,
      results: result.results.map((item) => ({
        selector: item.selector,
        cluster: item.cluster,
        id: item.id,
        ok: item.ok,
        status: item.error
          ? { active: `error: ${item.error}`, probes: [], ok: false }
          : { active: item.active ?? "", probes: item.probes ?? [], ok: item.ok },
      })),
    };
  },
  service_control: serviceHandler,
  deploy_node: deployHandler,
  async get_logs(args, ctx) {
    const journalRaw = args.journal;
    let source: "app" | "journal" | undefined;
    let lines = readNumber(args, ["lines"], "lines");
    if (journalRaw !== undefined && journalRaw !== null) {
      if (journalRaw === true) {
        source = "journal";
        if (lines === undefined) lines = 80;
      } else if (journalRaw === false) {
        source = "app";
      } else if (
        typeof journalRaw === "number" &&
        Number.isInteger(journalRaw) &&
        journalRaw >= 0
      ) {
        source = "journal";
        lines = journalRaw;
      } else {
        throw new InvalidParamsError("journal must be a boolean or an integer >= 0");
      }
    }
    const forwarded: Record<string, unknown> = { ...args };
    delete forwarded.journal;
    if (source !== undefined) forwarded.source = source;
    if (lines !== undefined) forwarded.lines = lines;
    if (forwarded.node === undefined && forwarded.selector !== undefined) {
      forwarded.node = forwarded.selector;
    }
    return logsHandler(forwarded);
  },
};

function legacyEnabled(): boolean {
  return process.env.GENESISTECH_MCP_LEGACY_TOOLS === "1";
}

export function listTools(): McpToolDefinition[] {
  const tools = structuredClone(TOOLS);
  if (legacyEnabled()) {
    tools.push(...structuredClone(LEGACY_TOOLS));
  }
  return tools;
}

export function hasTool(name: string): boolean {
  if (Object.prototype.hasOwnProperty.call(BASE_HANDLERS, name)) return true;
  return legacyEnabled() && Object.prototype.hasOwnProperty.call(LEGACY_HANDLERS, name);
}

export async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx?: McpRequestContext,
): Promise<unknown> {
  const context: McpRequestContext = ctx ?? { signal: new AbortController().signal };
  const base = BASE_HANDLERS[name];
  if (base) return await base(args, context);
  if (legacyEnabled()) {
    const legacy = LEGACY_HANDLERS[name];
    if (legacy) return await legacy(args, context);
  }
  throw new InvalidParamsError(`Unknown tool: ${name}`);
}
