import { spawnSync } from "node:child_process";

/** Quote a value for a POSIX shell (single quotes with embedded quote escape). */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Throw a clear error when a required local binary is missing from PATH. */
export function requireBinary(name: string): void {
  const found = spawnSync("which", [name], { encoding: "utf8" });
  if (found.status !== 0) {
    const detail = found.error ? `: ${found.error.message}` : "";
    throw new Error(`Thiếu binary "${name}" trên máy local (cài đặt hoặc thêm vào PATH)${detail}`);
  }
}
