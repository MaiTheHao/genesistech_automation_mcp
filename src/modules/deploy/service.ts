import fs from "node:fs";
import path from "node:path";
import { getConfigService, type ResolvedNode } from "../config/index.ts";
import { getTransportService } from "../transport/index.ts";
import { runtimeService, type ProbeResult } from "../runtime/index.ts";
import { buildService } from "../build/index.ts";

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function assertWritable(node: ResolvedNode, allowWrite: boolean | undefined): void {
  if (node.access === "ro" && !allowWrite) {
    throw new Error(
      `node "${node.id}" là readonly (access=ro). Chỉ đọc/status/logs/verify được phép; ` +
        `thêm --allow-write nếu người dùng yêu cầu rõ ràng thao tác ghi.`,
    );
  }
}

function primaryApp(node: ResolvedNode) {
  const apps = node.apps ?? [];
  return (
    apps.find((app) => app.name === node.deploy.primaryApp) ??
    apps.find((app) => app.context === node.deploy.context) ??
    apps[0]
  );
}

function resolveContext(node: ResolvedNode, options: DeployOptions): string {
  const raw = options.context ?? node.deploy.context ?? primaryApp(node)?.context ?? "ROOT";
  return raw.replace(/^\/+|\/+$/g, "") || "ROOT";
}

function probesOf(node: ResolvedNode): Array<{ path: string; accept: number[] }> {
  const probes = node.probes?.length ? node.probes : [{ path: "/", accept: [200] }];
  return probes.map((probe) => ({
    path: probe.path.startsWith("/") ? probe.path : `/${probe.path}`,
    accept: probe.accept?.length ? probe.accept : [200],
  }));
}

export interface DeployOptions {
  artifact?: string;
  context?: string;
  withConfig?: boolean;
  build?: boolean;
  noBuild?: boolean;
  withTests?: boolean;
  timeoutSeconds?: number;
  dryRun?: boolean;
  allowWrite?: boolean;
}

export interface DeployResult {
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
  probes?: ProbeResult[];
  lines: string[];
}

export class DeployService {
  async deploy(
    selector: string,
    options: DeployOptions = {},
    resolve: { cluster?: string } = {},
  ): Promise<DeployResult> {
    const configService = getConfigService();
    const node = configService.resolveNode(selector, resolve);
    const context = resolveContext(node, options);
    const remoteWar = `${node.tomcat.webapps}/${context}.war`;
    const backupDir = node.deploy.backupDir ?? "/var/backups/genesistech-deploy";
    const stamp = timestamp();
    const artifact = options.artifact
      ? configService.resolvePath(options.artifact)
      : node.warPath;
    const configs = options.withConfig
      ? node.deploy.config.map((entry) => ({
          source: configService.resolvePath(entry.source),
          target: entry.target,
          owner: entry.owner ?? node.tomcat.user ?? "tomcat",
          group: entry.group ?? node.tomcat.group ?? "tomcat",
          mode: entry.mode ?? "0640",
        }))
      : [];
    const lines: string[] = [];

    if (options.dryRun) {
      lines.push(`==> Dry run deploy — ${node.id}`);
      lines.push(`contract : ${node.configPath}`);
      lines.push(`node     : ${node.selectors.qualified} (access=${node.access})`);
      lines.push(`service  : ${node.tomcat.service}`);
      lines.push(`artifact : ${artifact}`);
      lines.push(`context  : /${context === "ROOT" ? "" : context} -> ${remoteWar}`);
      lines.push(
        `configs  : ${
          configs.length
            ? configs.map((item) => `${item.source} -> ${item.target} (${item.mode})`).join("; ")
            : "(none; thêm --with-config)"
        }`,
      );
      lines.push(`backup   : ${backupDir}/${stamp}`);
      lines.push(`logging  : ${node.logging.engine} runtimeConfigurable=${node.logging.runtimeConfigurable}`);
      lines.push(`probes   : ${probesOf(node).map((probe) => `${probe.path} accept=${probe.accept.join("/")}`).join("; ")}`);
      return {
        dryRun: true,
        nodeId: node.id,
        cluster: node.cluster,
        warPath: artifact,
        context,
        remoteWar,
        configs,
        backupDir,
        lines,
      };
    }

    assertWritable(node, options.allowWrite);

    if (node.deploy.build.type === "maven" && !options.noBuild && !options.artifact) {
      const build = buildService.build(node, { withTests: options.withTests });
      lines.push(...build.lines);
    }

    if (!fs.existsSync(artifact)) {
      throw new Error(
        `Không có artifact ${artifact}. Build trước hoặc kiểm tra deploy.war/--artifact.`,
      );
    }
    const warBytes = fs.statSync(artifact).size;
    const transport = getTransportService().forNode(node);

    lines.push(`==> Deploy lên ${node.id} (${node.selectors.qualified})`);
    lines.push(`artifact : ${artifact} (${(warBytes / 1024 / 1024).toFixed(1)} MB)`);
    lines.push(`context  : /${context === "ROOT" ? "" : context} -> ${remoteWar}`);

    const tmpWar = `/tmp/genesistech-${context}-${stamp}-${process.pid}.war`;
    transport.uploadFile(artifact, tmpWar);

    const tmpCfg = `/tmp/genesistech-config-${stamp}-${process.pid}`;
    const uploadedConfigs: Array<(typeof configs)[number] & { remoteTemp: string }> = [];
    if (configs.length) {
      transport.run(`rm -rf ${shQuote(tmpCfg)} && mkdir -p ${shQuote(tmpCfg)}`);
      for (const [index, config] of configs.entries()) {
        if (!fs.existsSync(config.source)) {
          throw new Error(`Thiếu file config local: ${config.source}`);
        }
        const remoteTemp = `${tmpCfg}/${index}-${path.basename(config.source)}`;
        transport.uploadFile(config.source, remoteTemp);
        uploadedConfigs.push({ ...config, remoteTemp });
      }
    }

    const backupPaths = [remoteWar, ...configs.map((item) => item.target)];
    const configInstall = uploadedConfigs
      .map((config) => {
        const dir = path.dirname(config.target);
        return `if [ ! -d ${shQuote(dir)} ]; then install -d -m 755 ${shQuote(dir)}; fi
install -o ${shQuote(config.owner)} -g ${shQuote(config.group)} -m ${shQuote(config.mode)} ${shQuote(config.remoteTemp)} ${shQuote(config.target)}`;
      })
      .join("\n");
    const backupScript = backupPaths
      .map(
        (target) => `if [ -e ${shQuote(target)} ]; then
  mkdir -p "$BACKUP$(dirname ${shQuote(target)})"
  cp -a ${shQuote(target)} "$BACKUP${target}"
fi`,
      )
      .join("\n");
    const script = `set -euo pipefail
BACKUP=${shQuote(`${backupDir}/${stamp}`)}
mkdir -p "$BACKUP"
WEBAPPS=${shQuote(node.tomcat.webapps)}
SERVICE=${shQuote(node.tomcat.service)}
WAR_DST=${shQuote(remoteWar)}
${backupScript}
systemctl stop "$SERVICE" 2>/dev/null || true
rm -rf ${shQuote(`${node.tomcat.webapps}/${context}`)} "$WAR_DST"
install -o ${shQuote(node.tomcat.user)} -g ${shQuote(node.tomcat.group)} -m 644 ${shQuote(tmpWar)} "$WAR_DST"
${configInstall}
systemctl start "$SERVICE"
rm -f ${shQuote(tmpWar)}
rm -rf ${shQuote(tmpCfg)}
echo "BACKUP=$BACKUP"
`;
    const result = transport.run(script, { sudo: true });
    let backupPath = `${backupDir}/${stamp}`;
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.startsWith("BACKUP=")) backupPath = line.slice("BACKUP=".length).trim();
    }
    lines.push(`backup   : ${backupPath}`);

    const ready = await runtimeService.waitReady(node, options.timeoutSeconds ?? 180);
    lines.push(
      `ready    : ${ready.elapsedSeconds}s service=${ready.active} probes=${ready.probes
        .map((probe) => `${probe.path}=${probe.code}`)
        .join(" ")}`,
    );
    lines.push("Remote deploy xong");
    lines.push(`war      : ${remoteWar} (context /${context === "ROOT" ? "" : context})`);
    lines.push(`logs     : logs ${node.id} --lines 120`);
    lines.push(`stream   : logs ${node.id} --follow`);

    return {
      dryRun: false,
      nodeId: node.id,
      cluster: node.cluster,
      warPath: artifact,
      context,
      remoteWar,
      configs,
      backupDir,
      backupPath,
      warBytes,
      probes: ready.probes,
      lines,
    };
  }
}

export const deployService = new DeployService();
