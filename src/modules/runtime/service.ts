import type { ResolvedNode } from "../config/index.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import { DomainError } from "../shared/errors.ts";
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
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
}

export interface ControlServiceResult {
  action: string;
  nodeId: string;
  active?: string;
  probes?: ProbeResult[];
}

export type ServiceAction = "start" | "stop" | "restart";

export interface ProgressEvent {
  phase: string;
  message: string;
  nodeId?: string;
  service?: string;
  action?: string;
  active?: string;
  probes?: ProbeResult[];
  elapsedSeconds?: number;
  [key: string]: unknown;
}

export type ProgressReporter = (event: ProgressEvent) => void;

export interface RuntimeHooks {
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
}

const POLL_INTERVAL_MS = 2000;

function cancelled(): DomainError {
  return new DomainError("CANCELLED", "Operation cancelled");
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw cancelled();
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(cancelled());
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      reject(cancelled());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function assertWritable(
  node: ResolvedNode,
  allowWrite: boolean | undefined,
  action: string,
): void {
  if (node.access === "ro" && !allowWrite) {
    const error = new DomainError(
      "READONLY_NODE",
      `node "${node.id}" is readonly (access="ro") and cannot ${action}`,
      {
        hint: "Set allow_write=true only if user explicitly requested a write, or dry_run=true to plan.",
        retryWith: { allow_write: true },
      },
    );
    // Keep the legacy error string informative for callers that regex-match it.
    Object.defineProperty(error, "toString", {
      value: () => `${error.name}: ${error.message} (allowWrite required; hint: ${error.hint ?? ""})`,
      enumerable: false,
    });
    throw error;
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

  async waitReady(
    node: ResolvedNode,
    timeoutSeconds = 180,
    hooks: RuntimeHooks = {},
  ): Promise<WaitReadyResult> {
    const { signal, onProgress } = hooks;
    assertNotAborted(signal);
    const started = Date.now();
    const deadline = started + timeoutSeconds * 1000;
    let active = "";
    let probes: ProbeResult[] = [];
    for (;;) {
      assertNotAborted(signal);
      active = this.isActive(node);
      probes = this.probes(node);
      const elapsedSeconds = (Date.now() - started) / 1000;
      onProgress?.({
        phase: "wait_ready",
        message: `node "${node.id}" service=${active || "unknown"} ready=${active === "active" && probes.every((probe) => probe.accepted)}`,
        nodeId: node.id,
        service: node.tomcat.service,
        active,
        probes,
        elapsedSeconds,
      });
      if (active === "active" && probes.every((probe) => probe.accepted)) {
        return {
          elapsedSeconds,
          active,
          probes,
        };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(POLL_INTERVAL_MS, remaining), signal);
    }
    const probeText = probes.map((probe) => `${probe.path}=${probe.code}`).join(" ");
    throw new DomainError(
      "TIMEOUT",
      `Hết ${timeoutSeconds}s node "${node.id}" chưa ready: service=${active || "unknown"} probes=${probeText || "n/a"}`,
      {
        details: {
          nodeId: node.id,
          service: node.tomcat.service,
          active,
          probes,
        },
      },
    );
  }

  async controlService(
    node: ResolvedNode,
    action: ServiceAction,
    options: ControlServiceOptions = {},
  ): Promise<ControlServiceResult> {
    if (action !== "start" && action !== "stop" && action !== "restart") {
      throw new DomainError(
        "INVALID_ARGUMENT",
        `action không hợp lệ "${String(action)}" (dùng start|stop|restart)`,
      );
    }
    const { signal, onProgress } = options;
    assertNotAborted(signal);
    assertWritable(node, options.allowWrite, `systemctl ${action}`);
    const transport = getTransportService().forNode(node);
    onProgress?.({
      phase: "control_service",
      message: `systemctl ${action} ${node.tomcat.service}`,
      nodeId: node.id,
      service: node.tomcat.service,
      action,
    });
    assertNotAborted(signal);
    transport.run(`systemctl ${action} ${shQuote(node.tomcat.service)}`, { sudo: true });
    if (action === "stop") {
      return { action, nodeId: node.id };
    }
    const ready = await this.waitReady(node, options.timeoutSeconds ?? 180, {
      signal,
      onProgress,
    });
    return {
      action,
      nodeId: node.id,
      active: ready.active,
      probes: ready.probes,
    };
  }
}

export const runtimeService = new RuntimeService();
