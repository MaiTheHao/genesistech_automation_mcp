import type { ResolvedNode } from "../config/index.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import { DomainError } from "../shared/errors.ts";
import { normalizeProbes, probeCommand } from "./probes.ts";

export interface ProbeResult {
  path: string;
  code: number;
  accepted: boolean;
  reason?: string;
}

export interface SshCheckStatus {
  ok: boolean;
  latencyMs: number;
  error?: string;
}

export interface ServiceCheckStatus {
  ok: boolean;
  active: string;
  error?: string;
}

export interface ServiceStatus {
  active: string;
  probes: ProbeResult[];
  ok: boolean;
  ssh: SshCheckStatus;
  service: ServiceCheckStatus;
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
  checkTransport(node: ResolvedNode): SshCheckStatus {
    const started = Date.now();
    try {
      const transport = getTransportService().forNode(node);
      const res = transport.run("true", { check: false, capture: true });
      const latencyMs = Date.now() - started;
      if (res.status !== 0) {
        const error = (res.stderr || res.stdout).trim() || `transport exit ${res.status}`;
        return { ok: false, latencyMs, error };
      }
      return { ok: true, latencyMs };
    } catch (error) {
      const latencyMs = Date.now() - started;
      const msg = error instanceof Error ? error.message : String(error);
      return { ok: false, latencyMs, error: msg };
    }
  }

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
      const accepted = probe.accept.includes(code);
      const stderrReason = result.stderr.trim();
      const entry: ProbeResult = {
        path: probe.path,
        code,
        accepted,
      };
      if (!accepted && (code === 0 || stderrReason)) {
        entry.reason = stderrReason || "loopback HTTP probe failed or timed out (HTTP 000)";
      }
      results.push(entry);
    }
    return results;
  }

  status(node: ResolvedNode): ServiceStatus {
    const ssh = this.checkTransport(node);
    if (!ssh.ok) {
      return {
        active: "unreachable",
        probes: [],
        ok: false,
        ssh,
        service: {
          ok: false,
          active: "unreachable",
          ...(ssh.error ? { error: ssh.error } : {}),
        },
      };
    }
    const active = this.isActive(node);
    const serviceOk = active === "active";
    const service: ServiceCheckStatus = {
      ok: serviceOk,
      active,
      ...(!serviceOk ? { error: `service state: ${active || "unknown"}` } : {}),
    };
    const probes = this.probes(node);
    return {
      active,
      probes,
      ok: serviceOk && probes.every((probe) => probe.accepted),
      ssh,
      service,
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
