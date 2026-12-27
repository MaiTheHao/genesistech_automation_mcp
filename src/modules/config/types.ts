export type AccessMode = "ro" | "rw";
export type LogEngine = "log4j2" | "logback" | "unknown";
export type ConnectionType = "local" | "ssh";

export interface LocalConnectionConfig {
  type: "local";
  sudoPasswordEnv?: string;
  sudoPassword?: string;
}

export interface PasswordAuth {
  method: "password";
  passwordEnv?: string;
  password?: string;
}

export interface KeyAuth {
  method: "key";
  privateKeyPath?: string;
}

export type SshAuth = PasswordAuth | KeyAuth;

export interface SshConnectionConfig {
  type: "ssh";
  host: string;
  port: number;
  user: string;
  auth: SshAuth;
  connectTimeoutSeconds?: number;
  sudoPasswordEnv?: string;
  sudoPassword?: string;
}

export type ConnectionConfig = LocalConnectionConfig | SshConnectionConfig;

export interface TomcatConfig {
  service: string;
  catalinaHome: string;
  catalinaBase: string;
  webapps: string;
  configDir: string;
  contextXmlPath?: string;
  contextConfigDir?: string;
  logsDir: string;
  httpPort: number;
  user: string;
  group: string;
  sudoMode: "password" | "nopasswd";
}

export interface AppConfig {
  name: string;
  role?: string;
  context: string;
  war?: string;
  configDir?: string;
  logSystem?: LogEngine;
  logLevelsSupported?: boolean;
  reason?: string;
}

export interface BuildConfig {
  type: "none" | "maven";
  projectDir?: string;
  skipTestsArgs?: string[];
  verifyArgs?: string[];
  requiredJavaMajor?: number;
}

export interface ConfigFileConfig {
  source: string;
  target: string;
  owner: string;
  group: string;
  mode: string;
}

export interface DeployConfig {
  primaryApp?: string;
  war: string;
  context: string;
  build: BuildConfig;
  config: ConfigFileConfig[];
  backupDir: string;
}

export interface LoggingConfig {
  engine: LogEngine;
  runtimeConfigurable: boolean;
  appName?: string;
  dropIn?: string;
  readWritePaths?: string[];
  keys?: string[];
  presetDefault?: "dev" | "staging" | "prod";
  files?: string[];
  reason?: string;
}

export interface ProbeConfig {
  path: string;
  accept: number[];
}

export interface SmrcIntegrationConfig {
  dbHostEnv?: string;
  dbPortEnv?: string;
  dbNameEnv?: string;
  dbUserEnv?: string;
  dbPasswordEnv?: string;
  apiBasePath?: string;
  apiUserEnv?: string;
  apiPasswordEnv?: string;
  apiTokenEnv?: string;
}

export interface NodeConfig {
  apiVersion: "genesistech.node/v2";
  id: string;
  role: string;
  description?: string;
  access: AccessMode;
  connection: ConnectionConfig;
  tomcat: TomcatConfig;
  apps: AppConfig[];
  deploy: DeployConfig;
  logging: LoggingConfig;
  probes: ProbeConfig[];
  smrc?: SmrcIntegrationConfig;
  metadata?: Record<string, unknown>;
}

export interface ClusterConfig {
  apiVersion: "genesistech.cluster/v1";
  id: string;
  description?: string;
  defaults?: Record<string, unknown>;
}

export interface NodeSecrets {
  authPassword?: string;
  sudoPassword?: string;
}

export interface NodeSecretsInfo {
  authEnv?: string;
  authResolved: boolean;
  sudoEnv?: string;
  sudoResolved: boolean;
  privateKeyPath?: string;
}

export interface ResolvedNode extends NodeConfig {
  cluster: string;
  configPath: string;
  warPath: string;
  selectors: { id: string; qualified: string };
  secrets: NodeSecrets;
  secretsInfo: NodeSecretsInfo;
}

export interface PublicConnection {
  type: ConnectionType;
  host?: string;
  port?: number;
  user?: string;
  authMethod?: "password" | "key";
  passwordEnv?: string;
  privateKeyPath?: string;
  connectTimeoutSeconds?: number;
  sudoMode: "password" | "nopasswd";
  sudoPasswordEnv?: string;
}

export interface PublicNode {
  cluster: string;
  id: string;
  selector: string;
  configPath: string;
  role: string;
  description?: string;
  access: AccessMode;
  connection: PublicConnection;
  tomcat: TomcatConfig;
  apps: AppConfig[];
  deploy: Omit<DeployConfig, "config"> & {
    warPath: string;
    config: Array<ConfigFileConfig & { sourcePath: string }>;
  };
  logging: LoggingConfig;
  probes: ProbeConfig[];
  metadata?: Record<string, unknown>;
  secrets: NodeSecretsInfo;
}

export interface ValidationIssue {
  file: string;
  message: string;
}

export interface ConfigValidationResult {
  ok: boolean;
  errors: ValidationIssue[];
  clusters: number;
  nodes: number;
}

export interface ConfigServiceOptions {
  root?: string;
  env?: Record<string, string>;
}
