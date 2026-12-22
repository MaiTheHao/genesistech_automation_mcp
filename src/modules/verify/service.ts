import type { ResolvedNode } from "../config/index.ts";
import { getTransportService } from "../transport/index.ts";
import { runtimeService } from "../runtime/index.ts";
import { logLevelsService } from "../loglevels/index.ts";

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface VerifyCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export class VerifyService {
  verify(node: ResolvedNode): { ok: boolean; checks: VerifyCheck[] } {
    const checks: VerifyCheck[] = [];
    const transport = getTransportService().forNode(node);

    try {
      const ssh = transport.run("echo OK", { check: false });
      const ok = ssh.status === 0 && ssh.stdout.trim() === "OK";
      checks.push({
        name: "connection",
        ok,
        detail: ok ? "OK" : (ssh.stderr || ssh.stdout).trim() || `exit ${ssh.status}`,
      });
    } catch (error) {
      checks.push({
        name: "connection",
        ok: false,
        detail: error instanceof Error ? error.message : String(error),
      });
    }

    const active = runtimeService.isActive(node);
    checks.push({
      name: "service",
      ok: active === "active",
      detail: `${node.tomcat.service} ${active || "unknown"}`,
    });

    for (const [name, dir] of [
      ["webapps", node.tomcat.webapps],
      ["logsDir", node.tomcat.logsDir],
      ["configDir", node.tomcat.configDir],
    ] as const) {
      const res = transport.run(`test -d ${shQuote(dir)} && echo yes || echo no`, { check: false });
      const exists = res.stdout.trim() === "yes";
      checks.push({
        name: `dir:${name}`,
        ok: exists,
        detail: exists ? dir : `${dir} MISSING`,
      });
    }

    const engine = logLevelsService.detectEngine(node);
    let engineDetail: string;
    if (engine === "unknown") {
      engineDetail = `không đọc được WAR (contract=${node.logging.engine})`;
    } else if (engine !== node.logging.engine) {
      engineDetail = `WARN MISMATCH: contract=${node.logging.engine}, WAR thực tế=${engine}`;
    } else {
      engineDetail = `${engine} (khớp contract)`;
    }
    checks.push({ name: "log-engine", ok: true, detail: engineDetail });

    for (const probe of runtimeService.probes(node)) {
      checks.push({
        name: `probe:${probe.path}`,
        ok: probe.accepted,
        detail: `${probe.code}${probe.accepted ? "" : " (không được accept)"}`,
      });
    }

    return { ok: checks.every((check) => check.ok), checks };
  }
}

export const verifyService = new VerifyService();
