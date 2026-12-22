import fs from "node:fs";
import path from "node:path";

export function parseEnvFile(file: string): Record<string, string> {
  const values: Record<string, string> = {};
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return values;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("export ")) line = line.slice(7).trimStart();
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      value.length >= 2 &&
      (value[0] === '"' || value[0] === "'") &&
      value[value.length - 1] === value[0]
    ) {
      value = value.slice(1, -1);
    }
    if (key) values[key] = value;
  }
  return values;
}

/**
 * Precedence: process env > config/.env > root .env.
 * Secrets stay in gitignored env files; config files only reference env var names.
 */
export function loadEnv(root: string, processEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const rootEnv = parseEnvFile(path.join(root, ".env"));
  const configEnv = parseEnvFile(path.join(root, "config", ".env"));
  const result: Record<string, string> = { ...rootEnv, ...configEnv };
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined && value !== "") result[key] = value;
  }
  return result;
}
