import type { ResolvedNode } from "../config/index.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import { normalizeProbes, probeCommand } from "./probes.ts";

export interface ProbeResult {
  path: string;
  code: number;
  accepted: boolean;
}

export interface ServiceStatus {
  active: string;
  probes: ProbeResult[];
  ok: boolean;
}

export interface WaitReadyResult {
  elapsedSeconds: number;
  active: string;
  probes: ProbeResult[];
}

export interface ControlServiceOptions {
  timeoutSeconds?: number;
  allowWrite?: boolean;
}

export interface ControlServiceResult {
  action: string;
  nodeId: string;
  active?: string;
  probes?: ProbeResult[];
}

export type ServiceAction = "start" | "stop" | "restart";

const POLL_INTERVAL_MS = 2000;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function assertWritable(
  node: ResolvedNode,
  allowWrite: boolean | undefined,
  action: string,
): void {
  if (node.access === "ro" && !allowWrite) {
    throw new Error(
      `node "${node.id}" có access="ro": cần allowWrite (--allow-write) để ${action}`,
    );
  }
}

export class RuntimeService {
  isActive(node: ResolvedNode): string {
    const transport = getTransportService().forNode(node);
    const result = transport.run(
      `systemctl is-active ${shQuote(node.tomcat.service)} 2>/dev/null || true`,
      { check: false, capture: true },
    );
    return result.stdout.trim();
  }

  probes(node: ResolvedNode): ProbeResult[] {
    const transport = getTransportService().forNode(node);
    const probes = normalizeProbes(node);
    const results: ProbeResult[] = [];
    for (const probe of probes) {
      const result = transport.run(probeCommand(node.tomcat.httpPort, probe.path), {
        check: false,
        capture: true,
      });
      const raw = result.stdout.trim();
      const parsed = raw ? Number(raw) : 0;
      const code = Number.isFinite(parsed) ? parsed : 0;
      results.push({
        path: probe.path,
        code,
        accepted: probe.accept.includes(code),
      });
    }
    return results;
  }

  status(node: ResolvedNode): ServiceStatus {
    const active = this.isActive(node);
    const probes = this.probes(node);
    return {
      active,
      probes,
      ok: active === "active" && probes.every((probe) => probe.accepted),
    };
  }

  async waitReady(node: ResolvedNode, timeoutSeconds = 180): Promise<WaitReadyResult> {
    const started = Date.now();
    const deadline = started + timeoutSeconds * 1000;
    let active = "";
    let probes: ProbeResult[] = [];
    for (;;) {
      active = this.isActive(node);
      probes = this.probes(node);
      if (active === "active" && probes.every((probe) => probe.accepted)) {
        return {
          elapsedSeconds: (Date.now() - started) / 1000,
          active,
          probes,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }
    const probeText = probes.map((probe) => `${probe.path}=${probe.code}`).join(" ");
    throw new Error(
      `Hết ${timeoutSeconds}s node "${node.id}" chưa ready: service=${active || "unknown"} probes=${probeText || "n/a"}`,
    );
  }

  async controlService(
    node: ResolvedNode,
    action: ServiceAction,
    options: ControlServiceOptions = {},
  ): Promise<ControlServiceResult> {
    if (action !== "start" && action !== "stop" && action !== "restart") {
      throw new Error(`action không hợp lệ "${String(action)}" (dùng start|stop|restart)`);
    }
    assertWritable(node, options.allowWrite, `systemctl ${action}`);
    const transport = getTransportService().forNode(node);
    transport.run(`systemctl ${action} ${shQuote(node.tomcat.service)}`, { sudo: true });
    if (action === "stop") {
      return { action, nodeId: node.id };
    }
    const ready = await this.waitReady(node, options.timeoutSeconds ?? 180);
    return {
      action,
      nodeId: node.id,
      active: ready.active,
      probes: ready.probes,
    };
  }
}

export const runtimeService = new RuntimeService();
