import path from "node:path";
import { fileURLToPath } from "node:url";

/** Workspace root = repo root containing config/, contracts/, src/. */
export function defaultWorkspaceRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
}
