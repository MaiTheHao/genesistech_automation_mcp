import fs from "node:fs";
import path from "node:path";
import { DomainError } from "../shared/errors.ts";
import { getConfigService, type ResolvedNode } from "../config/index.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import { parseAndRedactProperties } from "./redaction.ts";
import { smrsiotService } from "./smrsiot.ts";

export interface PreflightIssue {
  level: "error" | "warning";
  code: string;
  message: string;
  device?: string;
  field?: string;
}

export interface PreflightOptions {
  source?: "local" | "remote";
  knownRoomCodes?: string[];
}

export interface PreflightResult {
  ok: boolean;
  nodeId: string;
  source: "local" | "remote";
  deviceCount: number;
  i2cConfigKeys: string[];
  errors: PreflightIssue[];
  warnings: PreflightIssue[];
}

const I2C_SENSOR_RULES: ReadonlyArray<{ pattern: RegExp; expectedDriver: RegExp; label: string }> = [
  { pattern: /bh1750/i, expectedDriver: /bh1750/i, label: "bh1750" },
  { pattern: /sht4[015x]?/i, expectedDriver: /sht4/i, label: "sht4x" },
  { pattern: /scd4[01x]?/i, expectedDriver: /scd4/i, label: "scd4x" },
  { pattern: /sps30/i, expectedDriver: /sps30|pm2/i, label: "sps30" },
  { pattern: /bme280/i, expectedDriver: /bme280/i, label: "bme280" },
  { pattern: /bmp280/i, expectedDriver: /bmp280/i, label: "bmp280" },
];

const KNOWN_I2C_HEX_PINS = new Set(["23", "44", "45", "5c", "62", "69", "76", "77"]);

function resolveLocalFile(node: ResolvedNode, name: string): string {
  const configService = getConfigService();
  const deployEntry = (node.deploy.config ?? []).find((c) => {
    const src = c.source.replace(/\\/g, "/");
    return src.endsWith(`/${name}`) || path.posix.basename(src) === name;
  });
  if (deployEntry) return configService.resolvePath(deployEntry.source);
  return path.resolve(configService.nodesDir, node.cluster, "files", node.id, name);
}

function readRawFiles(
  node: ResolvedNode,
  source: "local" | "remote",
): { setupRaw: string; propsRaw: string } {
  if (source === "local") {
    const setupPath = resolveLocalFile(node, "setup.json");
    const propsPath = resolveLocalFile(node, "config.properties");
    if (!fs.existsSync(setupPath)) {
      throw new DomainError("INVALID_ARGUMENT", `Thiếu file local setup.json: ${setupPath}`, {
        hint: "Tạo hoặc pull setup.json trước khi chạy preflight local.",
      });
    }
    if (!fs.existsSync(propsPath)) {
      throw new DomainError("INVALID_ARGUMENT", `Thiếu file local config.properties: ${propsPath}`, {
        hint: "Tạo hoặc pull config.properties trước khi chạy preflight local.",
      });
    }
    return {
      setupRaw: fs.readFileSync(setupPath, "utf8"),
      propsRaw: fs.readFileSync(propsPath, "utf8"),
    };
  }

  const configDir = smrsiotService.resolveConfigDir(node);
  const transport = getTransportService().forNode(node);
  const readOne = (name: string): string => {
    const remotePath = path.posix.join(configDir, name);
    const res = transport.run(`cat ${shQuote(remotePath)}`, {
      sudo: true,
      check: false,
      capture: true,
    });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `Không đọc được ${remotePath} trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }
    return res.stdout;
  };
  return {
    setupRaw: readOne("setup.json"),
    propsRaw: readOne("config.properties"),
  };
}

function normalizePin(pin: unknown): string | undefined {
  if (typeof pin === "number" && Number.isFinite(pin)) return String(pin);
  if (typeof pin === "string" && pin.trim()) return pin.trim().toLowerCase().replace(/^0x/, "");
  return undefined;
}

function parseDevices(setupRaw: string): unknown[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(setupRaw);
  } catch (err) {
    throw new DomainError("INVALID_ARGUMENT", "setup.json không phải JSON hợp lệ", {
      details: { reason: err instanceof Error ? err.message : String(err) },
    });
  }
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object") {
    const rec = parsed as Record<string, unknown>;
    if (Array.isArray(rec.devices)) return rec.devices;
    if (Array.isArray(rec.data)) return rec.data;
  }
  throw new DomainError("INVALID_ARGUMENT", "setup.json không có danh sách devices hợp lệ");
}

export class SmrsiotPreflightService {
  validate(node: ResolvedNode, options: PreflightOptions = {}): PreflightResult {
    const source = options.source ?? "local";
    const { setupRaw, propsRaw } = readRawFiles(node, source);
    const errors: PreflightIssue[] = [];
    const warnings: PreflightIssue[] = [];

    const props = parseAndRedactProperties(propsRaw);
    const i2cEntries = new Map<string, string>();
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith("i2c.")) {
        i2cEntries.set(k.slice(4).toLowerCase().replace(/^0x/, ""), v);
      }
    }

    let devices: unknown[];
    try {
      devices = parseDevices(setupRaw);
    } catch (err) {
      errors.push({
        level: "error",
        code: "INVALID_SETUP_JSON",
        message: err instanceof Error ? err.message : String(err),
      });
      return {
        ok: false,
        nodeId: node.id,
        source,
        deviceCount: 0,
        i2cConfigKeys: [...i2cEntries.keys()].map((k) => `i2c.${k}`),
        errors,
        warnings,
      };
    }

    const seenIds = new Set<string>();
    const knownRooms = options.knownRoomCodes ? new Set(options.knownRoomCodes) : null;

    for (const raw of devices) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        errors.push({
          level: "error",
          code: "INVALID_DEVICE_ENTRY",
          message: "Phần tử trong setup.json không phải object",
        });
        continue;
      }
      const dev = raw as Record<string, unknown>;
      const naturalId = typeof dev.naturalId === "string" ? dev.naturalId.trim() : "";
      if (!naturalId) {
        errors.push({
          level: "error",
          code: "MISSING_NATURAL_ID",
          message: "Device thiếu naturalId",
          field: "naturalId",
        });
      } else if (seenIds.has(naturalId)) {
        errors.push({
          level: "error",
          code: "DUPLICATE_NATURAL_ID",
          message: `Trùng naturalId="${naturalId}" trong setup.json`,
          device: naturalId,
          field: "naturalId",
        });
      } else {
        seenIds.add(naturalId);
      }

      const roomCode = typeof dev.roomCode === "string" ? dev.roomCode.trim() : "";
      if (knownRooms && roomCode && !knownRooms.has(roomCode)) {
        errors.push({
          level: "error",
          code: "UNKNOWN_ROOM_CODE",
          message: `roomCode="${roomCode}" của device "${naturalId || "?"}" không tồn tại trong DB SMRC`,
          device: naturalId || undefined,
          field: "roomCode",
        });
      }

      const specificType = typeof dev.specificType === "string" ? dev.specificType.trim() : "";
      const pinStr = normalizePin(dev.gpioPin);
      const sensorRule = I2C_SENSOR_RULES.find((r) => r.pattern.test(specificType));
      const isHexI2cPin = pinStr !== undefined && KNOWN_I2C_HEX_PINS.has(pinStr);

      if (sensorRule || isHexI2cPin) {
        if (pinStr === "2" || pinStr === "3") {
          errors.push({
            level: "error",
            code: "I2C_BUS_PIN_MISUSE",
            message: `Device "${naturalId || "?"}" (${specificType || "I2C"}) đang đặt gpioPin=${pinStr}; GPIO 2/3 là chân bus I2C1, cần đặt địa chỉ hex-face (VD: 23 cho BH1750, 44 cho SHT40)`,
            device: naturalId || undefined,
            field: "gpioPin",
          });
        } else if (pinStr) {
          const driver = i2cEntries.get(pinStr);
          if (!driver) {
            errors.push({
              level: "error",
              code: "MISSING_I2C_CONFIG",
              message: `Thiếu cấu hình i2c.${pinStr} trong config.properties cho device "${naturalId || "?"}" (${specificType || "I2C"})`,
              device: naturalId || undefined,
              field: `i2c.${pinStr}`,
            });
          } else if (sensorRule && !sensorRule.expectedDriver.test(driver)) {
            warnings.push({
              level: "warning",
              code: "I2C_DRIVER_MISMATCH",
              message: `i2c.${pinStr}=${driver} có thể không khớp specificType=${specificType} (kỳ vọng ${sensorRule.label})`,
              device: naturalId || undefined,
              field: `i2c.${pinStr}`,
            });
          }
        } else if (sensorRule) {
          errors.push({
            level: "error",
            code: "MISSING_I2C_PIN",
            message: `Device I2C "${naturalId || "?"}" (${specificType}) thiếu gpioPin (địa chỉ hex-face)`,
            device: naturalId || undefined,
            field: "gpioPin",
          });
        }
      }
    }

    return {
      ok: errors.length === 0,
      nodeId: node.id,
      source,
      deviceCount: devices.length,
      i2cConfigKeys: [...i2cEntries.keys()].map((k) => `i2c.${k}`),
      errors,
      warnings,
    };
  }
}

export const smrsiotPreflightService = new SmrsiotPreflightService();
