import { isRecord } from "./merge.ts";
import type {
  AccessMode,
  AppConfig,
  BuildConfig,
  ClusterConfig,
  ConfigFileConfig,
  ConnectionConfig,
  DeployConfig,
  LogEngine,
  LoggingConfig,
  NodeConfig,
  ProbeConfig,
  SmrcIntegrationConfig,
  TomcatConfig,
} from "./types.ts";

export interface Validated<T> {
  value?: T;
  errors: string[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const LOG_ENGINES: readonly LogEngine[] = ["log4j2", "logback", "unknown"];
const NODE_KEYS = [
  "apiVersion",
  "id",
  "role",
  "description",
  "access",
  "connection",
  "tomcat",
  "apps",
  "deploy",
  "logging",
  "probes",
  "smrc",
  "metadata",
] as const;

function checkAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  errors: string[],
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) errors.push(`${where}: field không hỗ trợ "${key}"`);
  }
}

function reqString(
  obj: Record<string, unknown>,
  key: string,
  where: string,
  errors: string[],
): string | undefined {
  const value = obj[key];
  if (typeof value !== "string" || !value.trim()) {
    errors.push(`${where}: thiếu hoặc sai kiểu string cho "${key}"`);
    return undefined;
  }
  return value.trim();
}

function optString(
  obj: Record<string, unknown>,
  key: string,
  where: string,
  errors: string[],
): string | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    errors.push(`${where}: "${key}" phải là string`);
    return undefined;
  }
  return value.trim() || undefined;
}

function reqBool(
  obj: Record<string, unknown>,
  key: string,
  where: string,
  errors: string[],
): boolean | undefined {
  const value = obj[key];
  if (typeof value !== "boolean") {
    errors.push(`${where}: thiếu hoặc sai kiểu boolean cho "${key}"`);
    return undefined;
  }
  return value;
}

function optInt(
  obj: Record<string, unknown>,
  key: string,
  where: string,
  errors: string[],
  min: number,
  max: number,
): number | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    errors.push(`${where}: "${key}" phải là số nguyên trong [${min}, ${max}]`);
    return undefined;
  }
  return value;
}

function reqInt(
  obj: Record<string, unknown>,
  key: string,
  where: string,
  errors: string[],
  min: number,
  max: number,
): number | undefined {
  const value = optInt(obj, key, where, errors, min, max);
  if (value === undefined && (obj[key] === undefined || obj[key] === null)) {
    errors.push(`${where}: thiếu "${key}"`);
  }
  return value;
}

function optStringArray(
  obj: Record<string, unknown>,
  key: string,
  where: string,
  errors: string[],
): string[] | undefined {
  const value = obj[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    errors.push(`${where}: "${key}" phải là string[]`);
    return undefined;
  }
  return (value as string[]).map((item) => item.trim()).filter(Boolean);
}

function validateCluster(raw: unknown, file: string, expectedId: string): Validated<ClusterConfig> {
  const errors: string[] = [];
  if (!isRecord(raw)) return { errors: ["phải là JSON object"] };
  checkAllowedKeys(raw, ["apiVersion", "id", "description", "defaults"], "", errors);
  if (raw.apiVersion !== "genesistech.cluster/v1") errors.push('apiVersion phải là "genesistech.cluster/v1"');
  const id = reqString(raw, "id", "", errors);
  if (id) {
    if (!ID_PATTERN.test(id)) errors.push(`id "${id}" sai pattern ${ID_PATTERN.source}`);
    if (id !== expectedId) errors.push(`id "${id}" phải trùng tên file "${expectedId}"`);
  }
  const description = optString(raw, "description", "", errors);
  let defaults: Record<string, unknown> | undefined;
  if (raw.defaults !== undefined) {
    if (!isRecord(raw.defaults)) errors.push('"defaults" phải là object');
    else defaults = raw.defaults;
  }
  if (errors.length > 0 || !id) return { errors };
  const value: ClusterConfig = { apiVersion: "genesistech.cluster/v1", id };
  if (description) value.description = description;
  if (defaults) value.defaults = defaults;
  return { value, errors };
}

function validateConnection(raw: unknown, where: string, errors: string[]): ConnectionConfig | undefined {
  if (!isRecord(raw)) {
    errors.push(`${where}: thiếu object connection`);
    return undefined;
  }
  const type = raw.type;
  if (type === "local") {
    checkAllowedKeys(raw, ["type", "sudoPasswordEnv", "sudoPassword"], where, errors);
    const sudoPasswordEnv = optString(raw, "sudoPasswordEnv", where, errors);
    const sudoPassword = optString(raw, "sudoPassword", where, errors);
    const out: ConnectionConfig = { type: "local" };
    if (sudoPasswordEnv) out.sudoPasswordEnv = sudoPasswordEnv;
    if (sudoPassword) out.sudoPassword = sudoPassword;
    return out;
  }
  if (type === "ssh") {
    checkAllowedKeys(
      raw,
      ["type", "host", "port", "user", "auth", "connectTimeoutSeconds", "sudoPasswordEnv", "sudoPassword"],
      where,
      errors,
    );
    const host = reqString(raw, "host", where, errors);
    const user = reqString(raw, "user", where, errors);
    const port = optInt(raw, "port", where, errors, 1, 65535) ?? 22;
    const connectTimeoutSeconds = optInt(raw, "connectTimeoutSeconds", where, errors, 1, 3600);
    const sudoPasswordEnv = optString(raw, "sudoPasswordEnv", where, errors);
    const sudoPassword = optString(raw, "sudoPassword", where, errors);
    const authRaw = raw.auth;
    if (!isRecord(authRaw)) {
      errors.push(`${where}.auth: thiếu object auth (method="password" hoặc "key")`);
      return undefined;
    }
    const method = authRaw.method;
    if (method === "password") {
      checkAllowedKeys(authRaw, ["method", "passwordEnv", "password"], `${where}.auth`, errors);
      const passwordEnv = optString(authRaw, "passwordEnv", `${where}.auth`, errors);
      const password = optString(authRaw, "password", `${where}.auth`, errors);
      if (!passwordEnv && !password) {
        errors.push(`${where}.auth: method="password" cần "passwordEnv" (khuyến nghị) hoặc "password"`);
      }
      if (!host || !user) return undefined;
      const out: ConnectionConfig = {
        type: "ssh",
        host,
        port,
        user,
        auth: {
          method: "password",
          ...(passwordEnv ? { passwordEnv } : {}),
          ...(password ? { password } : {}),
        },
      };
      if (connectTimeoutSeconds !== undefined) out.connectTimeoutSeconds = connectTimeoutSeconds;
      if (sudoPasswordEnv) out.sudoPasswordEnv = sudoPasswordEnv;
      if (sudoPassword) out.sudoPassword = sudoPassword;
      return out;
    }
    if (method === "key") {
      checkAllowedKeys(authRaw, ["method", "privateKeyPath"], `${where}.auth`, errors);
      const privateKeyPath = optString(authRaw, "privateKeyPath", `${where}.auth`, errors);
      if (!host || !user) return undefined;
      const out: ConnectionConfig = {
        type: "ssh",
        host,
        port,
        user,
        auth: { method: "key", ...(privateKeyPath ? { privateKeyPath } : {}) },
      };
      if (connectTimeoutSeconds !== undefined) out.connectTimeoutSeconds = connectTimeoutSeconds;
      if (sudoPasswordEnv) out.sudoPasswordEnv = sudoPasswordEnv;
      if (sudoPassword) out.sudoPassword = sudoPassword;
      return out;
    }
    errors.push(`${where}.auth.method phải là "password" hoặc "key"`);
    return undefined;
  }
  errors.push(`${where}.type phải là "local" hoặc "ssh"`);
  return undefined;
}

function validateTomcat(raw: unknown, where: string, errors: string[]): TomcatConfig | undefined {
  if (!isRecord(raw)) {
    errors.push(`${where}: thiếu object tomcat`);
    return undefined;
  }
  checkAllowedKeys(
    raw,
    [
      "service",
      "catalinaHome",
      "catalinaBase",
      "webapps",
      "configDir",
      "contextXmlPath",
      "contextConfigDir",
      "logsDir",
      "httpPort",
      "user",
      "group",
      "sudoMode",
    ],
    where,
    errors,
  );
  const service = reqString(raw, "service", where, errors);
  const catalinaHome = reqString(raw, "catalinaHome", where, errors);
  const catalinaBase = reqString(raw, "catalinaBase", where, errors);
  const webapps = reqString(raw, "webapps", where, errors);
  const configDir = reqString(raw, "configDir", where, errors);
  const contextXmlPath = optString(raw, "contextXmlPath", where, errors);
  const contextConfigDir = optString(raw, "contextConfigDir", where, errors);
  const logsDir = reqString(raw, "logsDir", where, errors);
  const httpPort = reqInt(raw, "httpPort", where, errors, 1, 65535);
  const user = optString(raw, "user", where, errors) ?? "tomcat";
  const group = optString(raw, "group", where, errors) ?? "tomcat";
  const sudoModeRaw = raw.sudoMode;
  let sudoMode: "password" | "nopasswd" = "password";
  if (sudoModeRaw !== undefined) {
    if (sudoModeRaw === "password" || sudoModeRaw === "nopasswd") sudoMode = sudoModeRaw;
    else errors.push(`${where}.sudoMode phải là "password" hoặc "nopasswd"`);
  }
  if (!service || !catalinaHome || !catalinaBase || !webapps || !configDir || !logsDir || httpPort === undefined) {
    return undefined;
  }
  const out: TomcatConfig = { service, catalinaHome, catalinaBase, webapps, configDir, logsDir, httpPort, user, group, sudoMode };
  if (contextXmlPath) out.contextXmlPath = contextXmlPath;
  if (contextConfigDir) out.contextConfigDir = contextConfigDir;
  return out;
}

function validateApps(raw: unknown, where: string, errors: string[]): AppConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where}.apps phải là array`);
    return [];
  }
  const apps: AppConfig[] = [];
  for (const [index, entry] of raw.entries()) {
    const at = `${where}.apps[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} phải là object`);
      continue;
    }
    checkAllowedKeys(entry, ["name", "role", "context", "war", "configDir", "logSystem", "logLevelsSupported", "reason"], at, errors);
    const name = reqString(entry, "name", at, errors);
    const context = reqString(entry, "context", at, errors);
    const role = optString(entry, "role", at, errors);
    const war = optString(entry, "war", at, errors);
    const configDir = optString(entry, "configDir", at, errors);
    const reason = optString(entry, "reason", at, errors);
    let logSystem: LogEngine | undefined;
    if (entry.logSystem !== undefined) {
      if (typeof entry.logSystem === "string" && LOG_ENGINES.includes(entry.logSystem as LogEngine)) {
        logSystem = entry.logSystem as LogEngine;
      } else {
        errors.push(`${at}.logSystem phải là một trong ${LOG_ENGINES.join("|")}`);
      }
    }
    let logLevelsSupported: boolean | undefined;
    if (entry.logLevelsSupported !== undefined) {
      if (typeof entry.logLevelsSupported === "boolean") logLevelsSupported = entry.logLevelsSupported;
      else errors.push(`${at}.logLevelsSupported phải là boolean`);
    }
    if (!name || !context) continue;
    const app: AppConfig = { name, context };
    if (role) app.role = role;
    if (war) app.war = war;
    if (configDir) app.configDir = configDir;
    if (logSystem) app.logSystem = logSystem;
    if (logLevelsSupported !== undefined) app.logLevelsSupported = logLevelsSupported;
    if (reason) app.reason = reason;
    apps.push(app);
  }
  return apps;
}

function validateBuild(raw: unknown, where: string, errors: string[]): BuildConfig | undefined {
  if (raw === undefined || raw === null) return { type: "none" };
  if (!isRecord(raw)) {
    errors.push(`${where}.build phải là object`);
    return undefined;
  }
  const type = raw.type;
  if (type === "none") {
    checkAllowedKeys(raw, ["type"], `${where}.build`, errors);
    return { type: "none" };
  }
  if (type === "maven") {
    checkAllowedKeys(
      raw,
      ["type", "projectDir", "skipTestsArgs", "verifyArgs", "requiredJavaMajor"],
      `${where}.build`,
      errors,
    );
    const projectDir = reqString(raw, "projectDir", `${where}.build`, errors);
    const skipTestsArgs = optStringArray(raw, "skipTestsArgs", `${where}.build`, errors);
    const verifyArgs = optStringArray(raw, "verifyArgs", `${where}.build`, errors);
    const requiredJavaMajor = optInt(raw, "requiredJavaMajor", `${where}.build`, errors, 8, 99);
    if (!projectDir) return undefined;
    const build: BuildConfig = { type: "maven", projectDir };
    if (skipTestsArgs) build.skipTestsArgs = skipTestsArgs;
    if (verifyArgs) build.verifyArgs = verifyArgs;
    if (requiredJavaMajor !== undefined) build.requiredJavaMajor = requiredJavaMajor;
    return build;
  }
  errors.push(`${where}.build.type phải là "none" hoặc "maven"`);
  return undefined;
}

function validateConfigFiles(raw: unknown, where: string, errors: string[]): ConfigFileConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where}.deploy.config phải là array`);
    return [];
  }
  const files: ConfigFileConfig[] = [];
  for (const [index, entry] of raw.entries()) {
    const at = `${where}.deploy.config[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} phải là object`);
      continue;
    }
    checkAllowedKeys(entry, ["source", "target", "owner", "group", "mode"], at, errors);
    const source = reqString(entry, "source", at, errors);
    const target = reqString(entry, "target", at, errors);
    const owner = optString(entry, "owner", at, errors) ?? "tomcat";
    const group = optString(entry, "group", at, errors) ?? "tomcat";
    const mode = optString(entry, "mode", at, errors) ?? "0640";
    if (!source || !target) continue;
    files.push({ source, target, owner, group, mode });
  }
  return files;
}

function validateDeploy(raw: unknown, where: string, errors: string[]): DeployConfig | undefined {
  if (!isRecord(raw)) {
    errors.push(`${where}: thiếu object deploy`);
    return undefined;
  }
  checkAllowedKeys(raw, ["primaryApp", "war", "context", "build", "config", "backupDir"], `${where}.deploy`, errors);
  const primaryApp = optString(raw, "primaryApp", `${where}.deploy`, errors);
  const war = reqString(raw, "war", `${where}.deploy`, errors);
  const context = optString(raw, "context", `${where}.deploy`, errors) ?? "ROOT";
  const backupDir = optString(raw, "backupDir", `${where}.deploy`, errors) ?? "/var/backups/genesistech-deploy";
  const build = validateBuild(raw.build, where, errors);
  const config = validateConfigFiles(raw.config, where, errors);
  if (!war || !build) return undefined;
  const deploy: DeployConfig = { war, context, build, config, backupDir };
  if (primaryApp) deploy.primaryApp = primaryApp;
  return deploy;
}

function validateLogging(raw: unknown, where: string, errors: string[]): LoggingConfig | undefined {
  if (!isRecord(raw)) {
    errors.push(`${where}: thiếu object logging`);
    return undefined;
  }
  checkAllowedKeys(
    raw,
    ["engine", "runtimeConfigurable", "appName", "dropIn", "readWritePaths", "keys", "presetDefault", "files", "reason"],
    `${where}.logging`,
    errors,
  );
  const engineRaw = raw.engine;
  let engine: LogEngine | undefined;
  if (typeof engineRaw === "string" && LOG_ENGINES.includes(engineRaw as LogEngine)) engine = engineRaw as LogEngine;
  else errors.push(`${where}.logging.engine phải là một trong ${LOG_ENGINES.join("|")}`);
  const runtimeConfigurable = reqBool(raw, "runtimeConfigurable", `${where}.logging`, errors);
  const appName = optString(raw, "appName", `${where}.logging`, errors);
  const dropIn = optString(raw, "dropIn", `${where}.logging`, errors);
  const readWritePaths = optStringArray(raw, "readWritePaths", `${where}.logging`, errors);
  const keys = optStringArray(raw, "keys", `${where}.logging`, errors);
  const files = optStringArray(raw, "files", `${where}.logging`, errors);
  const reason = optString(raw, "reason", `${where}.logging`, errors);
  let presetDefault: "dev" | "staging" | "prod" | undefined;
  if (raw.presetDefault !== undefined) {
    if (raw.presetDefault === "dev" || raw.presetDefault === "staging" || raw.presetDefault === "prod") {
      presetDefault = raw.presetDefault;
    } else {
      errors.push(`${where}.logging.presetDefault phải là "dev"|"staging"|"prod"`);
    }
  }
  if (!engine || runtimeConfigurable === undefined) return undefined;
  if (runtimeConfigurable && (!dropIn || !keys || keys.length === 0)) {
    errors.push(`${where}.logging: runtimeConfigurable=true cần "dropIn" và "keys" không rỗng`);
  }
  const logging: LoggingConfig = { engine, runtimeConfigurable };
  if (appName) logging.appName = appName;
  if (dropIn) logging.dropIn = dropIn;
  if (readWritePaths) logging.readWritePaths = readWritePaths;
  if (keys) logging.keys = keys;
  if (files) logging.files = files;
  if (reason) logging.reason = reason;
  if (presetDefault) logging.presetDefault = presetDefault;
  return logging;
}

function validateProbes(raw: unknown, where: string, errors: string[]): ProbeConfig[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    errors.push(`${where}.probes phải là array`);
    return [];
  }
  const probes: ProbeConfig[] = [];
  for (const [index, entry] of raw.entries()) {
    const at = `${where}.probes[${index}]`;
    if (!isRecord(entry)) {
      errors.push(`${at} phải là object`);
      continue;
    }
    checkAllowedKeys(entry, ["path", "accept"], at, errors);
    const probePath = reqString(entry, "path", at, errors);
    let accept: number[] = [200];
    if (entry.accept !== undefined) {
      if (!Array.isArray(entry.accept) || entry.accept.some((code) => typeof code !== "number" || !Number.isInteger(code))) {
        errors.push(`${at}.accept phải là number[]`);
      } else {
        accept = entry.accept as number[];
      }
    }
    if (!probePath) continue;
    probes.push({ path: probePath, accept });
  }
  return probes;
}

function validateSmrc(raw: unknown, where: string, errors: string[]): SmrcIntegrationConfig | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    errors.push(`${where}.smrc phải là object`);
    return undefined;
  }
  const allowed = [
    "dbHostEnv",
    "dbPortEnv",
    "dbNameEnv",
    "dbUserEnv",
    "dbPasswordEnv",
    "apiBasePath",
    "apiUserEnv",
    "apiPasswordEnv",
    "apiTokenEnv",
  ] as const;
  checkAllowedKeys(raw, allowed, `${where}.smrc`, errors);
  const out: SmrcIntegrationConfig = {};
  for (const key of allowed) {
    const val = optString(raw, key, `${where}.smrc`, errors);
    if (val) out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function validateClusterRaw(raw: unknown, file: string, expectedId: string): Validated<ClusterConfig> {
  return validateCluster(raw, file, expectedId);
}

export function validateNodeBase(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    errors.push("phải là JSON object");
    return errors;
  }
  if (raw.apiVersion !== "genesistech.node/v2") errors.push('apiVersion phải là "genesistech.node/v2"');
  if (typeof raw.id !== "string" || !ID_PATTERN.test(raw.id)) {
    errors.push(`"id" phải là string khớp ${ID_PATTERN.source}`);
  }
  return errors;
}

export function validateMergedNode(raw: unknown, file: string): Validated<NodeConfig> {
  const errors: string[] = [];
  if (!isRecord(raw)) return { errors: ["phải là JSON object"] };
  checkAllowedKeys(raw, NODE_KEYS, "", errors);
  if (raw.apiVersion !== "genesistech.node/v2") errors.push('apiVersion phải là "genesistech.node/v2"');
  const id = reqString(raw, "id", "", errors);
  if (id && !ID_PATTERN.test(id)) errors.push(`id "${id}" sai pattern ${ID_PATTERN.source}`);
  const role = reqString(raw, "role", "", errors);
  const description = optString(raw, "description", "", errors);
  let access: AccessMode | undefined;
  if (raw.access === undefined) access = "rw";
  else if (raw.access === "ro" || raw.access === "rw") access = raw.access;
  else errors.push('"access" phải là "ro" hoặc "rw"');

  const connection = validateConnection(raw.connection, "connection", errors);
  const tomcat = validateTomcat(raw.tomcat, "tomcat", errors);
  const apps = validateApps(raw.apps, "", errors);
  const deploy = validateDeploy(raw.deploy, "", errors);
  const logging = validateLogging(raw.logging, "", errors);
  const probes = validateProbes(raw.probes, "", errors);
  const smrc = validateSmrc(raw.smrc, "", errors);
  let metadata: Record<string, unknown> | undefined;
  if (raw.metadata !== undefined) {
    if (isRecord(raw.metadata)) metadata = raw.metadata;
    else errors.push('"metadata" phải là object');
  }

  if (connection && tomcat && tomcat.sudoMode === "password") {
    const hasSudoSecret = Boolean(connection.sudoPassword || connection.sudoPasswordEnv);
    if (connection.type === "local" && !hasSudoSecret) {
      errors.push('connection local + tomcat.sudoMode="password" cần "sudoPasswordEnv" (hoặc đổi sudoMode="nopasswd")');
    }
    if (connection.type === "ssh" && connection.auth.method === "key" && !hasSudoSecret) {
      errors.push('ssh key auth + tomcat.sudoMode="password" cần "sudoPasswordEnv" (hoặc đổi sudoMode="nopasswd")');
    }
  }

  if (errors.length > 0 || !id || !role || !access || !connection || !tomcat || !deploy || !logging) {
    return { errors };
  }
  const value: NodeConfig = {
    apiVersion: "genesistech.node/v2",
    id,
    role,
    access,
    connection,
    tomcat,
    apps,
    deploy,
    logging,
    probes,
  };
  if (description) value.description = description;
  if (smrc) value.smrc = smrc;
  if (metadata) value.metadata = metadata;
  return { value, errors };
}
