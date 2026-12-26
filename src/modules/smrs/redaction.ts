export const REDACTED = "<REDACTED>";

const SENSITIVE_KEY_RE = /(secret|pass|password|token|jwt|api[_-]?key|private)/i;

export function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_RE.test(key);
}

function redactStringSecrets(input: string): string {
  // Redact common key=value / key: value patterns in free-form text.
  return input
    .replace(
      /(\b(?:[A-Za-z0-9_.-]*(?:secret|pass|password|token|jwt|api[_-]?key|private)[A-Za-z0-9_.-]*)\b\s*[=:]\s*)([^\s,;]+)/gi,
      (_m, p1: string) => `${p1}${REDACTED}`,
    )
    .replace(
      /((?:Bearer|Basic)\s+)([A-Za-z0-9\-._~+/]+=*)/gi,
      (_m, p1: string) => `${p1}${REDACTED}`,
    );
}

export function parseAndRedactProperties(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("!")) continue;
    const eq = trimmed.indexOf("=");
    const colon = trimmed.indexOf(":");
    let sep = -1;
    if (eq >= 0 && colon >= 0) sep = Math.min(eq, colon);
    else sep = Math.max(eq, colon);
    if (sep <= 0) continue;
    const key = trimmed.slice(0, sep).trim();
    const value = trimmed.slice(sep + 1).trim();
    if (!key) continue;
    out[key] = isSensitiveKey(key) ? REDACTED : value;
  }
  return out;
}

export function redactJsonSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactJsonSecrets(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = REDACTED;
      } else {
        out[k] = redactJsonSecrets(v);
      }
    }
    return out;
  }
  if (typeof value === "string") return redactStringSecrets(value);
  return value;
}

export function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&apos;")
    .replace(/\r/g, "&#13;")
    .replace(/\n/g, "&#10;");
}

export function redactXmlAttributes(attrs: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const nameIsSensitive = typeof attrs.name === "string" && isSensitiveKey(attrs.name);
  for (const [k, v] of Object.entries(attrs)) {
    if (isSensitiveKey(k) || (k.toLowerCase() === "value" && nameIsSensitive)) {
      out[k] = REDACTED;
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function redactTextSecrets(text: string): string {
  return redactStringSecrets(text);
}
