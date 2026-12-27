#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { ChildProcess } from "node:child_process";
import { parseArgs, type CliOptions, type ParsedArgs } from "./cli/args.ts";
import * as render from "./cli/render.ts";
import {
  getConfigService,
  type PublicNode,
  type ResolvedNode,
} from "./modules/config/index.ts";
import { runtimeService } from "./modules/runtime/index.ts";
import { verifyService } from "./modules/verify/index.ts";
import { deployService } from "./modules/deploy/index.ts";
import { logsService, type LogsOptions } from "./modules/logs/index.ts";
import { logLevelsService } from "./modules/loglevels/index.ts";
import {
  smrsiotService,
  smrsiotPreflightService,
  smrcService,
  smrcDbService,
  smrcAdminService,
} from "./modules/smrs/index.ts";
import { reconfigureGatewayService } from "./modules/smrs/workflow.ts";

interface CheckView {
  name: string;
  ok: boolean;
  detail: string;
}

interface ProbeView {
  path: string;
  code: number;
  accepted: boolean;
  reason?: string;
}

interface StatusView {
  active: string;
  probes: ProbeView[];
  ok: boolean;
  ssh?: { ok: boolean; latencyMs: number; error?: string };
  service?: { ok: boolean; active: string; error?: string };
}

function writeOut(text: string): void {
  process.stdout.write(text);
}

function writeErr(text: string): void {
  process.stderr.write(text);
}

function writeText(text: string): void {
  if (!text) return;
  process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

function printJson(value: unknown): void {
  writeOut(`${JSON.stringify(value, null, 2)}\n`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeCommand(command: string): string {
  return command === "loglevels" ? "log-levels" : command;
}

function requireSelector(parsed: ParsedArgs): string {
  if (!parsed.selector) {
    throw new Error(`Thiếu <selector> cho lệnh ${parsed.command ?? "?"}. Ví dụ: npm run genesistech -- ${parsed.command ?? "<command>"} <cluster>/<node>`);
  }
  return parsed.selector;
}

function resolveTargets(selector: string | undefined, cluster: string | undefined): ResolvedNode[] {
  const config = getConfigService();
  if (selector) return [config.resolveNode(selector, cluster ? { cluster } : {})];
  if (cluster) return config.listNodes(cluster);
  throw new Error("Thiếu <selector> hoặc --cluster <cluster>");
}

function cmdList(options: CliOptions): number {
  const config = getConfigService();
  const allClusters = config.listClusters().filter((cluster) => !options.cluster || cluster.id === options.cluster);
  const nodes = config.describeNodes(options.cluster);
  const clusters = allClusters.map((cluster) => ({
    id: cluster.id,
    description: cluster.description ?? "",
    nodeCount: nodes.filter((node) => node.cluster === cluster.id).length,
  }));
  if (options.json) {
    printJson({ clusters, nodes });
    return 0;
  }
  writeOut(render.renderList(clusters, nodes));
  return 0;
}

function cmdClusters(options: CliOptions): number {
  const config = getConfigService();
  const nodes = config.describeNodes();
  const clusters = config.listClusters().map((cluster) => ({
    id: cluster.id,
    description: cluster.description ?? "",
    nodeCount: nodes.filter((node) => node.cluster === cluster.id).length,
  }));
  if (options.json) {
    printJson(clusters);
    return 0;
  }
  writeOut(render.renderClusters(clusters));
  return 0;
}

function cmdShow(parsed: ParsedArgs): number {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const node = config.resolveNode(selector, parsed.options.cluster ? { cluster: parsed.options.cluster } : {});
  const pub = config.describeNode(node);
  if (parsed.options.json) printJson(pub);
  else writeOut(render.renderShow(pub));
  return 0;
}

function cmdNodeInfo(parsed: ParsedArgs): number {
  const config = getConfigService();
  const cluster = parsed.options.cluster;
  if (parsed.selector) {
    const node = config.resolveNode(parsed.selector, cluster ? { cluster } : {});
    printJson(config.describeNode(node));
  } else {
    printJson({ nodes: config.describeNodes(cluster) });
  }
  return 0;
}

function cmdValidate(options: CliOptions): number {
  const result = getConfigService().validate(options.cluster);
  if (options.json) printJson(result);
  else writeOut(render.renderValidate(result));
  return result.ok ? 0 : 1;
}

function cmdVerify(parsed: ParsedArgs): number {
  const config = getConfigService();
  const targets = resolveTargets(parsed.selector, parsed.options.cluster);
  const results = targets.map((node) => {
    const pub = config.describeNode(node);
    let outcome: { ok: boolean; checks: CheckView[] };
    try {
      outcome = verifyService.verify(node);
    } catch (error) {
      outcome = { ok: false, checks: [{ name: "error", ok: false, detail: errorMessage(error) }] };
    }
    return { node: pub, ok: outcome.ok, checks: outcome.checks };
  });
  const ok = results.length > 0 && results.every((item) => item.ok);
  if (parsed.options.json) {
    printJson({
      ok,
      results: results.map((item) => ({
        selector: item.node.selector,
        cluster: item.node.cluster,
        id: item.node.id,
        ok: item.ok,
        checks: item.checks,
      })),
    });
  } else {
    for (const item of results) writeOut(render.renderVerify(item.node, { ok: item.ok, checks: item.checks }));
    if (results.length === 0) writeOut(render.warn("không có node nào khớp"));
    else if (results.length > 1) writeOut(render.renderAggregate("verify", results.filter((item) => item.ok).length, results.length));
  }
  return ok ? 0 : 1;
}

function cmdStatus(parsed: ParsedArgs): number {
  const config = getConfigService();
  const targets = resolveTargets(parsed.selector, parsed.options.cluster);
  const results = targets.map((node) => {
    const pub = config.describeNode(node);
    let status: StatusView;
    try {
      status = runtimeService.status(node);
    } catch (error) {
      status = { active: `error: ${errorMessage(error)}`, probes: [], ok: false };
    }
    return { node: pub, status };
  });
  const ok = results.length > 0 && results.every((item) => item.status.ok);
  if (parsed.options.json) {
    printJson({
      ok,
      results: results.map((item) => ({
        selector: item.node.selector,
        cluster: item.node.cluster,
        id: item.node.id,
        status: item.status,
      })),
    });
  } else {
    for (const item of results) writeOut(render.renderStatus(item.node, item.status));
    if (results.length === 0) writeOut(render.warn("không có node nào khớp"));
    else if (results.length > 1) {
      writeOut(render.renderAggregate("status", results.filter((item) => item.status.ok).length, results.length));
    }
  }
  return ok ? 0 : 1;
}

async function cmdService(parsed: ParsedArgs, action: "start" | "stop" | "restart"): Promise<number> {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const pub = config.describeNode(node);
  if (options.dryRun) {
    writeOut(render.renderServicePlan(pub, action, options.timeout, options.allowWrite));
    return 0;
  }
  const result = await runtimeService.controlService(node, action, {
    timeoutSeconds: options.timeout,
    allowWrite: options.allowWrite,
    onProgress: (ev) => {
      const elapsed = ev.elapsedSeconds !== undefined ? ` (${ev.elapsedSeconds.toFixed(1)}s)` : "";
      writeErr(`  [progress:${ev.phase}] ${ev.message}${elapsed}\n`);
    },
  });
  writeOut(
    render.renderServiceResult(pub, {
      action: result.action ?? action,
      nodeId: result.nodeId ?? node.id,
      active: result.active,
      probes: result.probes,
    }),
  );
  return 0;
}

async function cmdDeploy(parsed: ParsedArgs): Promise<number> {
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const result = await deployService.deploy(
    selector,
    {
      artifact: options.artifact,
      context: options.context,
      withConfig: options.withConfig,
      build: options.build,
      noBuild: options.noBuild,
      withTests: options.withTests,
      timeoutSeconds: options.timeout,
      dryRun: options.dryRun,
      allowWrite: options.allowWrite,
      onProgress: (ev) => {
        writeErr(`  [progress:${ev.phase}] ${ev.message}\n`);
      },
    },
    options.cluster ? { cluster: options.cluster } : {},
  );
  writeOut(render.renderDeployResult(result));
  return 0;
}

function streamFollow(child: ChildProcess): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const stop = (): void => {
      try {
        child.kill("SIGTERM");
      } catch {
        // child already exited
      }
    };
    const finish = (code: number): void => {
      if (settled) return;
      settled = true;
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve(code);
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      process.stdout.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      process.stderr.write(chunk);
    });
    child.on("error", (error: Error) => {
      writeErr(`\n  fail  ${error.message}\n`);
      finish(1);
    });
    child.on("close", (code: number | null) => finish(code ?? 0));
  });
}

async function cmdLogs(parsed: ParsedArgs): Promise<number> {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const logOptions: LogsOptions = {};
  if (options.lines !== undefined) logOptions.lines = options.lines;
  if (options.grep !== undefined) logOptions.grep = options.grep;
  if (options.file !== undefined) logOptions.file = options.file;
  if (options.since !== undefined) logOptions.since = options.since;
  if (options.contextLines !== undefined) logOptions.context = options.contextLines;
  if (options.ignoreCase !== undefined) logOptions.ignoreCase = options.ignoreCase;
  if (options.traceId !== undefined) logOptions.traceId = options.traceId;
  if (options.ip !== undefined) logOptions.ip = options.ip;
  if (options.preset !== undefined) logOptions.preset = options.preset as NonNullable<LogsOptions["preset"]>;

  if (options.fetch !== undefined) {
    const targetDir = path.resolve(process.cwd(), options.fetch);
    const result = logsService.fetch(node, targetDir, logOptions);
    writeOut(render.renderFetchResult(node.id, result));
    return 0;
  }
  if (options.follow) {
    const followOptions: LogsOptions = { ...logOptions, follow: true };
    if (options.journal !== undefined) followOptions.journal = options.journal;
    const { child, files } = logsService.follow(node, followOptions);
    const header =
      render.step(`Stream log ${node.id} (Ctrl+C để dừng; service vẫn chạy)`) +
      (files.length > 0 ? render.info(`files: ${files.join(", ")}`) : "");
    writeOut(header);
    return await streamFollow(child);
  }
  if (options.preset !== undefined) {
    const result = logsService.readPreset(node, {
      ...logOptions,
      ...(options.journal !== undefined ? { journal: options.journal } : {}),
    });
    writeText(result.text);
    return 0;
  }
  if (options.journal !== undefined) {
    const result = logsService.journal(node, options.journal, logOptions);
    writeText(result.text);
    return 0;
  }
  const result = logsService.read(node, logOptions);
  writeText(result.text);
  return 0;
}

async function cmdLogLevels(parsed: ParsedArgs): Promise<number> {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const wantsWrite = Boolean(options.preset || (options.set && options.set.length > 0));
  if (options.show || !wantsWrite) {
    const current = logLevelsService.getConfig(node);
    writeOut(render.renderLogLevels(current));
    return 0;
  }
  const result = await logLevelsService.apply(node, {
    preset: options.preset,
    set: options.set,
    noRestart: options.noRestart,
    dryRun: options.dryRun,
    allowWrite: options.allowWrite,
    timeoutSeconds: options.timeout,
  });
  writeOut(render.renderApplyLogLevels(result));
  return 0;
}

function parseSetMap(entries: string[] | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of entries ?? []) {
    const eq = raw.indexOf("=");
    if (eq <= 0) throw new Error(`--set cần định dạng KEY=VALUE, nhận: ${raw}`);
    out[raw.slice(0, eq)] = raw.slice(eq + 1);
  }
  return out;
}

function parseJsonData(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`--data không phải JSON hợp lệ: ${errorMessage(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("--data phải là JSON object");
  }
  return parsed as Record<string, unknown>;
}

function cmdSmrsiot(parsed: ParsedArgs): number {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const action = options.action;
  if (!action) throw new Error("Thiếu --action cho lệnh smrsiot (telemetry|devices|config|diag_w1|diag_i2c|preflight)");
  let result: unknown;
  switch (action) {
    case "telemetry":
      result = smrsiotService.getTelemetry(node, options.context ? { context: options.context } : {});
      break;
    case "devices":
      result = smrsiotService.getDevices(node, options.naturalId ? { naturalId: options.naturalId } : {});
      break;
    case "config":
      result = smrsiotService.getConfig(node, options.files ? { files: options.files } : {});
      break;
    case "diag_w1":
      result = smrsiotService.diagW1(node);
      break;
    case "diag_i2c":
      result = smrsiotService.diagI2c(node, options.bus !== undefined ? { bus: options.bus } : {});
      break;
    case "preflight": {
      let knownRoomCodes: string[] | undefined;
      if (options.smrcNode) {
        const smrcNode = config.resolveNode(options.smrcNode, options.cluster ? { cluster: options.cluster } : {});
        const rq = smrcDbService.query(smrcNode, { sql: "SELECT code FROM rooms", limit: 500 });
        knownRoomCodes = rq.rows.map((r) => r.code ?? r.room_code ?? "").filter(Boolean);
      }
      result = smrsiotPreflightService.validate(node, {
        ...(options.source ? { source: options.source as "local" | "remote" } : {}),
        ...(knownRoomCodes ? { knownRoomCodes } : {}),
      });
      break;
    }
    default:
      throw new Error(`--action không hợp lệ cho smrsiot: ${action}`);
  }
  printJson(result);
  return 0;
}

function cmdSmrc(parsed: ParsedArgs): number {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const action = options.action;
  if (!action) throw new Error("Thiếu --action cho lệnh smrc (telemetry_status|context_config|rate_limit_probe)");
  let result: unknown;
  switch (action) {
    case "telemetry_status":
      result = smrcService.getTelemetryStatus(node, {
        ...(options.lines !== undefined ? { lines: options.lines } : {}),
        ...(options.maxChars !== undefined ? { maxChars: options.maxChars } : {}),
        ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
      });
      break;
    case "context_config":
      result = smrcService.getContextConfig(node, {
        ...(options.context ? { context: options.context } : {}),
        ...(options.key ? { key: options.key } : {}),
      });
      break;
    case "rate_limit_probe":
      result = smrcService.rateLimitProbe(node, {
        ...(options.path ? { path: options.path } : {}),
        ...(options.count !== undefined ? { count: options.count } : {}),
      });
      break;
    default:
      throw new Error(`--action không hợp lệ cho smrc: ${action}`);
  }
  printJson(result);
  return 0;
}

function cmdSmrcDb(parsed: ParsedArgs): number {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const action = options.action;
  if (!action) throw new Error("Thiếu --action cho lệnh smrc-db (query|telemetry_metrics)");
  let result: unknown;
  switch (action) {
    case "query":
      if (!options.sql) throw new Error("Thiếu --sql cho smrc-db --action query");
      result = smrcDbService.query(node, {
        sql: options.sql,
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
        ...(options.contextXmlPath ? { contextXmlPath: options.contextXmlPath } : {}),
      });
      break;
    case "telemetry_metrics":
      result = smrcDbService.getTelemetryMetrics(node, {
        ...(options.gatewayId ? { gatewayId: options.gatewayId } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      });
      break;
    default:
      throw new Error(`--action không hợp lệ cho smrc-db: ${action}`);
  }
  printJson(result);
  return 0;
}

function cmdSmrcAdmin(parsed: ParsedArgs): number {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const action = options.action;
  if (!action) {
    throw new Error(
      "Thiếu --action cho lệnh smrc-admin (list_rooms|upsert_room|list_hardware_configs|delete_hardware_configs|trigger_setup|trigger_telemetry)",
    );
  }
  const payload = parseJsonData(options.data);
  let result: unknown;
  switch (action) {
    case "list_rooms":
      result = smrcAdminService.listRooms(node, options.token ? { token: options.token } : {});
      break;
    case "upsert_room":
      if (!options.roomCode) throw new Error("Thiếu --room-code cho upsert_room");
      result = smrcAdminService.upsertRoom(node, {
        roomCode: options.roomCode,
        payload: payload ?? {},
        ...(options.method ? { method: options.method as "POST" | "PUT" } : {}),
        ...(options.token ? { token: options.token } : {}),
        dryRun: options.dryRun,
        allowWrite: options.allowWrite,
      });
      break;
    case "list_hardware_configs":
      result = smrcAdminService.listHardwareConfigs(node, {
        ...(options.gatewayId ? { gatewayId: options.gatewayId } : {}),
        ...(options.token ? { token: options.token } : {}),
      });
      break;
    case "delete_hardware_configs":
      result = smrcAdminService.deleteHardwareConfigs(node, {
        ...(options.gatewayId ? { gatewayId: options.gatewayId } : {}),
        ...(options.configId ? { configId: options.configId } : {}),
        ...(options.token ? { token: options.token } : {}),
        dryRun: options.dryRun,
        allowWrite: options.allowWrite,
      });
      break;
    case "trigger_setup":
      if (!options.gatewayId) throw new Error("Thiếu --gateway-id cho trigger_setup");
      result = smrcAdminService.triggerSetup(node, {
        gatewayId: options.gatewayId,
        ...(payload ? { payload } : {}),
        ...(options.endpoint ? { endpoint: options.endpoint } : {}),
        ...(options.token ? { token: options.token } : {}),
        dryRun: options.dryRun,
        allowWrite: options.allowWrite,
      });
      break;
    case "trigger_telemetry":
      if (!options.gatewayId) throw new Error("Thiếu --gateway-id cho trigger_telemetry");
      result = smrcAdminService.triggerTelemetry(node, {
        gatewayId: options.gatewayId,
        ...(options.token ? { token: options.token } : {}),
        dryRun: options.dryRun,
        allowWrite: options.allowWrite,
      });
      break;
    default:
      throw new Error(`--action không hợp lệ cho smrc-admin: ${action}`);
  }
  printJson(result);
  return 0;
}

async function cmdAppConfig(parsed: ParsedArgs): Promise<number> {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  const node = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const action = options.action;
  if (!action) throw new Error("Thiếu --action cho lệnh app-config (pull_smrsiot|push_smrsiot|set_smrc_context)");
  let result: unknown;
  switch (action) {
    case "pull_smrsiot":
      result = smrsiotService.pullConfig(node, { files: options.files, dryRun: options.dryRun });
      break;
    case "push_smrsiot":
      result = await smrsiotService.pushConfig(node, {
        files: options.files,
        noRestart: options.noRestart,
        dryRun: options.dryRun,
        allowWrite: options.allowWrite,
        timeoutSeconds: options.timeout,
      });
      break;
    case "set_smrc_context":
      result = await smrcService.setContextConfig(node, {
        context: options.context,
        set: parseSetMap(options.set),
        noRestart: options.noRestart,
        dryRun: options.dryRun,
        allowWrite: options.allowWrite,
        timeoutSeconds: options.timeout,
      });
      break;
    default:
      throw new Error(`--action không hợp lệ cho app-config: ${action}`);
  }
  printJson(result);
  return 0;
}

async function cmdReconfigureGateway(parsed: ParsedArgs): Promise<number> {
  const config = getConfigService();
  const selector = requireSelector(parsed);
  const options = parsed.options;
  if (!options.smrcNode) {
    throw new Error("Thiếu --smrc-node <selector> cho lệnh reconfigure-gateway");
  }
  const gatewayNode = config.resolveNode(selector, options.cluster ? { cluster: options.cluster } : {});
  const smrcNode = config.resolveNode(options.smrcNode, options.cluster ? { cluster: options.cluster } : {});
  const result = await reconfigureGatewayService.run(gatewayNode, smrcNode, {
    gatewayId: options.gatewayId,
    files: options.files,
    skipPreflight: options.skipPreflight,
    skipDeleteConfigs: options.skipDeleteConfigs,
    timeoutSeconds: options.timeout,
    dryRun: options.dryRun,
    allowWrite: options.allowWrite,
    onProgress: (ev) => {
      const elapsed = ev.elapsedSeconds !== undefined ? ` (${ev.elapsedSeconds.toFixed(1)}s)` : "";
      writeErr(`  [progress:${ev.phase}] ${ev.message}${elapsed}\n`);
    },
  });
  printJson(result);
  return result.ok ? 0 : 1;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsed: ParsedArgs;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    writeErr(`\n  fail  ${errorMessage(error)}\n`);
    return 1;
  }
  if (parsed.help) {
    writeOut(render.usage());
    return 0;
  }
  if (!parsed.command) {
    writeOut(render.usage());
    return 1;
  }
  try {
    const command = normalizeCommand(parsed.command);
    switch (command) {
      case "list":
        return cmdList(parsed.options);
      case "clusters":
        return cmdClusters(parsed.options);
      case "show":
        return cmdShow(parsed);
      case "node-info":
        return cmdNodeInfo(parsed);
      case "validate":
        return cmdValidate(parsed.options);
      case "verify":
        return cmdVerify(parsed);
      case "status":
        return cmdStatus(parsed);
      case "start":
        return await cmdService(parsed, "start");
      case "stop":
        return await cmdService(parsed, "stop");
      case "restart":
        return await cmdService(parsed, "restart");
      case "deploy":
        return await cmdDeploy(parsed);
      case "logs":
        return await cmdLogs(parsed);
      case "log-levels":
        return await cmdLogLevels(parsed);
      case "smrsiot":
        return cmdSmrsiot(parsed);
      case "smrc":
        return cmdSmrc(parsed);
      case "smrc-db":
        return cmdSmrcDb(parsed);
      case "smrc-admin":
        return cmdSmrcAdmin(parsed);
      case "app-config":
        return await cmdAppConfig(parsed);
      case "reconfigure-gateway":
        return await cmdReconfigureGateway(parsed);
      default:
        throw new Error(`Command không hỗ trợ: ${parsed.command}. Xem --help.`);
    }
  } catch (error) {
    writeErr(`\n  fail  ${errorMessage(error)}\n`);
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  }
}

if (isEntryPoint()) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      writeErr(`\n  fail  ${errorMessage(error)}\n`);
      process.exitCode = 1;
    });
}
