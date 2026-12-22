import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { ResolvedNode } from "../config/index.ts";
import type { NodeTransport, RunOptions, RunResult } from "./types.ts";
import { shQuote } from "./shell.ts";

const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_BUFFER_LARGE = 512 * 1024 * 1024;

export interface LocalInvocation {
  argv: string[];
  stdin?: string;
}

export function localSudoPassword(node: ResolvedNode): string {
  const password = node.secrets.sudoPassword;
  if (!password) {
    const envHint =
      node.connection.type === "local" && node.connection.sudoPasswordEnv
        ? ` (env ${node.connection.sudoPasswordEnv})`
        : "";
    throw new Error(
      `node "${node.id}": thiếu sudo password${envHint} cho connection local + tomcat.sudoMode="password"`,
    );
  }
  return password;
}

/**
 * Build the local `bash -c` invocation for a command.
 * sudo nopasswd -> `sudo -n bash -c '<cmd>'`
 * sudo password -> `printf '%s\n' '<pass>' | sudo -S -p '' bash -c '<cmd>'`
 */
export function buildLocalInvocation(
  node: ResolvedNode,
  command: string,
  sudo = false,
): LocalInvocation {
  if (!sudo) return { argv: ["bash", "-c", command] };
  if (node.tomcat.sudoMode === "nopasswd") {
    return { argv: ["bash", "-c", `sudo -n bash -c ${shQuote(command)}`] };
  }
  const password = localSudoPassword(node);
  return {
    argv: [
      "bash",
      "-c",
      `printf '%s\\n' ${shQuote(password)} | sudo -S -p '' bash -c ${shQuote(command)}`,
    ],
  };
}

function formatFailure(nodeId: string, command: string, status: number, stderr: string, stdout: string): Error {
  const detail = `${stderr}\n${stdout}`.trim();
  return new Error(
    `local command thất bại trên ${nodeId} (exit ${status}): ${command}${detail ? `\n${detail}` : ""}`,
  );
}

function spawnLocal(
  inv: LocalInvocation,
  options: { encoding?: "utf8"; capture?: boolean; input?: string; maxBuffer?: number } = {},
) {
  const { encoding = "utf8", capture = true, maxBuffer = MAX_BUFFER } = options;
  return spawnSync(inv.argv[0]!, inv.argv.slice(1), {
    encoding,
    input: options.input ?? inv.stdin,
    maxBuffer,
    stdio: ["pipe", capture ? "pipe" : "ignore", "pipe"],
  });
}

export function createLocalTransport(node: ResolvedNode): NodeTransport {
  const nodeId = node.id;
  return {
    nodeId,
    connectionType: "local",
    run(command, options: RunOptions = {}): RunResult {
      const { sudo = false, check = true, capture = true } = options;
      const inv = buildLocalInvocation(node, command, sudo);
      const result = spawnLocal(inv, { capture, input: options.input });
      const status = result.status ?? 1;
      const stdout = capture ? String(result.stdout ?? "") : "";
      const stderr = `${String(result.stderr ?? "")}${result.error ? result.error.message : ""}`;
      if (check && status !== 0) {
        throw formatFailure(nodeId, command, status, stderr, stdout);
      }
      return { status, stdout, stderr };
    },
    runBuffer(command, sudo = false): Buffer {
      const inv = buildLocalInvocation(node, command, sudo);
      const result = spawnSync(inv.argv[0]!, inv.argv.slice(1), {
        input: inv.stdin,
        maxBuffer: MAX_BUFFER_LARGE,
      });
      const status = result.status ?? 1;
      if (status !== 0) {
        throw new Error(
          `local buffer command thất bại trên ${nodeId} (exit ${status}): ${command}\n${String(result.stderr ?? "")}`,
        );
      }
      if (Buffer.isBuffer(result.stdout)) return result.stdout;
      return Buffer.from(result.stdout ?? "");
    },
    uploadFile(localPath, remotePath): void {
      if (!fs.existsSync(localPath)) {
        throw new Error(`Không có file local để upload: ${localPath}`);
      }
      fs.mkdirSync(path.dirname(remotePath), { recursive: true });
      fs.copyFileSync(localPath, remotePath);
    },
    spawnStream(command, sudo) {
      const inv = buildLocalInvocation(node, command, sudo);
      return spawn(inv.argv[0]!, inv.argv.slice(1), { stdio: ["pipe", "inherit", "inherit"] });
    },
  };
}
