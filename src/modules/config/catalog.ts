import fs from "node:fs";
import path from "node:path";

export interface JsonRead {
  raw?: unknown;
  error?: string;
}

export function readJson(file: string): JsonRead {
  try {
    return { raw: JSON.parse(fs.readFileSync(file, "utf8")) as unknown };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

function listDir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function listClusterFilePaths(clustersDir: string): string[] {
  return listDir(clustersDir)
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.join(clustersDir, entry.name))
    .sort();
}

export function listNodeClusterDirs(nodesDir: string): string[] {
  return listDir(nodesDir)
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

export function listStrayNodeFiles(nodesDir: string): string[] {
  return listDir(nodesDir)
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.join(nodesDir, entry.name))
    .sort();
}

export function listNodeFilePaths(nodesDir: string, cluster: string): string[] {
  const dir = path.join(nodesDir, cluster);
  return listDir(dir)
    .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
    .map((entry) => path.join(dir, entry.name))
    .sort();
}

export function nodeIdFromFile(file: string): string {
  return path.basename(file).replace(/\.json$/i, "");
}
