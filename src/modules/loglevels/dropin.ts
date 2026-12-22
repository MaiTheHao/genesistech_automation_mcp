import type { ResolvedNode } from "../config/index.ts";
import { LOG_KEYS, LOG_SHORT, STANDARD_LEVELS, type LogKey } from "./constants.ts";

export function keysForNode(node: ResolvedNode): string[] {
  const configured = node.logging.keys;
  return configured && configured.length > 0 ? [...configured] : [...LOG_KEYS];
}

export function normalizeLogKey(node: ResolvedNode, raw: string): LogKey {
  const allowed = keysForNode(node);
  const key = raw.trim().toUpperCase();
  if (allowed.includes(key)) return key as LogKey;
  const reverse = new Map<string, string>();
  for (const [full, short] of Object.entries(LOG_SHORT)) {
    if (allowed.includes(full)) reverse.set(short.toUpperCase(), full);
  }
  const mapped = reverse.get(key) ?? (key.endsWith("_LOG_LEVEL") ? key : `${key}_LOG_LEVEL`);
  if (allowed.includes(mapped)) return mapped as LogKey;
  throw new Error(
    `log key "${raw}" không hợp lệ cho node ${node.id}. Cho phép: ${allowed.join(", ")}`,
  );
}

export function validateLevel(key: LogKey, rawValue: string): string {
  const value = rawValue.trim().toUpperCase();
  const allowed: readonly string[] = key === "APM_LOG_LEVEL" ? ["OFF", "TRACE"] : STANDARD_LEVELS;
  if (!allowed.includes(value)) {
    throw new Error(`${key}=${value} không hợp lệ; cho phép: ${allowed.join(", ")}`);
  }
  return value;
}

export function buildDropIn(node: ResolvedNode, levels: Record<string, string>): string {
  if (!node.logging.dropIn) {
    throw new Error(`node ${node.id} thiếu logging.dropIn trong contract`);
  }
  const paths = node.logging.readWritePaths?.length ? node.logging.readWritePaths : ["/etc/smrsiot/"];
  const keys = keysForNode(node);
  const lines = [
    "[Service]",
    ...paths.map((p) => `ReadWritePaths=${p}`),
    'Environment="JAVA_OPTS=-Djava.awt.headless=true \\',
  ];
  keys.forEach((key, index) => {
    const suffix = index < keys.length - 1 ? " \\" : '"';
    lines.push(`  -D${key}=${levels[key] ?? "OFF"}${suffix}`);
  });
  return lines.join("\n") + "\n";
}
