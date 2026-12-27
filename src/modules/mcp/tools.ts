import { getConfigService, type ResolvedNode } from "../config/index.ts";
import { runtimeService } from "../runtime/index.ts";
import { verifyService } from "../verify/index.ts";
import { deployService } from "../deploy/index.ts";
import { logsService } from "../logs/index.ts";
import { logLevelsService } from "../loglevels/index.ts";
import {
  smrsiotService,
  smrsiotPreflightService,
  smrcService,
  smrcDbService,
  smrcAdminService,
} from "../smrs/index.ts";
import { reconfigureGatewayService } from "../smrs/workflow.ts";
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
        since: { type: "string", description: "Time filter (ISO timestamp or journalctl --since)" },
        context: integerProp("Context lines around grep match (0-20)"),
        ignore_case: booleanProp("Case-insensitive filter"),
        trace_id: { type: "string", description: "Literal traceId filter" },
        ip: { type: "string", description: "Literal IP address filter" },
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
    description: "SMRSIOT read-only inspect: telemetry, devices, config, diag, preflight.",
    annotations: { title: "SMRSIOT", ...READ_ONLY_BASE, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        action: {
          type: "string",
          enum: ["telemetry", "devices", "config", "diag_w1", "diag_i2c", "preflight"],
          description: "Inspection action",
        },
        natural_id: { type: "string", description: "Device naturalId" },
        bus: integerProp("I2C bus number"),
        files: stringArrayProp("Config files"),
        context: { type: "string", description: "App context override" },
        source: { type: "string", enum: ["local", "remote"], description: "Preflight config source" },
        smrc_node: { type: "string", description: "Optional SMRC node for roomCode DB cross-check" },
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
        max_chars: integerProp("Max returned chars for recentLines (default 12000)", 200),
        max_lines: integerProp("Max recentLines returned (default 50)", 1),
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
  {
    name: "smrc_db",
    description: "Read-only secret-safe SMRC database query & telemetry freshness metrics.",
    annotations: { title: "SMRC DB Read-Only", ...READ_ONLY_BASE, openWorldHint: true },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        action: {
          type: "string",
          enum: ["query", "telemetry_metrics"],
          description: "DB inspection action",
        },
        sql: { type: "string", description: "Single read-only SQL statement (SELECT/SHOW/DESCRIBE/EXPLAIN)" },
        limit: integerProp("Max rows (1-500)", 1),
        context_xml_path: { type: "string", description: "Explicit Tomcat context.xml path override" },
        gateway_id: { type: "string", description: "Gateway ID filter for telemetry_metrics" },
        natural_ids: stringArrayProp("Natural IDs filter for telemetry_metrics"),
        stale_threshold_seconds: integerProp("Freshness threshold in seconds", 1),
      },
      required: ["node", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "smrc_admin",
    description: "SMRC HTTP API operations: rooms, hardware-configs, setup, on-demand telemetry.",
    annotations: { title: "SMRC Admin API", ...MUTATING },
    inputSchema: {
      type: "object",
      properties: {
        node: NODE,
        cluster: CLUSTER,
        action: {
          type: "string",
          enum: [
            "list_rooms",
            "upsert_room",
            "list_hardware_configs",
            "delete_hardware_configs",
            "trigger_setup",
            "trigger_telemetry",
          ],
          description: "SMRC API operation",
        },
        room_code: { type: "string", description: "Room code for upsert_room" },
        gateway_id: { type: "string", description: "Gateway ID" },
        config_id: { type: "string", description: "Hardware config ID for delete_hardware_configs" },
        method: { type: "string", enum: ["POST", "PUT"], description: "HTTP method for upsert_room" },
        endpoint: { type: "string", description: "Optional setup endpoint path override" },
        payload: { type: "object", description: "JSON body for upsert_room or trigger_setup" },
        token: { type: "string", description: "Optional SMRC bearer token override" },
        dry_run: booleanProp("Plan only"),
        allow_write: booleanProp("Allow mutation on ro node"),
      },
      required: ["node", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "reconfigure_gateway",
    description: "Orchestrated gateway reconfiguration: preflight, backup, push, restart, delete configs, setup, verify telemetry.",
    annotations: { title: "Reconfigure Gateway", ...MUTATING },
    inputSchema: {
      type: "object",
      properties: {
        gateway: { type: "string", description: "Gateway node selector (<node> or <cluster>/<node>)" },
        smrc_node: { type: "string", description: "SMRC main server node selector" },
        cluster: CLUSTER,
        gateway_id: { type: "string", description: "Gateway ID override (defaults to gateway node id)" },
        files: stringArrayProp("Config files to push (default config.properties, setup.json)"),
        skip_preflight: booleanProp("Skip preflight validation"),
        skip_delete_configs: booleanProp("Skip deleting existing hardware-configs"),
        timeout_seconds: integerProp("Restart readiness timeout seconds"),
        dry_run: booleanProp("Plan only (runs read-only preflight, zero mutations)"),
        allow_write: booleanProp("Allow mutation on ro node"),
      },
      required: ["gateway", "smrc_node"],
      additionalProperties: false,
    },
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

function makeProgress(
  ctx: McpRequestContext,
): (event: { progress?: number; total?: number; message?: string; phase?: string; nodeId?: string }) => void {
  let step = 0;
  return (event) => {
    step += 1;
    const update: {
      progress: number;
      total?: number;
      message?: string;
      phase?: string;
      nodeId?: string;
    } = {
      progress: event.progress ?? step,
      ...(event.total !== undefined ? { total: event.total } : {}),
      ...(event.message !== undefined ? { message: event.message } : {}),
      ...(event.phase !== undefined ? { phase: event.phase } : {}),
      ...(event.nodeId !== undefined ? { nodeId: event.nodeId } : {}),
    };
    ctx.progress?.(update);
    if (ctx.onProgress && ctx.onProgress !== ctx.progress) {
      ctx.onProgress(update);
    }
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
          ssh: status.ssh,
          service: status.service,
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
  const since = readString(args, ["since"], "since");
  const context = readNumber(args, ["context"], "context");
  const ignoreCase = readBoolean(args, ["ignore_case", "ignoreCase"], "ignore_case");
  const traceId = readString(args, ["trace_id", "traceId"], "trace_id");
  const ip = readString(args, ["ip"], "ip");

  const filterOpts = {
    ...(grep !== undefined ? { grep } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(ignoreCase !== undefined ? { ignoreCase } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
    ...(ip !== undefined ? { ip } : {}),
  };

  let text: string;
  let files: string[] | undefined;
  if (preset !== undefined) {
    const result = logsService.readPreset(node, {
      preset,
      lines,
      ...filterOpts,
      ...(file !== undefined ? { file } : {}),
      ...(source === "journal" ? { journal: lines } : {}),
    });
    text = result.text;
    files = result.files;
  } else if (source === "journal") {
    const result = logsService.journal(node, lines, filterOpts);
    text = result.text;
  } else {
    const result = logsService.read(node, {
      lines,
      ...filterOpts,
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
  const sourceRaw = readString(args, ["source"], "source");
  const smrcNodeSelector = readString(args, ["smrc_node", "smrcNode"], "smrc_node");
  const cluster = readString(args, ["cluster"], "cluster");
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
    case "preflight": {
      if (sourceRaw !== undefined && sourceRaw !== "local" && sourceRaw !== "remote") {
        throw new InvalidParamsError("source must be local or remote");
      }
      let knownRoomCodes: string[] | undefined;
      if (smrcNodeSelector) {
        const smrcNode = getConfigService().resolveNode(smrcNodeSelector, cluster ? { cluster } : {});
        const roomQuery = smrcDbService.query(smrcNode, { sql: "SELECT code FROM rooms", limit: 500 });
        knownRoomCodes = roomQuery.rows.map((r) => r.code ?? r.room_code ?? "").filter(Boolean);
      }
      return smrsiotPreflightService.validate(node, {
        ...(sourceRaw ? { source: sourceRaw as "local" | "remote" } : {}),
        ...(knownRoomCodes ? { knownRoomCodes } : {}),
      });
    }
    default:
      throw new InvalidParamsError(
        "action must be one of: telemetry, devices, config, diag_w1, diag_i2c, preflight",
      );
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
  const maxChars = readNumber(args, ["max_chars", "maxChars"], "max_chars");
  const maxLines = readNumber(args, ["max_lines", "maxLines"], "max_lines");
  switch (action) {
    case "telemetry_status":
      return smrcService.getTelemetryStatus(node, {
        ...(lines !== undefined ? { lines } : {}),
        ...(maxChars !== undefined ? { maxChars } : {}),
        ...(maxLines !== undefined ? { maxLines } : {}),
      });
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

function smrcDbHandler(args: Record<string, unknown>): unknown {
  const node = nodeFromArgs(args);
  const action = requireString(args, ["action"], "action");
  const sql = readString(args, ["sql"], "sql");
  const limit = readNumber(args, ["limit"], "limit");
  const contextXmlPath = readString(args, ["context_xml_path", "contextXmlPath"], "context_xml_path");
  const gatewayId = readString(args, ["gateway_id", "gatewayId"], "gateway_id");
  const naturalIds = readStringArray(args, ["natural_ids", "naturalIds"], "natural_ids");
  const staleThresholdSeconds = readNumber(
    args,
    ["stale_threshold_seconds", "staleThresholdSeconds"],
    "stale_threshold_seconds",
  );
  switch (action) {
    case "query":
      if (!sql) throw new InvalidParamsError("Missing required parameter: sql");
      return smrcDbService.query(node, {
        sql,
        ...(limit !== undefined ? { limit } : {}),
        ...(contextXmlPath !== undefined ? { contextXmlPath } : {}),
      });
    case "telemetry_metrics":
      return smrcDbService.getTelemetryMetrics(node, {
        ...(gatewayId !== undefined ? { gatewayId } : {}),
        ...(naturalIds !== undefined ? { naturalIds } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(staleThresholdSeconds !== undefined ? { staleThresholdSeconds } : {}),
      });
    default:
      throw new InvalidParamsError("action must be one of: query, telemetry_metrics");
  }
}

function smrcAdminHandler(args: Record<string, unknown>): unknown {
  const node = nodeFromArgs(args);
  const action = requireString(args, ["action"], "action");
  const roomCode = readString(args, ["room_code", "roomCode"], "room_code");
  const gatewayId = readString(args, ["gateway_id", "gatewayId"], "gateway_id");
  const configId = readString(args, ["config_id", "configId"], "config_id");
  const method = readString(args, ["method"], "method");
  const endpoint = readString(args, ["endpoint"], "endpoint");
  const token = readString(args, ["token", "api_token", "apiToken"], "token");
  const dryRun = readBoolean(args, ["dry_run", "dryRun"], "dry_run") ?? false;
  const allowWrite = readBoolean(args, ["allow_write", "allowWrite"], "allow_write");
  const payloadRaw = args.payload;
  let payload: Record<string, unknown> | undefined;
  if (payloadRaw !== undefined && payloadRaw !== null) {
    if (!isRecord(payloadRaw)) throw new InvalidParamsError("payload must be an object");
    payload = payloadRaw;
  }

  switch (action) {
    case "list_rooms":
      return smrcAdminService.listRooms(node, token ? { token } : {});
    case "upsert_room":
      if (!roomCode) throw new InvalidParamsError("Missing required parameter: room_code");
      if (method !== undefined && method !== "POST" && method !== "PUT") {
        throw new InvalidParamsError("method must be POST or PUT");
      }
      return smrcAdminService.upsertRoom(node, {
        roomCode,
        payload: payload ?? {},
        ...(method ? { method: method as "POST" | "PUT" } : {}),
        ...(token ? { token } : {}),
        dryRun,
        allowWrite,
      });
    case "list_hardware_configs":
      return smrcAdminService.listHardwareConfigs(node, {
        ...(gatewayId ? { gatewayId } : {}),
        ...(token ? { token } : {}),
      });
    case "delete_hardware_configs":
      return smrcAdminService.deleteHardwareConfigs(node, {
        ...(gatewayId ? { gatewayId } : {}),
        ...(configId ? { configId } : {}),
        ...(token ? { token } : {}),
        dryRun,
        allowWrite,
      });
    case "trigger_setup":
      if (!gatewayId) throw new InvalidParamsError("Missing required parameter: gateway_id");
      return smrcAdminService.triggerSetup(node, {
        gatewayId,
        ...(payload ? { payload } : {}),
        ...(endpoint ? { endpoint } : {}),
        ...(token ? { token } : {}),
        dryRun,
        allowWrite,
      });
    case "trigger_telemetry":
      if (!gatewayId) throw new InvalidParamsError("Missing required parameter: gateway_id");
      return smrcAdminService.triggerTelemetry(node, {
        gatewayId,
        ...(token ? { token } : {}),
        dryRun,
        allowWrite,
      });
    default:
      throw new InvalidParamsError(
        "action must be one of: list_rooms, upsert_room, list_hardware_configs, delete_hardware_configs, trigger_setup, trigger_telemetry",
      );
  }
}

async function reconfigureGatewayHandler(
  args: Record<string, unknown>,
  ctx: McpRequestContext,
): Promise<unknown> {
  const gatewaySelector = requireString(args, ["gateway", "node"], "gateway");
  const smrcSelector = requireString(args, ["smrc_node", "smrcNode"], "smrc_node");
  const cluster = readString(args, ["cluster"], "cluster");
  const config = getConfigService();
  const gatewayNode = config.resolveNode(gatewaySelector, cluster ? { cluster } : {});
  const smrcNode = config.resolveNode(smrcSelector, cluster ? { cluster } : {});
  return await reconfigureGatewayService.run(gatewayNode, smrcNode, {
    gatewayId: readString(args, ["gateway_id", "gatewayId"], "gateway_id"),
    files: readStringArray(args, ["files"], "files"),
    skipPreflight: readBoolean(args, ["skip_preflight", "skipPreflight"], "skip_preflight"),
    skipDeleteConfigs: readBoolean(
      args,
      ["skip_delete_configs", "skipDeleteConfigs"],
      "skip_delete_configs",
    ),
    timeoutSeconds: readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds"),
    dryRun: readBoolean(args, ["dry_run", "dryRun"], "dry_run") ?? false,
    allowWrite: readBoolean(args, ["allow_write", "allowWrite"], "allow_write"),
    signal: ctx.signal,
    onProgress: makeProgress(ctx),
  });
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
  smrc_db: smrcDbHandler,
  smrc_admin: smrcAdminHandler,
  reconfigure_gateway: reconfigureGatewayHandler,
};

export function listTools(): McpToolDefinition[] {
  return structuredClone(TOOLS);
}

export function hasTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(BASE_HANDLERS, name);
}

export async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx?: McpRequestContext,
): Promise<unknown> {
  const context: McpRequestContext = ctx ?? { signal: new AbortController().signal };
  const base = BASE_HANDLERS[name];
  if (base) return await base(args, context);
  throw new InvalidParamsError(`Unknown tool: ${name}`);
}
