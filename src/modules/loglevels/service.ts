import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LogEngine, ResolvedNode } from "../config/index.ts";
import { getTransportService } from "../transport/index.ts";
import {
  assertWritable,
  runtimeService,
  type ProbeResult,
} from "../runtime/index.ts";
import type { ProgressReporter } from "../runtime/service.ts";
import { DomainError } from "../shared/errors.ts";
import { LOG_KEYS, LOG_PRESETS, shortName, type LogKey } from "./constants.ts";
import { buildDropIn, keysForNode, normalizeLogKey, validateLevel } from "./dropin.ts";

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DomainError("CANCELLED", "Operation cancelled");
}

function primaryContext(node: ResolvedNode): string {
  const apps = node.apps ?? [];
  const app =
    apps.find((item) => item.name === node.deploy.primaryApp) ??
    apps.find((item) => item.context === node.deploy.context) ??
    apps[0];
  return app?.context ?? node.deploy.context ?? "ROOT";
}

function resolveDropInDir(node: ResolvedNode): string {
  return node.logging.dropIn
    ? path.dirname(node.logging.dropIn)
    : `/etc/systemd/system/${node.tomcat.service}.service.d`;
}

export interface LogLevelsConfig {
  nodeId: string;
  contractEngine: LogEngine;
  actualEngine: LogEngine;
  runtimeConfigurable: boolean;
  reason?: string;
  keys: string[];
  current: Record<string, string>;
  source: string;
  warnings: string[];
}

export interface ApplyLogLevelsOptions {
  preset?: string;
  set?: string[];
  noRestart?: boolean;
  dryRun?: boolean;
  allowWrite?: boolean;
  timeoutSeconds?: number;
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
}

export interface ApplyLogLevelsResult {
  dryRun: boolean;
  nodeId: string;
  before: Record<string, string>;
  after: Record<string, string>;
  dropInPath?: string;
  backupPath?: string;
  restarted: boolean;
  probes?: ProbeResult[];
  lines: string[];
}

export class LogLevelsService {
  detectEngine(node: ResolvedNode): LogEngine {
    const context = primaryContext(node);
    const war = path.join(node.tomcat.webapps, `${context}.war`);
    const transport = getTransportService().forNode(node);
    const result = transport.run(
      `if [ -f ${shQuote(war)} ]; then unzip -l ${shQuote(war)} 2>/dev/null | grep -E 'WEB-INF/classes/(log4j2|logback)\\.xml' || true; fi`,
      { check: false },
    );
    if (result.stdout.includes("log4j2.xml")) return "log4j2";
    if (result.stdout.includes("logback.xml")) return "logback";
    return "unknown";
  }

  readLevels(node: ResolvedNode): Record<string, string> {
    const dropInDir = resolveDropInDir(node);
    const allowed = keysForNode(node);
    const pattern = `-D(${allowed.join("|")})=[A-Z]+`;
    const cmd = `cat ${shQuote(dropInDir)}/*.conf ${shQuote(`/etc/default/${node.tomcat.service}`)} 2>/dev/null | grep -oE -- ${shQuote(pattern)} || true`;
    const transport = getTransportService().forNode(node);
    const output = transport.run(cmd, { check: false }).stdout;
    const levels: Record<string, string> = {};
    for (const match of output.matchAll(/-D([A-Z0-9_]+)=([A-Z0-9_]+)/g)) {
      const key = match[1]!;
      if (allowed.includes(key)) {
        levels[key] = match[2]!;
      }
    }
    return levels;
  }

  getConfig(node: ResolvedNode): LogLevelsConfig {
    const contractEngine = node.logging.engine;
    const actualEngine = this.detectEngine(node);
    const keys = keysForNode(node);
    const current = this.readLevels(node);
    const warnings: string[] = [];
    if (actualEngine !== "unknown" && actualEngine !== contractEngine) {
      warnings.push(`MISMATCH: contract=${contractEngine} nhưng WAR hiện tại dùng ${actualEngine}`);
    }
    if (!node.logging.runtimeConfigurable) {
      warnings.push(
        `OLD LOG SYSTEM (${contractEngine}): không đổi log level runtime bằng env/-D được. ` +
          (node.logging.reason ?? "runtimeConfigurable=false"),
      );
    }
    return {
      nodeId: node.id,
      contractEngine,
      actualEngine,
      runtimeConfigurable: node.logging.runtimeConfigurable,
      ...(node.logging.reason ? { reason: node.logging.reason } : {}),
      keys,
      current,
      source: node.logging.dropIn
        ? `${path.dirname(node.logging.dropIn)}/*.conf`
        : "(contract không có dropIn)",
      warnings,
    };
  }

  async apply(node: ResolvedNode, options: ApplyLogLevelsOptions): Promise<ApplyLogLevelsResult> {
    assertNotAborted(options.signal);
    if (!options.dryRun) assertWritable(node, options.allowWrite, "change log levels");
    if (!node.logging.runtimeConfigurable) {
      throw new DomainError(
        "LOG_LEVELS_UNSUPPORTED",
        `${node.id} không hỗ trợ đổi log level runtime (engine=${node.logging.engine}): ` +
          (node.logging.reason ?? "runtimeConfigurable=false"),
        {
          details: {
            nodeId: node.id,
            engine: node.logging.engine,
            reason: node.logging.reason ?? "runtimeConfigurable=false",
          },
        },
      );
    }
    if (!node.logging.dropIn) {
      throw new DomainError(
        "CONFIG_INVALID",
        `node ${node.id} thiếu logging.dropIn trong contract`,
        {
          details: {
            errors: [{ file: node.configPath, message: "thiếu logging.dropIn trong contract" }],
          },
        },
      );
    }

    let presetLevels: Record<string, string> | undefined;
    if (options.preset) {
      const preset = LOG_PRESETS[options.preset];
      if (!preset) {
        const allowed = Object.keys(LOG_PRESETS);
        throw new DomainError(
          "INVALID_PRESET",
          `preset "${options.preset}" không hợp lệ; cho phép: ${allowed.join(", ")}`,
          { details: { allowed } },
        );
      }
      presetLevels = { ...preset };
    }
    const parsedSet: Array<{ key: LogKey; value: string }> = [];
    for (const item of options.set ?? []) {
      const eq = item.indexOf("=");
      if (eq <= 0) {
        throw new DomainError("INVALID_ARGUMENT", `set cần dạng KEY=VALUE, nhận: ${item}`);
      }
      try {
        const key = normalizeLogKey(node, item.slice(0, eq));
        parsedSet.push({ key, value: validateLevel(key, item.slice(eq + 1)) });
      } catch (error) {
        throw new DomainError(
          "INVALID_ARGUMENT",
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    const actual = this.detectEngine(node);
    if (actual !== "unknown" && actual !== node.logging.engine) {
      throw new DomainError(
        "ENGINE_MISMATCH",
        `Contract logging.engine=${node.logging.engine} nhưng WAR thực tế dùng ${actual}; ` +
          `sửa contract hoặc nâng cấp WAR trước khi đổi log level.`,
        {
          details: {
            nodeId: node.id,
            contractEngine: node.logging.engine,
            actualEngine: actual,
          },
        },
      );
    }

    const keys = keysForNode(node);
    const current = this.readLevels(node);
    let levels: Record<string, string>;
    if (presetLevels) {
      levels = { ...presetLevels };
    } else {
      const fallback = LOG_PRESETS[node.logging.presetDefault ?? "prod"] ?? LOG_PRESETS.prod!;
      levels = {};
      for (const key of keys) {
        levels[key] = current[key] ?? fallback[key as LogKey] ?? "OFF";
      }
    }
    for (const entry of parsedSet) levels[entry.key] = entry.value;
    for (const key of keys) levels[key] = levels[key] ?? "OFF";

    const before: Record<string, string> = {};
    const after: Record<string, string> = {};
    for (const key of keys) {
      if (current[key] !== undefined) before[key] = current[key]!;
      after[key] = levels[key] ?? "OFF";
    }

    const lines: string[] = [];
    lines.push(`before : ${keys.map((key) => `${shortName(key)}=${current[key] ?? "?"}`).join(" ")}`);
    lines.push(`after  : ${keys.map((key) => `${shortName(key)}=${after[key]}`).join(" ")}`);

    if (options.dryRun) {
      lines.push("dry-run: không ghi file, không restart");
      return {
        dryRun: true,
        nodeId: node.id,
        before,
        after,
        dropInPath: node.logging.dropIn,
        restarted: false,
        lines,
      };
    }

    assertNotAborted(options.signal);
    const dropInPath = node.logging.dropIn;
    const dropInDir = path.dirname(dropInPath);
    const dropInContent = buildDropIn(node, levels);
    const localTmp = path.join(os.tmpdir(), `genesistech-dropin-${process.pid}-${Date.now()}.conf`);
    fs.writeFileSync(localTmp, dropInContent, "utf8");
    const stamp = timestamp();
    const remoteTmp = `/tmp/${node.tomcat.service}-override-${stamp}-${process.pid}.conf`;
    const transport = getTransportService().forNode(node);
    try {
      transport.uploadFile(localTmp, remoteTmp);
    } finally {
      fs.rmSync(localTmp, { force: true });
    }

    const backup = `${node.deploy.backupDir ?? "/var/backups/genesistech-deploy"}/${stamp}`;
    const restart = options.noRestart ? "0" : "1";
    const script = `set -euo pipefail
mkdir -p ${shQuote(backup)}
if [ -d ${shQuote(dropInDir)} ]; then cp -a ${shQuote(dropInDir)} ${shQuote(`${backup}/systemd-dropin`)}; fi
install -d -m 755 ${shQuote(dropInDir)}
install -o root -g root -m 644 ${shQuote(remoteTmp)} ${shQuote(dropInPath)}
rm -f ${shQuote(remoteTmp)}
systemctl daemon-reload
if [ ${restart} = "1" ]; then systemctl restart ${shQuote(node.tomcat.service)}; fi
echo "BACKUP=${backup}"
`;
    const result = transport.run(script, { sudo: true });
    let backupPath = backup;
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.startsWith("BACKUP=")) backupPath = line.slice("BACKUP=".length).trim();
    }
    lines.push(`backup : ${backupPath}`);

    if (options.noRestart) {
      lines.push("đã ghi drop-in + daemon-reload nhưng KHÔNG restart (--no-restart).");
      return {
        dryRun: false,
        nodeId: node.id,
        before,
        after,
        dropInPath,
        backupPath,
        restarted: false,
        lines,
      };
    }

    const ready = await runtimeService.waitReady(node, options.timeoutSeconds ?? 180, {
      signal: options.signal,
      onProgress: options.onProgress,
    });
    lines.push(
      `ready sau ${ready.elapsedSeconds}s  service=${ready.active}  probes: ` +
        ready.probes.map((probe) => `${probe.path}=${probe.code}`).join(" "),
    );
    lines.push(`log levels đã áp dụng: ${keys.map((key) => `${shortName(key)}=${after[key]}`).join(" ")}`);
    return {
      dryRun: false,
      nodeId: node.id,
      before,
      after,
      dropInPath,
      backupPath,
      restarted: true,
      probes: ready.probes,
      lines,
    };
  }
}

export const logLevelsService = new LogLevelsService();
