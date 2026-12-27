import { getConfigService, type PublicNode } from "../config/index.ts";
import { redactTextSecrets, REDACTED } from "../smrs/index.ts";
import type { DeployResult } from "../deploy/index.ts";
import type { ApplyLogLevelsResult } from "../loglevels/index.ts";
import type { ProbeResult, ServiceCheckStatus, SshCheckStatus } from "../runtime/service.ts";
import type { VerifyCheck } from "../verify/index.ts";

export interface NodeSummary {
  selector: string;
  cluster: string;
  id: string;
  role: string;
  access: "ro" | "rw";
  connection: string;
  apps: string[];
  logConfigurable: boolean;
  secretsReady: boolean;
}

export function toNodeSummary(node: PublicNode): NodeSummary {
  return {
    selector: node.selector,
    cluster: node.cluster,
    id: node.id,
    role: node.role,
    access: node.access,
    connection: node.connection.type === "ssh" ? `ssh:${node.connection.host}` : "local",
    apps: node.apps.map((app) => app.name),
    logConfigurable: node.logging.runtimeConfigurable,
    secretsReady: node.secrets.authResolved && node.secrets.sudoResolved,
  };
}

export interface HealthNodeResult {
  selector: string;
  cluster: string;
  id: string;
  ok: boolean;
  active?: string;
  ssh?: SshCheckStatus;
  service?: ServiceCheckStatus;
  probes?: ProbeResult[];
  checks?: VerifyCheck[];
  error?: string;
}

export interface HealthSummary {
  ok: boolean;
  mode: "status" | "verify";
  checked: number;
  healthy: number;
  failing: Array<Record<string, unknown>>;
}

export function toHealthSummary(mode: "status" | "verify", results: HealthNodeResult[]): HealthSummary {
  const healthy = results.filter((result) => result.ok).length;
  const failing = results
    .filter((result) => !result.ok)
    .map((result) => {
      const failingProbes = (result.probes ?? []).filter((probe) => !probe.accepted);
      const failingChecks = (result.checks ?? []).filter((check) => !check.ok);
      return {
        selector: result.selector,
        cluster: result.cluster,
        id: result.id,
        ok: false,
        ...(result.active !== undefined ? { active: result.active } : {}),
        ...(result.ssh !== undefined ? { ssh: result.ssh } : {}),
        ...(result.service !== undefined ? { service: result.service } : {}),
        ...(failingProbes.length > 0 ? { probes: failingProbes } : {}),
        ...(failingChecks.length > 0 ? { checks: failingChecks } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    });
  return {
    ok: results.length > 0 && results.every((result) => result.ok),
    mode,
    checked: results.length,
    healthy,
    failing,
  };
}

export interface DeployDto {
  dryRun: boolean;
  nodeId: string;
  cluster: string;
  app?: string;
  context: string;
  remoteWar: string;
  warPath: string;
  warBytes?: number;
  backupPath?: string;
  backupDir?: string;
  configs: Array<{ source: string; target: string; mode: string }>;
  probes?: ProbeResult[];
  elapsedSeconds?: number;
}

export function toDeployDto(result: DeployResult): DeployDto {
  return {
    dryRun: result.dryRun,
    nodeId: result.nodeId,
    cluster: result.cluster,
    ...(result.app ? { app: result.app } : {}),
    context: result.context,
    remoteWar: result.remoteWar,
    warPath: result.warPath,
    ...(result.warBytes !== undefined ? { warBytes: result.warBytes } : {}),
    ...(result.backupPath ? { backupPath: result.backupPath } : { backupDir: result.backupDir }),
    configs: result.configs.map((config) => ({
      source: config.source,
      target: config.target,
      mode: config.mode,
    })),
    ...(result.probes ? { probes: result.probes } : {}),
    ...(result.elapsedSeconds !== undefined ? { elapsedSeconds: result.elapsedSeconds } : {}),
  };
}

export interface LogLevelsApplyDto {
  dryRun: boolean;
  nodeId: string;
  before: Record<string, string>;
  after: Record<string, string>;
  dropInPath: string | undefined;
  backupPath?: string;
  restarted: boolean;
  probes?: ProbeResult[];
}

export function toLogLevelsApplyDto(result: ApplyLogLevelsResult): LogLevelsApplyDto {
  return {
    dryRun: result.dryRun,
    nodeId: result.nodeId,
    before: result.before,
    after: result.after,
    dropInPath: result.dropInPath,
    ...(result.backupPath ? { backupPath: result.backupPath } : {}),
    restarted: result.restarted,
    ...(result.probes ? { probes: result.probes } : {}),
  };
}

export interface TruncatedLogTail {
  text: string;
  chars: number;
  totalChars: number;
  truncated: boolean;
}

export function truncateLogTail(text: string, maxChars: number): TruncatedLogTail {
  const totalChars = text.length;
  if (maxChars <= 0) {
    return { text: "", chars: 0, totalChars, truncated: totalChars > 0 };
  }
  if (totalChars <= maxChars) {
    return { text, chars: totalChars, totalChars, truncated: false };
  }
  let tail = text.slice(totalChars - maxChars);
  const firstNewline = tail.indexOf("\n");
  if (firstNewline !== -1 && firstNewline < tail.length - 1) {
    tail = tail.slice(firstNewline + 1);
  }
  return { text: tail, chars: tail.length, totalChars, truncated: true };
}

export function scrubSecrets(text: string): string {
  let secrets: string[] = [];
  try {
    const config = getConfigService();
    const nodes = config.listNodes();
    const values = new Set<string>();
    for (const node of nodes) {
      const candidates = [node.secrets.authPassword, node.secrets.sudoPassword];
      for (const value of candidates) {
        if (typeof value === "string" && value.length > 0 && value !== REDACTED) {
          values.add(value);
        }
      }
    }
    secrets = [...values].sort((a, b) => b.length - a.length);
  } catch {
    secrets = [];
  }
  let output = text;
  for (const secret of secrets) {
    if (output.includes(secret)) {
      output = output.split(secret).join(REDACTED);
    }
  }
  return redactTextSecrets(output);
}
