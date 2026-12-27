import type { ConfigValidationResult, PublicNode } from "../modules/config/index.ts";

export interface ClusterSummary {
  id: string;
  description?: string;
  nodeCount: number;
}

export interface ProbeView {
  path: string;
  code: number;
  accepted: boolean;
  reason?: string;
}

export interface StatusView {
  active: string;
  probes: ProbeView[];
  ok: boolean;
  ssh?: { ok: boolean; latencyMs: number; error?: string };
  service?: { ok: boolean; active: string; error?: string };
}

export interface CheckView {
  name: string;
  ok: boolean;
  detail: string;
}

export interface VerifyView {
  ok: boolean;
  checks: CheckView[];
}

export interface ServiceResultView {
  action: string;
  nodeId: string;
  active?: string;
  probes?: ProbeView[];
}

export interface DeployResultView {
  dryRun: boolean;
  nodeId: string;
  cluster: string;
  warPath: string;
  context: string;
  remoteWar: string;
  configs: Array<{ source: string; target: string; mode: string; owner: string; group: string }>;
  backupDir: string;
  backupPath?: string;
  warBytes?: number;
  probes?: ProbeView[];
  lines: string[];
}

export interface LogLevelsConfigView {
  nodeId: string;
  contractEngine: string;
  actualEngine: string;
  runtimeConfigurable: boolean;
  reason?: string;
  keys: string[];
  current: Record<string, string>;
  source: string;
  warnings: string[];
}

export interface ApplyLogLevelsView {
  dryRun: boolean;
  nodeId: string;
  before: Record<string, string>;
  after: Record<string, string>;
  dropInPath?: string;
  backupPath?: string;
  restarted: boolean;
  probes?: ProbeView[];
  lines: string[];
}

export interface FetchView {
  archivePath: string;
  extractDir: string;
  bytes: number;
  files: string[];
}

function pad(value: string, width: number): string {
  return value.padEnd(width);
}

export function step(title: string): string {
  return `\n==> ${title}\n`;
}

export function ok(message: string): string {
  return `  ok    ${message}\n`;
}

export function info(message: string): string {
  return `        ${message}\n`;
}

export function warn(message: string): string {
  return `  warn  ${message}\n`;
}

export function usage(): string {
  return `GenesisTech deploy control plane — config-driven CLI (Node 24 + TypeScript)

Usage:
  npm run genesistech -- <command> [selector] [options]
  node src/cli.ts <command> [selector] [options]

Selectors:
  <node>                node id (must be unique across clusters)
  <cluster>/<node>      qualified node id
  --cluster <cluster>   disambiguate selector or scope list/verify/status to a cluster

Commands:
  list [--cluster <cluster>] [--json]                 list clusters and nodes
  clusters [--json]                                   list clusters with node counts
  show <selector> [--cluster <cluster>] [--json]      show resolved public node config
  node-info [selector] [--cluster <cluster>]          always JSON (public config, secrets redacted)
  validate [--cluster <cluster>] [--json]             validate config files
  verify <selector> | --cluster <cluster> [--json]    check connection, service, dirs, log engine, probes
  status <selector> | --cluster <cluster> [--json]    service active + probes
  start|stop|restart <selector> [--cluster <cluster>] [--timeout <sec>] [--allow-write] [--dry-run]
  deploy <selector> [--cluster <cluster>] [--artifact <path>] [--context <name>] [--with-config]
         [--no-build] [--with-tests] [--timeout <sec>] [--dry-run] [--allow-write]
  logs <selector> [--cluster <cluster>] [--lines <N>] [--grep <regex>] [--since <time>]
       [--context-lines <N>] [--ignore-case] [--trace-id <id>] [--ip <addr>] [--preset <name>]
       [--follow] [--fetch <dir>] [--journal [N]] [--file <a,b>]
  log-levels <selector> [--cluster <cluster>] [--show] [--preset dev|staging|prod]
             [--set KEY=VALUE]... [--no-restart] [--dry-run] [--allow-write]
  loglevels                                            alias of log-levels
  smrsiot <selector> --action <telemetry|devices|config|diag_w1|diag_i2c|preflight> [--json]
  smrc <selector> --action <telemetry_status|context_config|rate_limit_probe> [--json]
  smrc-db <selector> --action <query|telemetry_metrics> [--sql <SQL>] [--limit <N>] [--gateway-id <id>]
  smrc-admin <selector> --action <list_rooms|upsert_room|list_hardware_configs|delete_hardware_configs|trigger_setup|trigger_telemetry>
             [--room-code <code>] [--gateway-id <id>] [--config-id <id>] [--data <json>] [--dry-run] [--allow-write]
  app-config <selector> --action <pull_smrsiot|push_smrsiot|set_smrc_context> [--files <a,b>] [--set K=V]... [--dry-run] [--allow-write]
  reconfigure-gateway <gateway> --smrc-node <smrc> [--gateway-id <id>] [--files <a,b>] [--timeout <sec>] [--dry-run] [--allow-write]

Global:
  -h, --help            show this help

Exit codes: 0 success, 1 failure. Errors print "fail  <message>" to stderr.
`;
}

export function renderClusters(clusters: ClusterSummary[]): string {
  let out = step(`Clusters (${clusters.length})`);
  if (clusters.length === 0) return out + info("(none)");
  for (const cluster of clusters) {
    out += info(
      `${pad(cluster.id, 18)} nodes=${String(cluster.nodeCount).padEnd(4)}${cluster.description ? `  ${cluster.description}` : ""}`,
    );
  }
  return out;
}

function renderNodeLine(node: PublicNode): string {
  const connection =
    node.connection.type === "ssh"
      ? `ssh://${node.connection.user ?? "?"}@${node.connection.host ?? "?"}:${node.connection.port ?? 22}`
      : "local";
  const app = node.apps[0];
  const appLabel = app ? `${app.name}@/${app.context === "ROOT" ? "" : app.context}` : "-";
  return info(
    `${pad(node.selector, 22)} role=${pad(node.role, 12)} access=${pad(node.access, 2)} ` +
      `${pad(connection, 30)} app=${pad(appLabel, 18)} war=${node.deploy.war} engine=${node.logging.engine}`,
  );
}

export function renderList(clusters: ClusterSummary[], nodes: PublicNode[]): string {
  let out = renderClusters(clusters);
  out += step(`Nodes (${nodes.length})`);
  if (nodes.length === 0) return out + info("(none)");
  for (const node of nodes) out += renderNodeLine(node);
  return out;
}

export function renderShow(node: PublicNode): string {
  const conn =
    node.connection.type === "ssh"
      ? `ssh ${node.connection.user ?? "?"}@${node.connection.host ?? "?"}:${node.connection.port ?? 22} auth=${node.connection.authMethod ?? "?"}`
      : "local";
  let out = step(`Node ${node.selector}`);
  out += info(`file        : ${node.configPath}`);
  out += info(`cluster     : ${node.cluster}`);
  out += info(`role        : ${node.role}${node.description ? ` — ${node.description}` : ""}`);
  out += info(`access      : ${node.access}`);
  out += info(`connection  : ${conn}`);
  out += info(`credentials : authResolved=${node.secrets.authResolved} sudoResolved=${node.secrets.sudoResolved}`);
  if (node.secrets.authEnv) out += info(`auth env    : ${node.secrets.authEnv}`);
  if (node.secrets.sudoEnv) out += info(`sudo env    : ${node.secrets.sudoEnv}`);
  if (node.secrets.privateKeyPath) out += info(`private key : ${node.secrets.privateKeyPath}`);
  out += info(
    `tomcat      : service=${node.tomcat.service} base=${node.tomcat.catalinaBase} webapps=${node.tomcat.webapps}`,
  );
  out += info(`dirs        : config=${node.tomcat.configDir} logs=${node.tomcat.logsDir} httpPort=${node.tomcat.httpPort}`);
  out += info(`deploy      : app=${node.deploy.primaryApp ?? "-"} context=${node.deploy.context} war=${node.deploy.war}`);
  out += info(`build       : ${node.deploy.build.type}${node.deploy.build.projectDir ? ` (${node.deploy.build.projectDir})` : ""}`);
  out += info(`backup      : ${node.deploy.backupDir}`);
  out += info(
    `configs     : ${node.deploy.config.length > 0 ? node.deploy.config.map((c) => `${c.sourcePath} -> ${c.target} (${c.mode})`).join("; ") : "(none)"}`,
  );
  out += info(`logging     : engine=${node.logging.engine} runtimeConfigurable=${node.logging.runtimeConfigurable}`);
  if (node.logging.reason) out += info(`log reason  : ${node.logging.reason}`);
  out += info(
    `probes      : ${node.probes.length > 0 ? node.probes.map((p) => `${p.path} accept=${p.accept.join("/")}`).join("; ") : "(default / accept 200)"}`,
  );
  return out;
}

export function renderValidate(result: ConfigValidationResult): string {
  let out = step(`Validate config (clusters=${result.clusters}, nodes=${result.nodes})`);
  if (result.ok) {
    out += ok("config hợp lệ");
    return out;
  }
  for (const issue of result.errors) out += warn(`${issue.file}: ${issue.message}`);
  return out;
}

export function renderStatus(node: PublicNode, status: StatusView): string {
  let out = step(`Status ${node.selector}`);
  if (status.ssh) {
    if (status.ssh.ok) out += ok(`ssh reachable (${status.ssh.latencyMs}ms)`);
    else out += warn(`ssh failed: ${status.ssh.error ?? "unreachable"}`);
  }
  if (status.active === "active") out += ok(`service ${node.tomcat.service} active`);
  else out += warn(`service ${node.tomcat.service} ${status.active || "unknown"}${status.service?.error ? ` (${status.service.error})` : ""}`);
  if (status.probes.length === 0) {
    out += info("probes: (none)");
  } else {
    for (const probe of status.probes) {
      if (probe.accepted) out += ok(`probe ${probe.path} ${probe.code}`);
      else out += warn(`probe ${probe.path} ${probe.code}${probe.reason ? ` — ${probe.reason}` : " (không được accept)"}`);
    }
  }
  return out;
}

export function renderVerify(node: PublicNode, result: VerifyView): string {
  let out = step(`Verify ${node.selector} (${node.connection.type})`);
  for (const check of result.checks) {
    const line = `${pad(check.name, 14)} ${check.detail}`;
    out += check.ok ? ok(line) : warn(line);
  }
  return out;
}

export function renderAggregate(label: string, okCount: number, total: number): string {
  if (total > 0 && okCount === total) return ok(`${label}: ${okCount}/${total} node ok`);
  return warn(`${label}: ${total - okCount}/${total} node lỗi`);
}

export function renderServicePlan(
  node: PublicNode,
  action: string,
  timeoutSeconds: number | undefined,
  allowWrite: boolean | undefined,
): string {
  let out = step(`${action} ${node.selector} (dry-run)`);
  out += info(`service : ${node.tomcat.service}`);
  out += info(`access  : ${node.access}${node.access === "ro" && !allowWrite ? " (readonly; thao tác thật cần --allow-write)" : ""}`);
  out += info(`timeout : ${timeoutSeconds ?? 180}s`);
  out += info("dry-run: không gọi transport, không đổi service");
  return out;
}

export function renderServiceResult(node: PublicNode, result: ServiceResultView): string {
  let out = step(`${result.action} ${node.tomcat.service} (${node.selector})`);
  if (result.active) out += ok(`active=${result.active}`);
  for (const probe of result.probes ?? []) {
    if (probe.accepted) out += ok(`probe ${probe.path} ${probe.code}`);
    else out += warn(`probe ${probe.path} ${probe.code} (không được accept)`);
  }
  return out;
}

export function renderDeployResult(result: DeployResultView): string {
  let out = step(`${result.dryRun ? "Deploy dry-run" : "Deploy"} ${result.nodeId} (${result.cluster})`);
  out += info(`artifact  : ${result.warPath}${result.warBytes !== undefined ? ` (${(result.warBytes / 1024 / 1024).toFixed(1)} MB)` : ""}`);
  out += info(`remote war: ${result.remoteWar}`);
  out += info(`context   : /${result.context === "ROOT" ? "" : result.context}`);
  out += info(
    `configs   : ${result.configs.length > 0 ? result.configs.map((c) => `${c.source} -> ${c.target} (${c.mode})`).join("; ") : "(none)"}`,
  );
  out += info(`backup    : ${result.backupDir}${result.backupPath ? ` -> ${result.backupPath}` : ""}`);
  for (const line of result.lines) out += info(line);
  for (const probe of result.probes ?? []) {
    if (probe.accepted) out += ok(`probe ${probe.path} ${probe.code}`);
    else out += warn(`probe ${probe.path} ${probe.code} (không được accept)`);
  }
  out += result.dryRun ? info("dry-run: không upload, không restart") : ok("deploy xong");
  return out;
}

export function renderLogLevels(config: LogLevelsConfigView): string {
  let out = step(`Log config ${config.nodeId}`);
  out += info(`contract engine : ${config.contractEngine}`);
  out += info(`actual engine   : ${config.actualEngine}`);
  out += info(`runtime edit    : ${config.runtimeConfigurable ? "yes" : "no"}`);
  if (config.reason) out += info(`reason          : ${config.reason}`);
  for (const key of config.keys) {
    out += info(`${pad(key, 22)}= ${config.current[key] ?? "<chưa đặt, dùng default trong xml>"}`);
  }
  out += info(`source          : ${config.source}`);
  for (const warning of config.warnings) out += warn(warning);
  return out;
}

export function renderApplyLogLevels(result: ApplyLogLevelsView): string {
  let out = step(`${result.dryRun ? "Log levels dry-run" : "Áp log levels"} ${result.nodeId}`);
  for (const line of result.lines) out += info(line);
  if (result.dropInPath) out += info(`drop-in : ${result.dropInPath}`);
  if (result.backupPath) out += info(`backup  : ${result.backupPath}`);
  for (const probe of result.probes ?? []) {
    if (probe.accepted) out += ok(`probe ${probe.path} ${probe.code}`);
    else out += warn(`probe ${probe.path} ${probe.code} (không được accept)`);
  }
  if (!result.dryRun) out += ok(result.restarted ? "đã restart service" : "đã ghi drop-in (không restart)");
  return out;
}

export function renderFetchResult(nodeId: string, result: FetchView): string {
  let out = step(`Tải log ${nodeId}`);
  out += ok(`${result.archivePath} (${(result.bytes / 1024).toFixed(1)} KB) -> ${result.extractDir}`);
  for (const file of result.files) out += info(file);
  return out;
}
