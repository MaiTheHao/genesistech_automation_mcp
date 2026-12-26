import fs from "node:fs";
import path from "node:path";
import { DomainError } from "../shared/errors.ts";
import { getConfigService } from "../config/index.ts";
import type { ResolvedNode } from "../config/index.ts";
import { getTransportService, shQuote } from "../transport/index.ts";
import { runtimeService } from "../runtime/index.ts";
import { parseAndRedactProperties, redactJsonSecrets } from "./redaction.ts";

export interface GetConfigOptions {
  files?: string[];
}

export interface SmrsiotConfigFile {
  name: string;
  path: string;
  bytes: number;
  redacted: Record<string, unknown> | Record<string, string>;
}

export interface GetConfigResult {
  nodeId: string;
  configDir: string;
  files: SmrsiotConfigFile[];
}

export interface DeviceSummary {
  naturalId: string;
  category?: string;
  specificType?: string;
  gpioPin?: number | string;
  isActive?: boolean;
  roomCode?: string;
}

export interface GetDevicesOptions {
  naturalId?: string;
}

export interface GetDevicesResult {
  nodeId: string;
  configDir: string;
  count: number;
  devices: DeviceSummary[];
  device?: Record<string, unknown>;
}

export interface GetTelemetryOptions {
  context?: string;
}

export interface TelemetryDevice {
  naturalId?: string;
  hasTemperature?: boolean;
  hasHumidity?: boolean;
  temperatureCount?: number;
  humidityCount?: number;
  [key: string]: unknown;
}

export interface GetTelemetryResult {
  ok: boolean;
  nodeId: string;
  endpoint: string;
  httpStatus: number;
  deviceCount: number;
  empty: boolean;
  devices: TelemetryDevice[];
  raw?: unknown;
}

export interface DiagW1Result {
  nodeId: string;
  busPresent: boolean;
  dtoverlay: { configPath: string | null; enabled: boolean | null; lines: string[] };
  validDevices: Array<{ id: string; crcOk: boolean; tempC: number | null }>;
  phantomDevices: string[];
  dmesgTail: string[];
  findings: string[];
}

export interface DiagI2cOptions {
  bus?: number;
}

export interface DiagI2cResult {
  nodeId: string;
  bus: number;
  buses: string[];
  i2cdetectAvailable: boolean;
  detectedAddresses: string[];
  kernelBoundAddresses: string[];
  configEntries: Record<string, string>;
  journalTail: string[];
}

export interface PullConfigOptions {
  files?: string[];
  dryRun?: boolean;
}

export interface PullConfigFileResult {
  name: string;
  remotePath: string;
  localPath: string;
  bytes: number;
  existed: boolean;
}

export interface PullConfigResult {
  ok: boolean;
  dryRun: boolean;
  nodeId: string;
  destDir: string;
  files: PullConfigFileResult[];
}

export interface PushConfigOptions {
  files?: string[];
  noRestart?: boolean;
  dryRun?: boolean;
  allowWrite?: boolean;
  timeoutSeconds?: number;
}

export interface PushConfigFileResult {
  name: string;
  localPath: string;
  remotePath: string;
  bytes: number;
  backupPath?: string;
}

export interface PushConfigResult {
  ok: boolean;
  dryRun: boolean;
  nodeId: string;
  context: string;
  files: PushConfigFileResult[];
  restarted: boolean;
  backupDir?: string;
  ready?: unknown;
}

const ALLOWED_CONFIG_FILES = ["config.properties", "setup.json"] as const;
type AllowedConfigFile = (typeof ALLOWED_CONFIG_FILES)[number];

function isAllowedConfigFile(name: string): name is AllowedConfigFile {
  return (ALLOWED_CONFIG_FILES as readonly string[]).includes(name);
}

function normalizeAllowedFiles(files: string[] | undefined): AllowedConfigFile[] {
  const requested = files && files.length > 0 ? files : [...ALLOWED_CONFIG_FILES];
  const out: AllowedConfigFile[] = [];
  for (const raw of requested) {
    const name = raw.trim();
    if (!name) continue;
    if (name.includes("/") || name.includes("\\") || name.includes("..")) {
      throw new DomainError("INVALID_ARGUMENT", `Tên file không hợp lệ: ${raw}`, {
        hint: `Chỉ cho phép: ${ALLOWED_CONFIG_FILES.join(", ")}`,
      });
    }
    if (!isAllowedConfigFile(name)) {
      throw new DomainError("INVALID_ARGUMENT", `File không được phép: ${name}`, {
        hint: `Allowlist: ${ALLOWED_CONFIG_FILES.join(", ")}`,
      });
    }
    if (!out.includes(name)) out.push(name);
  }
  if (out.length === 0) {
    throw new DomainError("INVALID_ARGUMENT", "Danh sách files rỗng", {
      hint: `Allowlist: ${ALLOWED_CONFIG_FILES.join(", ")}`,
    });
  }
  return out;
}

function assertWritableOrDryRun(node: ResolvedNode, options: { allowWrite?: boolean; dryRun?: boolean }, action: string): void {
  if (options.dryRun) return;
  if (node.access === "ro" && !options.allowWrite) {
    throw new DomainError(
      "READONLY_NODE",
      `Node ${node.cluster}/${node.id} là read-only; từ chối ${action}`,
      { hint: "Truyền allow_write=true nếu bạn có chủ đích ghi node RO.", retryWith: { allow_write: true } },
    );
  }
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new DomainError("INVALID_ARGUMENT", "Nội dung JSON không parse được", {
      details: { reason: err instanceof Error ? err.message : String(err) },
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function normalizeContext(raw: string | undefined, fallback: string): string {
  const ctx = (raw ?? fallback).trim();
  if (!ctx) {
    throw new DomainError("INVALID_ARGUMENT", "context không được rỗng");
  }
  if (!/^[A-Za-z0-9._-]+$/.test(ctx)) {
    throw new DomainError("INVALID_ARGUMENT", `context không hợp lệ: ${ctx}`, {
      hint: "Chỉ dùng chữ/số/._-",
    });
  }
  return ctx;
}

function summarizeDevice(raw: unknown): DeviceSummary {
  const rec = asRecord(raw) ?? {};
  const out: DeviceSummary = {
    naturalId: typeof rec.naturalId === "string" ? rec.naturalId : "",
  };
  if (typeof rec.category === "string") out.category = rec.category;
  if (typeof rec.specificType === "string") out.specificType = rec.specificType;
  if (typeof rec.gpioPin === "number" || typeof rec.gpioPin === "string") out.gpioPin = rec.gpioPin;
  if (typeof rec.isActive === "boolean") out.isActive = rec.isActive;
  if (typeof rec.roomCode === "string") out.roomCode = rec.roomCode;
  return out;
}

function parseSetupDevices(raw: string): unknown[] {
  const parsed = safeJsonParse(raw);
  if (Array.isArray(parsed)) return parsed;
  const rec = asRecord(parsed);
  if (rec && Array.isArray(rec.devices)) return rec.devices;
  if (rec && Array.isArray(rec.data)) return rec.data;
  throw new DomainError("INVALID_ARGUMENT", "setup.json không có danh sách devices hợp lệ", {
    hint: "Kỳ vọng root array hoặc object có field devices[]",
  });
}



function parseSections(output: string): Record<string, string[]> {
  const sections: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of output.split(/\r?\n/)) {
    const m = /^__SECTION__:([A-Z0-9_]+)\s*$/.exec(line);
    if (m) {
      current = m[1]!;
      if (!sections[current]) sections[current] = [];
      continue;
    }
    if (current) {
      if (!sections[current]) sections[current] = [];
      sections[current]!.push(line);
    }
  }
  return sections;
}

function redactTelemetryRaw(value: unknown): unknown {
  // Telemetry should not contain secrets; redact defensively.
  return redactJsonSecrets(value);
}

function normalizeTelemetryDevices(parsed: unknown): TelemetryDevice[] {
  if (!parsed || typeof parsed !== "object") return [];
  const rec = parsed as Record<string, unknown>;
  const arr = Array.isArray(rec.devices) ? rec.devices : Array.isArray(parsed) ? (parsed as unknown[]) : [];
  const out: TelemetryDevice[] = [];
  for (const item of arr) {
    if (!item || typeof item !== "object") continue;
    const d = item as Record<string, unknown>;
    const entry: TelemetryDevice = {};
    if (typeof d.naturalId === "string") entry.naturalId = d.naturalId;
    const temps = Array.isArray(d.temperatures) ? d.temperatures : [];
    const hums = Array.isArray(d.humidities) ? d.humidities : [];
    entry.hasTemperature = temps.length > 0;
    entry.hasHumidity = hums.length > 0;
    entry.temperatureCount = temps.length;
    entry.humidityCount = hums.length;
    out.push(entry);
  }
  return out;
}
export class SmrsiotService {
  resolveConfigDir(node: ResolvedNode): string {
    const app = (node.apps ?? []).find((item) => item.name === "smrsiot");
    return app?.configDir ?? "/etc/smrsiot";
  }

  resolveContext(node: ResolvedNode, override?: string): string {
    const app = (node.apps ?? []).find((item) => item.name === "smrsiot");
    return normalizeContext(override, app?.context ?? "smrsiot");
  }

  getConfig(node: ResolvedNode, options: GetConfigOptions = {}): GetConfigResult {
    const files = normalizeAllowedFiles(options.files);
    const configDir = this.resolveConfigDir(node);
    const transport = getTransportService().forNode(node);
    const resultFiles: SmrsiotConfigFile[] = [];

    for (const name of files) {
      const remotePath = path.posix.join(configDir, name);
      const cmd = `sudo -n cat ${shQuote(remotePath)}`;
      const res = transport.run(cmd, { check: false, capture: true });
      if (res.status !== 0) {
        throw new DomainError("TRANSPORT_ERROR", `Không đọc được ${remotePath} trên ${node.id}`, {
          details: { status: res.status, stderr: res.stderr.trim(), stdout: res.stdout.trim() },
          hint: "Kiểm tra quyền sudo/cat và đường dẫn configDir của app smrsiot.",
        });
      }
      const raw = res.stdout;
      let redacted: Record<string, unknown> | Record<string, string>;
      if (name === "config.properties") {
        redacted = parseAndRedactProperties(raw);
      } else {
        const parsed = safeJsonParse(raw);
        redacted = redactJsonSecrets(parsed) as Record<string, unknown>;
      }
      resultFiles.push({
        name,
        path: remotePath,
        bytes: Buffer.byteLength(raw, "utf8"),
        redacted,
      });
    }

    return { nodeId: node.id, configDir, files: resultFiles };
  }

  getDevices(node: ResolvedNode, options: GetDevicesOptions = {}): GetDevicesResult {
    const configDir = this.resolveConfigDir(node);
    const transport = getTransportService().forNode(node);
    const remotePath = path.posix.join(configDir, "setup.json");
    const res = transport.run(`sudo -n cat ${shQuote(remotePath)}`, { check: false, capture: true });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `Không đọc được ${remotePath} trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }
    const devices = parseSetupDevices(res.stdout);
    const summaries = devices.map((d) => summarizeDevice(d));

    if (options.naturalId) {
      const naturalId = options.naturalId.trim();
      const found = devices.find((d) => {
        const rec = asRecord(d);
        return rec?.naturalId === naturalId;
      });
      if (!found) {
        throw new DomainError("DEVICE_NOT_FOUND", `Không tìm thấy device naturalId=${naturalId}`, {
          details: { available: summaries.map((s) => s.naturalId).filter(Boolean) },
        });
      }
      return {
        nodeId: node.id,
        configDir,
        count: summaries.length,
        devices: summaries,
        device: redactJsonSecrets(found) as Record<string, unknown>,
      };
    }

    return { nodeId: node.id, configDir, count: summaries.length, devices: summaries };
  }

  getTelemetry(node: ResolvedNode, options: GetTelemetryOptions = {}): GetTelemetryResult {
    const configDir = this.resolveConfigDir(node);
    const ctx = this.resolveContext(node, options.context);
    const port = node.tomcat.httpPort;
    const endpoint = `http://127.0.0.1:${port}/${ctx}/api/v2/telemetry`;

    const script = [
      "set -eu",
      "umask 077",
      "T=$(mktemp -d)",
      "trap 'rm -rf \"$T\"' EXIT",
      `CFG=${shQuote(path.posix.join(configDir, "config.properties"))}`,
      "read_prop() {",
      "  _k=\"$1\"",
      "  awk -F= -v k=\"$_k\" '",
      "    /^[[:space:]]*#/ {next}",
      "    /^[[:space:]]*$/ {next}",
      "    {",
      "      key=$1; gsub(/^[[:space:]]+|[[:space:]]+$/, \"\", key);",
      "      if (key==k) {",
      "        val=substr($0, index($0, \"=\")+1);",
      "        gsub(/^[[:space:]]+|[[:space:]]+$/, \"\", val);",
      "        print val; exit;",
      "      }",
      "    }",
      "  ' \"$CFG\" 2>/dev/null || true",
      "}",
      "pick_prop() {",
      "  for _n in \"$@\"; do",
      "    _v=$(read_prop \"$_n\")",
      "    if [ -n \"$_v\" ]; then printf '%s' \"$_v\"; return 0; fi",
      "  done",
      "  return 1",
      "}",
      "USERV=$(pick_prop deviceUser device.user device.username smrsiot.deviceUser || true)",
      "PASSV=$(pick_prop devicePass device.password smrsiot.devicePass || true)",
      "if [ -z \"$USERV\" ] || [ -z \"$PASSV\" ]; then",
      "  printf '__HTTP_STATUS__:0\\n'",
      "  printf '__ERROR__:MISSING_CREDENTIALS\\n'",
      "  exit 0",
      "fi",
      "json_escape() { printf '%s' \"$1\" | sed 's/\\\\/\\\\\\\\/g; s/\"/\\\\\"/g'; }",
      "U_ESC=$(json_escape \"$USERV\")",
      "P_ESC=$(json_escape \"$PASSV\")",
      "printf '{\"username\":\"%s\",\"password\":\"%s\"}' \"$U_ESC\" \"$P_ESC\" > \"$T/req.json\"",
      `SIGNIN_URL=${shQuote(`http://127.0.0.1:${port}/${ctx}/api/auth/signin`)}`,
      "SIGNIN_CODE=$(curl -sS -o \"$T/signin.json\" -w '%{http_code}' -X POST \"$SIGNIN_URL\" -H 'Content-Type: application/json' --data-binary @\"$T/req.json\" || true)",
      "if [ \"$SIGNIN_CODE\" != \"200\" ] && [ \"$SIGNIN_CODE\" != \"201\" ]; then",
      "  printf '__HTTP_STATUS__:%s\\n' \"$SIGNIN_CODE\"",
      "  printf '__ERROR__:SIGNIN_FAILED\\n'",
      "  exit 0",
      "fi",
      "TOKEN=$(sed -n 's/.*\"token\"[[:space:]]*:[[:space:]]*\"\\([^\"]*\\)\".*/\\1/p' \"$T/signin.json\" | head -n 1)",
      "if [ -z \"$TOKEN\" ]; then",
      "  printf '__HTTP_STATUS__:%s\\n' \"$SIGNIN_CODE\"",
      "  printf '__ERROR__:TOKEN_MISSING\\n'",
      "  exit 0",
      "fi",
      "printf 'Authorization: Bearer %s\\n' \"$TOKEN\" > \"$T/auth.hdr\"",
      `TEL_URL=${shQuote(endpoint)}`,
      "CODE=$(curl -sS -o \"$T/body.json\" -w '%{http_code}' -H @\"$T/auth.hdr\" \"$TEL_URL\" || true)",
      "printf '__HTTP_STATUS__:%s\\n' \"$CODE\"",
      "cat \"$T/body.json\" 2>/dev/null || true",
    ].join("\n");

    const transport = getTransportService().forNode(node);
    const res = transport.run(`sudo -n sh -lc ${shQuote(script)}`, { check: false, capture: true });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `getTelemetry thất bại trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }

    const stdout = res.stdout ?? "";
    const lines = stdout.split(/\r?\n/);
    let httpStatus = 0;
    let errorCode: string | undefined;
    const bodyLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith("__HTTP_STATUS__:")) {
        const raw = line.slice("__HTTP_STATUS__:".length).trim();
        httpStatus = Number(raw) || 0;
        continue;
      }
      if (line.startsWith("__ERROR__:")) {
        errorCode = line.slice("__ERROR__:".length).trim();
        continue;
      }
      bodyLines.push(line);
    }
    const bodyText = bodyLines.join("\n").trim();

    if (errorCode === "MISSING_CREDENTIALS") {
      throw new DomainError("INVALID_ARGUMENT", "Thiếu deviceUser/devicePass trong config.properties", {
        hint: "Cần một trong các key: deviceUser|device.user|device.username|smrsiot.deviceUser và devicePass|device.password|smrsiot.devicePass",
        details: { nodeId: node.id, configDir },
      });
    }
    if (errorCode === "SIGNIN_FAILED") {
      return {
        ok: false,
        nodeId: node.id,
        endpoint,
        httpStatus,
        deviceCount: 0,
        empty: true,
        devices: [],
        raw: { error: "SIGNIN_FAILED" },
      };
    }
    if (errorCode === "TOKEN_MISSING") {
      return {
        ok: false,
        nodeId: node.id,
        endpoint,
        httpStatus,
        deviceCount: 0,
        empty: true,
        devices: [],
        raw: { error: "TOKEN_MISSING" },
      };
    }

    let parsed: unknown = undefined;
    if (bodyText) {
      try {
        parsed = JSON.parse(bodyText);
      } catch {
        parsed = bodyText;
      }
    }

    const devices = normalizeTelemetryDevices(parsed);
    return {
      ok: httpStatus >= 200 && httpStatus < 300,
      nodeId: node.id,
      endpoint,
      httpStatus,
      deviceCount: devices.length,
      empty: devices.length === 0,
      devices,
      ...(typeof parsed !== "undefined" ? { raw: redactTelemetryRaw(parsed) } : {}),
    };
  }

  diagW1(node: ResolvedNode): DiagW1Result {
    const script = [
      "set -eu",
      "echo '__SECTION__:BUS'",
      "if [ -d /sys/bus/w1/devices ]; then echo PRESENT=1; ls -1 /sys/bus/w1/devices 2>/dev/null || true; else echo PRESENT=0; fi",
      "echo '__SECTION__:SLAVES'",
      "if [ -f /sys/bus/w1/devices/w1_bus_master1/w1_master_slaves ]; then cat /sys/bus/w1/devices/w1_bus_master1/w1_master_slaves 2>/dev/null || true; fi",
      "echo '__SECTION__:SLAVE_DATA'",
      "for f in /sys/bus/w1/devices/28-*/w1_slave; do if [ -f \"$f\" ]; then echo \"__DEV__:$f\"; cat \"$f\" 2>/dev/null || true; echo '__ENDDEV__'; fi; done",
      "echo '__SECTION__:DMESG'",
      "(dmesg 2>/dev/null | grep -i w1 | tail -n 30) || true",
      "echo '__SECTION__:DTO_FIRMWARE'",
      "if [ -f /boot/firmware/config.txt ]; then grep -n 'w1-gpio' /boot/firmware/config.txt 2>/dev/null || true; else echo '__MISSING__'; fi",
      "echo '__SECTION__:DTO_BOOT'",
      "if [ -f /boot/config.txt ]; then grep -n 'w1-gpio' /boot/config.txt 2>/dev/null || true; else echo '__MISSING__'; fi",
    ].join("\n");

    const transport = getTransportService().forNode(node);
    const res = transport.run(`sh -lc ${shQuote(script)}`, { check: false, capture: true });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `diagW1 thất bại trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }

    const sections = parseSections(res.stdout);
    const busLines = sections["BUS"] ?? [];
    const busPresent = busLines.some((l) => l.trim() === "PRESENT=1");
    const deviceEntries = busLines.map((l) => l.trim()).filter((l) => l && !l.startsWith("PRESENT="));

    const slaveData = sections["SLAVE_DATA"] ?? [];
    const validDevices: Array<{ id: string; crcOk: boolean; tempC: number | null }> = [];
    let currentDev: string | null = null;
    let currentBlock: string[] = [];
    const flushDev = (): void => {
      if (!currentDev) return;
      const idMatch = /\/(28-[^/]+)\/w1_slave/.exec(currentDev);
      const id = idMatch?.[1] ?? currentDev;
      const block = currentBlock.join("\n");
      const crcOk = /\bYES\b/.test(block);
      const tMatch = /\bt=(\-?\d+)\b/.exec(block);
      const tempC = tMatch ? Number(tMatch[1]) / 1000 : null;
      validDevices.push({ id, crcOk, tempC: Number.isFinite(tempC as number) ? tempC : null });
      currentDev = null;
      currentBlock = [];
    };
    for (const line of slaveData) {
      if (line.startsWith("__DEV__:")) {
        flushDev();
        currentDev = line.slice("__DEV__:".length).trim();
        continue;
      }
      if (line.startsWith("__ENDDEV__")) {
        flushDev();
        continue;
      }
      if (currentDev) currentBlock.push(line);
    }
    flushDev();

    const phantomDevices = deviceEntries.filter((name) => /^00-/.test(name));
    // also detect phantoms from slaves listing
    for (const line of sections["SLAVES"] ?? []) {
      const v = line.trim();
      if (/^00-/.test(v) && !phantomDevices.includes(v)) phantomDevices.push(v);
    }

    const firmwareLines = (sections["DTO_FIRMWARE"] ?? []).filter((l) => l.trim() && l.trim() !== "__MISSING__");
    const bootLines = (sections["DTO_BOOT"] ?? []).filter((l) => l.trim() && l.trim() !== "__MISSING__");
    let configPath: string | null = null;
    let enabled: boolean | null = null;
    const dtoLines: string[] = [];
    if ((sections["DTO_FIRMWARE"] ?? []).some((l) => l.trim() !== "__MISSING__")) {
      configPath = "/boot/firmware/config.txt";
      dtoLines.push(...firmwareLines);
      enabled = firmwareLines.some((l) => {
        const m = /^\s*\d+\s*:(.*)$/.exec(l);
        const content = (m ? (m[1] ?? "") : l).trim();
        return content.length > 0 && !content.startsWith("#") && /dtoverlay\s*=.*w1-gpio/.test(content);
      });
    } else if ((sections["DTO_BOOT"] ?? []).some((l) => l.trim() !== "__MISSING__")) {
      configPath = "/boot/config.txt";
      dtoLines.push(...bootLines);
      enabled = bootLines.some((l) => {
        const m = /^\s*\d+\s*:(.*)$/.exec(l);
        const content = (m ? (m[1] ?? "") : l).trim();
        return content.length > 0 && !content.startsWith("#") && /dtoverlay\s*=.*w1-gpio/.test(content);
      });
    }

    const dmesgTail = (sections["DMESG"] ?? []).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);

    const findings: string[] = [];
    if (!busPresent) findings.push("W1 bus không hiện diện (/sys/bus/w1/devices thiếu)");
    if (phantomDevices.length > 0) findings.push(`Phát hiện phantom device 00-*: ${phantomDevices.join(", ")}`);
    if (enabled === false) findings.push("Không thấy dtoverlay w1-gpio đang bật trong config boot");
    if (busPresent && validDevices.length === 0) findings.push("Bus hiện diện nhưng không có device 28-* hợp lệ");
    for (const dev of validDevices) {
      if (!dev.crcOk) findings.push(`Device ${dev.id} có CRC không OK`);
      if (dev.tempC === null) findings.push(`Device ${dev.id} không parse được nhiệt độ`);
    }

    return {
      nodeId: node.id,
      busPresent,
      dtoverlay: { configPath, enabled, lines: dtoLines },
      validDevices,
      phantomDevices,
      dmesgTail,
      findings,
    };
  }

  diagI2c(node: ResolvedNode, options: DiagI2cOptions = {}): DiagI2cResult {
    const bus = options.bus ?? 1;
    if (!Number.isInteger(bus) || bus < 0 || bus > 16) {
      throw new DomainError("INVALID_ARGUMENT", `bus I2C không hợp lệ: ${String(options.bus)}`, {
        hint: "bus phải là số nguyên trong [0,16]",
      });
    }
    const configDir = this.resolveConfigDir(node);
    const cfgPath = path.posix.join(configDir, "config.properties");
    const script = [
      "set -eu",
      "echo '__SECTION__:BUSES'",
      "ls -1 /dev/i2c-* 2>/dev/null || true",
      "echo '__SECTION__:DETECT'",
      `if command -v i2cdetect >/dev/null 2>&1; then echo '__AVAILABLE__:1'; i2cdetect -y ${bus} 2>/dev/null || true; else echo '__AVAILABLE__:0'; fi`,
      "echo '__SECTION__:CFG'",
      `if [ -f ${shQuote(cfgPath)} ]; then grep '^i2c\\.' ${shQuote(cfgPath)} 2>/dev/null || true; fi`,
      "echo '__SECTION__:JOURNAL'",
      "(journalctl --no-pager -n 200 2>/dev/null | grep -Ei 'SHT40|BH1750|SCD40|PM2\\.5|i2c' | tail -n 80) || true",
    ].join("\n");

    const transport = getTransportService().forNode(node);
    const res = transport.run(`sudo -n sh -lc ${shQuote(script)}`, { check: false, capture: true });
    if (res.status !== 0) {
      throw new DomainError("TRANSPORT_ERROR", `diagI2c thất bại trên ${node.id}`, {
        details: { status: res.status, stderr: res.stderr.trim() },
      });
    }

    const sections = parseSections(res.stdout);
    const buses = (sections["BUSES"] ?? []).map((l) => l.trim()).filter(Boolean);
    const detectLines = sections["DETECT"] ?? [];
    const i2cdetectAvailable = detectLines.some((l) => l.trim() === "__AVAILABLE__:1");
    const detectedAddresses: string[] = [];
    const kernelBoundAddresses: string[] = [];
    for (const line of detectLines) {
      if (line.startsWith("__AVAILABLE__:")) continue;
      // lines like: "20: -- -- -- -- -- -- -- -- -- -- -- -- -- -- -- --"
      const m = /^[0-9a-f]{2}:\s*(.*)$/i.exec(line.trim());
      if (!m) continue;
      const rowPrefix = line.trim().slice(0, 2);
      const parts = m[1]!.trim().split(/\s+/).filter(Boolean);
      for (let i = 0; i < parts.length; i++) {
        const tok = parts[i]!;
        if (tok === "--") continue;
        const base = parseInt(rowPrefix, 16);
        const full = base + i;
        const fullAddr = `0x${full.toString(16).padStart(2, "0")}`;
        if (tok === "UU") {
          if (!kernelBoundAddresses.includes(fullAddr)) kernelBoundAddresses.push(fullAddr);
        } else if (/^[0-9a-f]{2}$/i.test(tok)) {
          if (!detectedAddresses.includes(fullAddr)) detectedAddresses.push(fullAddr);
        }
      }
    }

    const configEntries = parseAndRedactProperties((sections["CFG"] ?? []).join("\n"));
    // keep only i2c.* keys (parseAndRedactProperties already returns key-values)
    const filteredCfg: Record<string, string> = {};
    for (const [k, v] of Object.entries(configEntries)) {
      if (k.startsWith("i2c.")) filteredCfg[k] = v;
    }

    const journalTail = (sections["JOURNAL"] ?? []).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);

    return {
      nodeId: node.id,
      bus,
      buses,
      i2cdetectAvailable,
      detectedAddresses,
      kernelBoundAddresses,
      configEntries: filteredCfg,
      journalTail,
    };
  }

  pullConfig(node: ResolvedNode, options: PullConfigOptions = {}): PullConfigResult {
    const files = normalizeAllowedFiles(options.files);
    const configService = getConfigService();
    const nodesDir = path.resolve(configService.nodesDir);
    const destDir = path.resolve(nodesDir, node.cluster, "files", node.id);
    const nodesDirPrefix = nodesDir.endsWith(path.sep) ? nodesDir : nodesDir + path.sep;
    if (!destDir.startsWith(nodesDirPrefix)) {
      throw new DomainError("INVALID_ARGUMENT", "Đường dẫn đích pullConfig nằm ngoài nodesDir", {
        details: { destDir, nodesDir },
      });
    }

    const configDir = this.resolveConfigDir(node);
    const planned: PullConfigFileResult[] = [];
    for (const name of files) {
      const localPath = path.resolve(destDir, name);
      if (!localPath.startsWith(destDir + path.sep)) {
        throw new DomainError("INVALID_ARGUMENT", `Đường dẫn local không an toàn: ${name}`, {
          details: { localPath, destDir },
        });
      }
      const remotePath = path.posix.join(configDir, name);
      planned.push({ name, remotePath, localPath, bytes: 0, existed: false });
    }

    if (options.dryRun) {
      return { ok: true, dryRun: true, nodeId: node.id, destDir, files: planned };
    }

    const transport = getTransportService().forNode(node);
    const results: PullConfigFileResult[] = [];
    for (const item of planned) {
      const buf = transport.runBuffer(`sudo -n cat ${shQuote(item.remotePath)}`, true);
      try {
        fs.mkdirSync(destDir, { recursive: true });
        let existed = false;
        try {
          fs.accessSync(item.localPath);
          existed = true;
        } catch {
          existed = false;
        }
        fs.writeFileSync(item.localPath, buf, { mode: 0o600 });
        try {
          fs.chmodSync(item.localPath, 0o600);
        } catch {
          // best effort; writeFileSync mode already applied on create
        }
        results.push({ ...item, bytes: buf.byteLength, existed });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code === "EACCES" || code === "EROFS") {
          throw new DomainError(
            "TRANSPORT_ERROR",
            `Không ghi được file local ${item.localPath}: ${code}`,
            {
              hint: code === "EROFS"
                ? "Filesystem đang read-only. Chọn workspace/nodesDir có thể ghi hoặc chạy ở môi trường có quyền ghi."
                : "Không có quyền ghi đường dẫn đích. Kiểm tra quyền thư mục nodesDir.",
              details: { code, localPath: item.localPath },
            },
          );
        }
        throw err;
      }
    }

    return { ok: true, dryRun: false, nodeId: node.id, destDir, files: results };
  }

  async pushConfig(node: ResolvedNode, options: PushConfigOptions = {}): Promise<PushConfigResult> {
    const files = normalizeAllowedFiles(options.files);
    const context = this.resolveContext(node);
    assertWritableOrDryRun(node, options, "pushConfig SMRSIOT");

    const configService = getConfigService();
    const nodesDir = path.resolve(configService.nodesDir);
    const configDir = this.resolveConfigDir(node);

    const resolvedFiles = files.map((name) => {
      const deployEntry = (node.deploy.config ?? []).find((c) => {
        const src = c.source.replace(/\\/g, "/");
        return src.endsWith(`/${name}`) || path.posix.basename(src) === name;
      });
      const localPath = deployEntry
        ? configService.resolvePath(deployEntry.source)
        : path.resolve(nodesDir, node.cluster, "files", node.id, name);
      const remotePath = path.posix.join(configDir, name);
      return { name, localPath, remotePath, deployEntry };
    });

    if (options.dryRun) {
      return {
        ok: true,
        dryRun: true,
        nodeId: node.id,
        context,
        files: resolvedFiles.map((f) => {
          let bytes = 0;
          try { bytes = fs.statSync(f.localPath).size; } catch { bytes = 0; }
          return { name: f.name, localPath: f.localPath, remotePath: f.remotePath, bytes };
        }),
        restarted: false,
      };
    }

    // Validate local files exist before touching remote
    for (const f of resolvedFiles) {
      if (!fs.existsSync(f.localPath)) {
        throw new DomainError("INVALID_ARGUMENT", `File local không tồn tại: ${f.localPath}`, {
          hint: "Dùng pullConfig hoặc tạo file trong config/nodes/<cluster>/files/<node>/ trước.",
        });
      }
    }

    const transport = getTransportService().forNode(node);
    const stamp = timestamp();
    const backupDir = path.posix.join(node.deploy.backupDir, stamp, "smrsiot-config");
    const results: PushConfigFileResult[] = [];

    for (const f of resolvedFiles) {
      const bytes = fs.statSync(f.localPath).size;
      const tmp = `/tmp/genesistech-smrsiot-${process.pid}-${Date.now()}-${f.name}`;
      transport.uploadFile(f.localPath, tmp);
      const owner = f.deployEntry?.owner ?? node.tomcat.user;
      const group = f.deployEntry?.group ?? node.tomcat.group;
      const mode = f.deployEntry?.mode ?? "0640";
      const remote = f.remotePath;
      const backupPath = path.posix.join(backupDir, f.name);
      const script = [
        "set -eu",
        `sudo -n mkdir -p ${shQuote(path.posix.dirname(remote))} ${shQuote(backupDir)}`,
        `if sudo -n test -f ${shQuote(remote)}; then sudo -n cp -a ${shQuote(remote)} ${shQuote(backupPath)}; fi`,
        `sudo -n cp ${shQuote(tmp)} ${shQuote(remote)}`,
        `sudo -n chown ${shQuote(`${owner}:${group}`)} ${shQuote(remote)}`,
        `sudo -n chmod ${shQuote(mode)} ${shQuote(remote)}`,
        `rm -f ${shQuote(tmp)}`,
      ].join("\n");
      const res = transport.run(`sh -lc ${shQuote(script)}`, { check: false, capture: true });
      if (res.status !== 0) {
        throw new DomainError("TRANSPORT_ERROR", `pushConfig thất bại cho ${f.name} trên ${node.id}`, {
          details: { status: res.status, stderr: res.stderr.trim(), stdout: res.stdout.trim() },
        });
      }
      results.push({ name: f.name, localPath: f.localPath, remotePath: remote, bytes, backupPath });
    }

    let restarted = false;
    let ready: unknown = undefined;
    if (!options.noRestart) {
      const ctl = await runtimeService.controlService(node, "restart", {
        allowWrite: true,
        timeoutSeconds: options.timeoutSeconds ?? 180,
      });
      restarted = true;
      ready = { active: ctl.active, probes: ctl.probes };
    }

    return { ok: true, dryRun: false, nodeId: node.id, context, files: results, restarted, backupDir, ...(ready ? { ready } : {}) };
  }
}

export const smrsiotService = new SmrsiotService();
