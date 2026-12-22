import { getConfigService, type ResolvedNode } from "../config/index.ts";
import { runtimeService } from "../runtime/index.ts";
import { verifyService } from "../verify/index.ts";
import { deployService } from "../deploy/index.ts";
import { logsService, type LogsOptions } from "../logs/index.ts";
import { logLevelsService } from "../loglevels/index.ts";
import { InvalidParamsError } from "./protocol.ts";

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties?: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
}

const SELECTOR = {
  type: "string",
  description: "Node selector: <node> or <cluster>/<node>",
} as const;

const CLUSTER = {
  type: "string",
  description: "Cluster id (scopes a list or disambiguates the selector)",
} as const;

function booleanProp(description: string): Record<string, unknown> {
  return { type: "boolean", description };
}

function integerProp(description: string): Record<string, unknown> {
  return { type: "integer", minimum: 0, description };
}

export const TOOLS: McpToolDefinition[] = [
  {
    name: "list_clusters",
    description: "List configured clusters with id, description and nodeCount.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "list_nodes",
    description: "List public node configs (secrets redacted), optionally filtered to one cluster.",
    inputSchema: { type: "object", properties: { cluster: CLUSTER }, additionalProperties: false },
  },
  {
    name: "get_node",
    description: "Get the public config of one node by selector (secrets redacted; shows secret resolution status).",
    inputSchema: {
      type: "object",
      properties: { selector: SELECTOR, cluster: CLUSTER },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "validate_config",
    description: "Validate cluster/node config files; returns { ok, errors, clusters, nodes }.",
    inputSchema: { type: "object", properties: { cluster: CLUSTER }, additionalProperties: false },
  },
  {
    name: "verify_node",
    description: "Verify one node by selector or all nodes in a cluster (connection, service, dirs, log engine, probes). Returns { ok, results }.",
    inputSchema: {
      type: "object",
      properties: { selector: SELECTOR, cluster: CLUSTER },
      additionalProperties: false,
    },
  },
  {
    name: "node_status",
    description: "Check systemd service state and HTTP probes for one node or all nodes in a cluster. Returns { ok, results }.",
    inputSchema: {
      type: "object",
      properties: { selector: SELECTOR, cluster: CLUSTER },
      additionalProperties: false,
    },
  },
  {
    name: "service_control",
    description:
      "Start, stop or restart the Tomcat service on a node. Only allowed for access=rw or with allow_write=true. dry_run=true returns the plan without touching the node.",
    inputSchema: {
      type: "object",
      properties: {
        selector: SELECTOR,
        cluster: CLUSTER,
        action: { type: "string", enum: ["start", "stop", "restart"], description: "systemd action" },
        timeout_seconds: integerProp("Readiness timeout in seconds (default 180)"),
        allow_write: booleanProp("Required to mutate a node with access=ro"),
        dry_run: booleanProp("Plan only; no transport calls (default false)"),
      },
      required: ["selector", "action"],
      additionalProperties: false,
    },
  },
  {
    name: "deploy_node",
    description:
      "Deploy WAR and optionally config files to a node, with backup and readiness wait. dry_run defaults to false and mutates the remote node; set dry_run=true to plan with zero transport calls. Readonly nodes (access=ro) require allow_write=true unless dry_run=true.",
    inputSchema: {
      type: "object",
      properties: {
        selector: SELECTOR,
        cluster: CLUSTER,
        artifact: { type: "string", description: "Local WAR path override (default node deploy.war)" },
        context: { type: "string", description: "Tomcat context override (default node deploy.context)" },
        with_config: booleanProp("Upload deploy.config files declared on the node"),
        build: booleanProp("Force build when build.type=maven"),
        no_build: booleanProp("Skip build even when build.type=maven"),
        with_tests: booleanProp("Run maven verify with tests instead of skipping tests"),
        timeout_seconds: integerProp("Readiness timeout in seconds (default 180)"),
        dry_run: booleanProp("Plan only; zero transport calls (default false)"),
        allow_write: booleanProp("Required to mutate a node with access=ro"),
      },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "get_logs",
    description:
      "Read recent application logs for a node (tail per logging.files, optional grep/file filter) or systemd journal (journal=true for 80 lines or journal=N). Returns { text, ... }. Streaming follow and fetch are CLI-only.",
    inputSchema: {
      type: "object",
      properties: {
        selector: SELECTOR,
        cluster: CLUSTER,
        lines: integerProp("Lines per file (default 120)"),
        grep: { type: "string", description: "Extended regex filter applied to tail output" },
        file: { type: "string", description: "Comma-separated log files (absolute or relative to logsDir)" },
        journal: {
          description: "Read systemd journal: true (80 lines) or a line count N",
          oneOf: [{ type: "boolean" }, { type: "integer", minimum: 0 }],
        },
      },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "get_log_levels",
    description: "Show logging engine, detect actual WAR log engine, and read current log levels from the systemd drop-in.",
    inputSchema: {
      type: "object",
      properties: { selector: SELECTOR, cluster: CLUSTER },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "set_log_levels",
    description:
      "Apply log levels via systemd drop-in for a runtime-configurable node. Provide preset and/or set overrides (KEY=VALUE). dry_run=true plans only; readonly nodes require allow_write=true when not dry_run.",
    inputSchema: {
      type: "object",
      properties: {
        selector: SELECTOR,
        cluster: CLUSTER,
        preset: { type: "string", enum: ["dev", "staging", "prod"], description: "Log level preset" },
        set: {
          description: "KEY=VALUE overrides (repeatable); accept a single string or an array",
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" } },
          ],
        },
        no_restart: booleanProp("Write drop-in and daemon-reload without restarting"),
        dry_run: booleanProp("Plan only (default false)"),
        allow_write: booleanProp("Required to mutate a node with access=ro"),
        timeout_seconds: integerProp("Readiness timeout in seconds"),
      },
      required: ["selector"],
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

function nodeFromArgs(args: Record<string, unknown>): ResolvedNode {
  const selector = requireString(args, ["selector", "node"], "selector");
  const cluster = readString(args, ["cluster"], "cluster");
  return getConfigService().resolveNode(selector, cluster ? { cluster } : {});
}

function targetsFromArgs(args: Record<string, unknown>): ResolvedNode[] {
  const selector = readString(args, ["selector", "node"], "selector");
  const cluster = readString(args, ["cluster"], "cluster");
  if (!selector && !cluster) throw new InvalidParamsError("Provide selector or cluster");
  const config = getConfigService();
  if (selector) return [config.resolveNode(selector, cluster ? { cluster } : {})];
  return config.listNodes(cluster);
}

const HANDLERS: Record<string, (args: Record<string, unknown>) => unknown> = {
  list_clusters() {
    const config = getConfigService();
    const nodes = config.listNodes();
    return config.listClusters().map((cluster) => ({
      id: cluster.id,
      description: cluster.description ?? "",
      nodeCount: nodes.filter((node) => node.cluster === cluster.id).length,
    }));
  },

  list_nodes(args) {
    const cluster = readString(args, ["cluster"], "cluster");
    return getConfigService().describeNodes(cluster);
  },

  get_node(args) {
    const config = getConfigService();
    const node = nodeFromArgs(args);
    return config.describeNode(node);
  },

  validate_config(args) {
    const cluster = readString(args, ["cluster"], "cluster");
    return getConfigService().validate(cluster);
  },

  async verify_node(args) {
    const config = getConfigService();
    const selector = readString(args, ["selector", "node"], "selector");
    const cluster = readString(args, ["cluster"], "cluster");
    if (!selector && !cluster) throw new InvalidParamsError("Provide selector or cluster");
    const targets = selector
      ? [config.resolveNode(selector, cluster ? { cluster } : {})]
      : config.listNodes(cluster);
    const results = targets.map((node) => {
      const pub = config.describeNode(node);
      try {
        const result = verifyService.verify(node);
        return { selector: pub.selector, cluster: node.cluster, id: node.id, ok: result.ok, checks: result.checks };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          selector: pub.selector,
          cluster: node.cluster,
          id: node.id,
          ok: false,
          checks: [{ name: "error", ok: false, detail }],
        };
      }
    });
    return { ok: results.length > 0 && results.every((item) => item.ok), results };
  },

  node_status(args) {
    const config = getConfigService();
    const targets = targetsFromArgs(args);
    const results = targets.map((node) => {
      const pub = config.describeNode(node);
      try {
        const status = runtimeService.status(node);
        return { selector: pub.selector, cluster: node.cluster, id: node.id, ok: status.ok, status };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return {
          selector: pub.selector,
          cluster: node.cluster,
          id: node.id,
          ok: false,
          status: { active: `error: ${detail}`, probes: [], ok: false },
        };
      }
    });
    return { ok: results.length > 0 && results.every((item) => item.ok), results };
  },

  async service_control(args) {
    const node = nodeFromArgs(args);
    const action = requireString(args, ["action"], "action");
    if (action !== "start" && action !== "stop" && action !== "restart") {
      throw new InvalidParamsError("action must be one of: start, stop, restart");
    }
    const timeoutSeconds = readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds");
    const allowWrite = readBoolean(args, ["allow_write", "allowWrite"], "allow_write");
    const dryRun = readBoolean(args, ["dry_run", "dryRun"], "dry_run") ?? false;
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
    const result = await runtimeService.controlService(node, action, { timeoutSeconds, allowWrite });
    return { dryRun: false, ...result };
  },

  async deploy_node(args) {
    const selector = requireString(args, ["selector", "node"], "selector");
    const cluster = readString(args, ["cluster"], "cluster");
    const options = {
      artifact: readString(args, ["artifact"], "artifact"),
      context: readString(args, ["context"], "context"),
      withConfig: readBoolean(args, ["with_config", "withConfig"], "with_config"),
      build: readBoolean(args, ["build"], "build"),
      noBuild: readBoolean(args, ["no_build", "noBuild"], "no_build"),
      withTests: readBoolean(args, ["with_tests", "withTests"], "with_tests"),
      timeoutSeconds: readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds"),
      dryRun: readBoolean(args, ["dry_run", "dryRun"], "dry_run") ?? false,
      allowWrite: readBoolean(args, ["allow_write", "allowWrite"], "allow_write"),
    };
    return await deployService.deploy(selector, options, cluster ? { cluster } : {});
  },

  get_logs(args) {
    const node = nodeFromArgs(args);
    const journalRaw = args.journal;
    let journal: number | undefined;
    if (journalRaw !== undefined && journalRaw !== null) {
      if (typeof journalRaw === "boolean") {
        if (journalRaw) journal = 80;
      } else if (typeof journalRaw === "number" && Number.isInteger(journalRaw) && journalRaw >= 0) {
        journal = journalRaw;
      } else {
        throw new InvalidParamsError("journal must be a boolean or an integer >= 0");
      }
    }
    if (journal !== undefined) {
      const result = logsService.journal(node, journal);
      return { ...result, journal };
    }
    const logOptions: LogsOptions = {};
    const lines = readNumber(args, ["lines"], "lines");
    if (lines !== undefined) logOptions.lines = lines;
    const grep = readString(args, ["grep"], "grep");
    if (grep !== undefined) logOptions.grep = grep;
    const file = readString(args, ["file"], "file");
    if (file !== undefined) logOptions.file = file;
    return logsService.read(node, logOptions);
  },

  get_log_levels(args) {
    const node = nodeFromArgs(args);
    return logLevelsService.getConfig(node);
  },

  async set_log_levels(args) {
    const node = nodeFromArgs(args);
    const preset = readString(args, ["preset"], "preset");
    let set: string[] | undefined;
    const rawSet = args.set;
    if (rawSet !== undefined && rawSet !== null) {
      if (typeof rawSet === "string") {
        set = [rawSet];
      } else if (Array.isArray(rawSet) && rawSet.every((item) => typeof item === "string")) {
        set = rawSet as string[];
      } else {
        throw new InvalidParamsError("set must be a string or an array of strings (KEY=VALUE)");
      }
    }
    const noRestart = readBoolean(args, ["no_restart", "noRestart"], "no_restart");
    const dryRun = readBoolean(args, ["dry_run", "dryRun"], "dry_run");
    const allowWrite = readBoolean(args, ["allow_write", "allowWrite"], "allow_write");
    const timeoutSeconds = readNumber(args, ["timeout_seconds", "timeoutSeconds", "timeout"], "timeout_seconds");
    return await logLevelsService.apply(node, { preset, set, noRestart, dryRun, allowWrite, timeoutSeconds });
  },
};

export function listTools(): McpToolDefinition[] {
  return structuredClone(TOOLS);
}

export function hasTool(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(HANDLERS, name);
}

export async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const handler = HANDLERS[name];
  if (!handler) throw new InvalidParamsError(`Unknown tool: ${name}`);
  return await handler(args);
}
