export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => cloneValue(item));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = cloneValue(item);
    return out;
  }
  return value;
}

/** Deep merge objects; arrays and primitives are replaced by override. */
export function deepMerge(base: unknown, override: unknown): unknown {
  if (override === undefined) return cloneValue(base);
  if (isRecord(base) && isRecord(override)) {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(base)) out[key] = cloneValue(value);
    for (const [key, value] of Object.entries(override)) {
      out[key] = key in out ? deepMerge(out[key], value) : cloneValue(value);
    }
    return out;
  }
  return cloneValue(override);
}
