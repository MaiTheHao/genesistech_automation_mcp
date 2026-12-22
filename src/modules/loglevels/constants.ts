export const LOG_KEYS = [
  "ROOT_LOG_LEVEL",
  "APP_LOG_LEVEL",
  "APM_LOG_LEVEL",
  "SQL_LOG_LEVEL",
  "SQL_BIND_LEVEL",
  "HIBERNATE_STAT_LEVEL",
  "HTTP_LOG_LEVEL",
  "HTTP_WIRE_LOG_LEVEL",
] as const;

export type LogKey = (typeof LOG_KEYS)[number];

export const STANDARD_LEVELS = ["OFF", "FATAL", "ERROR", "WARN", "INFO", "DEBUG", "TRACE", "ALL"] as const;

export const LOG_PRESETS: Record<string, Record<LogKey, string>> = {
  dev: {
    ROOT_LOG_LEVEL: "INFO",
    APP_LOG_LEVEL: "DEBUG",
    APM_LOG_LEVEL: "TRACE",
    SQL_LOG_LEVEL: "OFF",
    SQL_BIND_LEVEL: "OFF",
    HIBERNATE_STAT_LEVEL: "OFF",
    HTTP_LOG_LEVEL: "INFO",
    HTTP_WIRE_LOG_LEVEL: "OFF",
  },
  staging: {
    ROOT_LOG_LEVEL: "WARN",
    APP_LOG_LEVEL: "INFO",
    APM_LOG_LEVEL: "OFF",
    SQL_LOG_LEVEL: "OFF",
    SQL_BIND_LEVEL: "OFF",
    HIBERNATE_STAT_LEVEL: "OFF",
    HTTP_LOG_LEVEL: "OFF",
    HTTP_WIRE_LOG_LEVEL: "OFF",
  },
  prod: {
    ROOT_LOG_LEVEL: "WARN",
    APP_LOG_LEVEL: "INFO",
    APM_LOG_LEVEL: "OFF",
    SQL_LOG_LEVEL: "OFF",
    SQL_BIND_LEVEL: "OFF",
    HIBERNATE_STAT_LEVEL: "OFF",
    HTTP_LOG_LEVEL: "OFF",
    HTTP_WIRE_LOG_LEVEL: "OFF",
  },
};

export const LOG_SHORT: Record<LogKey, string> = {
  ROOT_LOG_LEVEL: "ROOT",
  APP_LOG_LEVEL: "APP",
  APM_LOG_LEVEL: "APM",
  SQL_LOG_LEVEL: "SQL",
  SQL_BIND_LEVEL: "SQL_BIND",
  HIBERNATE_STAT_LEVEL: "HIBERNATE_STAT",
  HTTP_LOG_LEVEL: "HTTP",
  HTTP_WIRE_LOG_LEVEL: "HTTP_WIRE",
};

export function shortName(key: string): string {
  return (LOG_SHORT as Record<string, string>)[key] ?? key;
}
