export {
  REDACTED,
  isSensitiveKey,
  parseAndRedactProperties,
  redactJsonSecrets,
  redactXmlAttributes,
  escapeXmlAttr,
  redactTextSecrets,
} from "./redaction.ts";

export {
  SmrsiotService,
  smrsiotService,
} from "./smrsiot.ts";
export type {
  GetConfigOptions,
  SmrsiotConfigFile,
  GetConfigResult,
  DeviceSummary,
  GetDevicesOptions,
  GetDevicesResult,
  GetTelemetryOptions,
  TelemetryDevice,
  GetTelemetryResult,
  DiagW1Result,
  DiagI2cOptions,
  DiagI2cResult,
  PullConfigOptions,
  PullConfigFileResult,
  PullConfigResult,
  PushConfigOptions,
  PushConfigFileResult,
  PushConfigResult,
} from "./smrsiot.ts";

export {
  SmrcService,
  smrcService,
} from "./smrc.ts";
export type {
  TelemetrySourceStatus,
  GetTelemetryStatusOptions,
  GetTelemetryStatusResult,
  GetContextConfigOptions,
  ContextParam,
  GetContextConfigResult,
  SetContextConfigOptions,
  SetContextConfigChange,
  SetContextConfigResult,
  RateLimitProbeOptions,
  RateLimitProbeResult,
} from "./smrc.ts";

export {
  SmrsiotPreflightService,
  smrsiotPreflightService,
} from "./preflight.ts";
export type {
  PreflightIssue,
  PreflightOptions,
  PreflightResult,
} from "./preflight.ts";

export {
  SmrcDbService,
  smrcDbService,
  validateReadOnlySql,
} from "./smrc-db.ts";
export type {
  DbQueryOptions,
  DbQueryResult,
  TelemetryMetricsOptions,
  TelemetryMetricRow,
  TelemetryMetricsResult,
} from "./smrc-db.ts";

export {
  SmrcAdminService,
  smrcAdminService,
} from "./smrc-admin.ts";
export type {
  SmrcApiResult,
  UpsertRoomOptions,
  HardwareConfigFilter,
  DeleteHardwareConfigsOptions,
  TriggerSetupOptions,
  TriggerTelemetryOptions,
} from "./smrc-admin.ts";
