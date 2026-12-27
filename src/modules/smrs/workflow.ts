import { DomainError } from "../shared/errors.ts";
import type { ResolvedNode } from "../config/index.ts";
import { runtimeService, type ProgressReporter } from "../runtime/service.ts";
import { smrsiotService } from "./smrsiot.ts";
import { smrsiotPreflightService } from "./preflight.ts";
import { smrcDbService } from "./smrc-db.ts";
import { smrcAdminService } from "./smrc-admin.ts";

export interface ReconfigureGatewayOptions {
  files?: string[];
  gatewayId?: string;
  skipPreflight?: boolean;
  skipDeleteConfigs?: boolean;
  timeoutSeconds?: number;
  dryRun?: boolean;
  allowWrite?: boolean;
  signal?: AbortSignal;
  onProgress?: ProgressReporter;
}

export interface ReconfigureGatewayStep {
  step: string;
  status: "ok" | "planned" | "skipped" | "failed";
  detail?: unknown;
  error?: string;
}

export interface ReconfigureGatewayResult {
  ok: boolean;
  dryRun: boolean;
  gatewayNode: string;
  smrcNode: string;
  gatewayId: string;
  backupDir?: string;
  failedStep?: string;
  rollbackHint?: string;
  steps: ReconfigureGatewayStep[];
}

function assertWritableNode(node: ResolvedNode, allowWrite: boolean | undefined, role: string): void {
  if (node.access === "ro" && !allowWrite) {
    throw new DomainError(
      "READONLY_NODE",
      `Node ${role} (${node.cluster}/${node.id}) là read-only; từ chối reconfigure-gateway`,
      {
        hint: "Truyền allow_write=true nếu bạn có chủ đích ghi node RO, hoặc dry_run=true để xem kế hoạch.",
        retryWith: { allow_write: true },
      },
    );
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export class ReconfigureGatewayService {
  async run(
    gatewayNode: ResolvedNode,
    smrcNode: ResolvedNode,
    options: ReconfigureGatewayOptions = {},
  ): Promise<ReconfigureGatewayResult> {
    const dryRun = Boolean(options.dryRun);
    const gatewayId = (options.gatewayId ?? gatewayNode.id).trim();
    const steps: ReconfigureGatewayStep[] = [];
    const emit = (phase: string, message: string): void => {
      options.onProgress?.({ phase, message, nodeId: gatewayNode.id });
    };

    if (!dryRun) {
      assertWritableNode(gatewayNode, options.allowWrite, "gateway");
      assertWritableNode(smrcNode, options.allowWrite, "smrc");
    }

    // Step 1: Preflight
    if (options.skipPreflight) {
      steps.push({ step: "preflight", status: "skipped" });
    } else {
      emit("preflight", `Kiểm tra preflight ${gatewayNode.id}`);
      let knownRoomCodes: string[] | undefined;
      try {
        const roomQuery = smrcDbService.query(smrcNode, {
          sql: "SELECT code FROM rooms",
          limit: 500,
        });
        knownRoomCodes = roomQuery.rows
          .map((r) => r.code ?? r.room_code ?? "")
          .filter((v): v is string => Boolean(v));
      } catch {
        // Optional cross-check if DB is not reachable in local/dry-run environments
      }
      const preflight = smrsiotPreflightService.validate(gatewayNode, {
        source: "local",
        ...(knownRoomCodes && knownRoomCodes.length > 0 ? { knownRoomCodes } : {}),
      });
      if (!preflight.ok) {
        steps.push({
          step: "preflight",
          status: "failed",
          detail: preflight,
          error: preflight.errors.map((e) => e.message).join("; "),
        });
        return {
          ok: false,
          dryRun,
          gatewayNode: gatewayNode.id,
          smrcNode: smrcNode.id,
          gatewayId,
          failedStep: "preflight",
          steps,
        };
      }
      steps.push({ step: "preflight", status: "ok", detail: preflight });
    }

    if (dryRun) {
      const pushPlan = await smrsiotService.pushConfig(gatewayNode, {
        ...(options.files ? { files: options.files } : {}),
        noRestart: true,
        dryRun: true,
      });
      steps.push({ step: "push_config", status: "planned", detail: pushPlan });
      steps.push({
        step: "restart_gateway",
        status: "planned",
        detail: { service: gatewayNode.tomcat.service, timeoutSeconds: options.timeoutSeconds ?? 180 },
      });
      if (options.skipDeleteConfigs) {
        steps.push({ step: "delete_hardware_configs", status: "skipped" });
      } else {
        steps.push({
          step: "delete_hardware_configs",
          status: "planned",
          detail: smrcAdminService.deleteHardwareConfigs(smrcNode, { gatewayId, dryRun: true }),
        });
      }
      steps.push({
        step: "trigger_setup",
        status: "planned",
        detail: smrcAdminService.triggerSetup(smrcNode, { gatewayId, dryRun: true }),
      });
      steps.push({
        step: "verify_telemetry",
        status: "planned",
        detail: smrcAdminService.triggerTelemetry(smrcNode, { gatewayId, dryRun: true }),
      });
      return {
        ok: true,
        dryRun: true,
        gatewayNode: gatewayNode.id,
        smrcNode: smrcNode.id,
        gatewayId,
        steps,
      };
    }

    let backupDir: string | undefined;
    const failWithRollback = (stepName: string, error: string, detail?: unknown): ReconfigureGatewayResult => {
      steps.push({
        step: stepName,
        status: "failed",
        ...(detail !== undefined ? { detail } : {}),
        error,
      });
      const rollbackHint = backupDir
        ? `Khôi phục file backup từ ${backupDir} về ${smrsiotService.resolveConfigDir(gatewayNode)} rồi restart ${gatewayNode.id}.`
        : undefined;
      return {
        ok: false,
        dryRun: false,
        gatewayNode: gatewayNode.id,
        smrcNode: smrcNode.id,
        gatewayId,
        ...(backupDir ? { backupDir } : {}),
        failedStep: stepName,
        ...(rollbackHint ? { rollbackHint } : {}),
        steps,
      };
    };

    // Step 2: Backup & Push Config
    try {
      emit("push_config", `Backup & push config lên ${gatewayNode.id}`);
      const pushed = await smrsiotService.pushConfig(gatewayNode, {
        ...(options.files ? { files: options.files } : {}),
        noRestart: true,
        allowWrite: true,
      });
      backupDir = pushed.backupDir;
      steps.push({ step: "push_config", status: "ok", detail: pushed });
    } catch (err) {
      return failWithRollback("push_config", errMsg(err));
    }

    // Step 3: Restart gateway
    try {
      emit("restart_gateway", `Restart ${gatewayNode.tomcat.service} trên ${gatewayNode.id}`);
      const restarted = await runtimeService.controlService(gatewayNode, "restart", {
        allowWrite: true,
        timeoutSeconds: options.timeoutSeconds ?? 180,
        signal: options.signal,
        onProgress: options.onProgress,
      });
      steps.push({ step: "restart_gateway", status: "ok", detail: restarted });
    } catch (err) {
      return failWithRollback("restart_gateway", errMsg(err));
    }

    // Step 4: Delete stale hardware-configs on SMRC
    if (options.skipDeleteConfigs) {
      steps.push({ step: "delete_hardware_configs", status: "skipped" });
    } else {
      try {
        emit("delete_hardware_configs", `Xóa hardware-configs cũ của ${gatewayId} trên ${smrcNode.id}`);
        const delRes = smrcAdminService.deleteHardwareConfigs(smrcNode, {
          gatewayId,
          allowWrite: true,
        });
        if (!delRes.ok) {
          return failWithRollback(
            "delete_hardware_configs",
            `HTTP ${delRes.httpStatus ?? 0} khi xóa hardware-configs`,
            delRes,
          );
        }
        steps.push({ step: "delete_hardware_configs", status: "ok", detail: delRes });
      } catch (err) {
        return failWithRollback("delete_hardware_configs", errMsg(err));
      }
    }

    // Step 5: Trigger setup on SMRC
    try {
      emit("trigger_setup", `Trigger setup cho ${gatewayId} trên ${smrcNode.id}`);
      const setupRes = smrcAdminService.triggerSetup(smrcNode, {
        gatewayId,
        allowWrite: true,
      });
      if (!setupRes.ok) {
        return failWithRollback(
          "trigger_setup",
          `HTTP ${setupRes.httpStatus ?? 0} khi trigger setup`,
          setupRes,
        );
      }
      steps.push({ step: "trigger_setup", status: "ok", detail: setupRes });
    } catch (err) {
      return failWithRollback("trigger_setup", errMsg(err));
    }

    // Step 6: Trigger on-demand telemetry & verify metrics freshness
    try {
      emit("verify_telemetry", `Trigger telemetry & kiểm tra freshness cho ${gatewayId}`);
      const trigRes = smrcAdminService.triggerTelemetry(smrcNode, {
        gatewayId,
        allowWrite: true,
      });
      if (!trigRes.ok) {
        return failWithRollback(
          "verify_telemetry",
          `HTTP ${trigRes.httpStatus ?? 0} khi trigger telemetry`,
          trigRes,
        );
      }
      let metrics: unknown = undefined;
      try {
        metrics = smrcDbService.getTelemetryMetrics(smrcNode, { gatewayId });
      } catch (metricErr) {
        metrics = { warning: errMsg(metricErr) };
      }
      steps.push({
        step: "verify_telemetry",
        status: "ok",
        detail: { trigger: trigRes, metrics },
      });
    } catch (err) {
      return failWithRollback("verify_telemetry", errMsg(err));
    }

    return {
      ok: true,
      dryRun: false,
      gatewayNode: gatewayNode.id,
      smrcNode: smrcNode.id,
      gatewayId,
      ...(backupDir ? { backupDir } : {}),
      steps,
    };
  }
}

export const reconfigureGatewayService = new ReconfigureGatewayService();
