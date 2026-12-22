import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import type { ResolvedNode, SshConnectionConfig } from "../config/index.ts";
import type { NodeTransport, RunOptions, RunResult } from "./types.ts";
import { requireBinary, shQuote } from "./shell.ts";

const MAX_BUFFER = 64 * 1024 * 1024;
const MAX_BUFFER_LARGE = 512 * 1024 * 1024;
const DEFAULT_PORT = 22;
const DEFAULT_CONNECT_TIMEOUT = 10;

export interface RemoteInvocation {
  argv: string[];
  stdin?: string;
}

export function requireSshConnection(node: ResolvedNode): SshConnectionConfig {
  const conn = node.connection;
  if (conn.type !== "ssh") {
    throw new Error(`node "${node.id}": connection không phải ssh (type=${conn.type})`);
  }
  return conn;
}

function sshPassword(node: ResolvedNode): string {
  const conn = requireSshConnection(node);
  const password = node.secrets.authPassword;
  if (!password) {
    const envHint =
      conn.auth.method === "password" && conn.auth.passwordEnv ? ` (env ${conn.auth.passwordEnv})` : "";
    throw new Error(`node "${node.id}": thiếu SSH password${envHint}`);
  }
  return password;
}

function sudoPassword(node: ResolvedNode): string {
  const conn = requireSshConnection(node);
  const password = node.secrets.sudoPassword;
  if (!password) {
    const envHint = conn.sudoPasswordEnv ? ` (env ${conn.sudoPasswordEnv})` : "";
    throw new Error(
      `node "${node.id}": thiếu sudo password${envHint} cho tomcat.sudoMode="password"`,
    );
  }
  return password;
}

function keyPathOf(node: ResolvedNode): string | undefined {
  const conn = requireSshConnection(node);
  if (conn.auth.method !== "key") return undefined;
  return node.secretsInfo.privateKeyPath ?? conn.auth.privateKeyPath;
}

function pushSshAuthOptions(node: ResolvedNode, args: string[]): void {
  const conn = requireSshConnection(node);
  if (conn.auth.method === "password") {
    args.push(
      "-o",
      "PreferredAuthentications=password",
      "-o",
      "PubkeyAuthentication=no",
    );
    return;
  }
  const keyPath = keyPathOf(node);
  if (keyPath) {
    args.push(
      "-i",
      keyPath,
      "-o",
      "IdentitiesOnly=yes",
      "-o",
      "PreferredAuthentications=publickey",
      "-o",
      "BatchMode=yes",
    );
  } else {
    args.push("-o", "PreferredAuthentications=publickey");
  }
}

/**
 * Build the full ssh argv for a node. Password auth uses `sshpass -p <pass> ssh ...`;
 * key auth uses `-i <key>` when a key path is resolved (resolved via ConfigService).
 */
export function buildSshArgv(node: ResolvedNode, remoteCommand?: string): string[] {
  const conn = requireSshConnection(node);
  const args: string[] = [];
  if (conn.auth.method === "password") {
    const password = sshPassword(node);
    requireBinary("sshpass");
    args.push("sshpass", "-p", password);
  }
  args.push(
    "ssh",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `ConnectTimeout=${conn.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT}`,
    "-o",
    "LogLevel=ERROR",
  );
  pushSshAuthOptions(node, args);
  args.push("-p", String(conn.port ?? DEFAULT_PORT), `${conn.user}@${conn.host}`);
  if (remoteCommand !== undefined) args.push(remoteCommand);
  return args;
}

export function buildScpArgv(node: ResolvedNode, localPath: string, remotePath: string): string[] {
  const conn = requireSshConnection(node);
  const args: string[] = [];
  if (conn.auth.method === "password") {
    const password = sshPassword(node);
    requireBinary("sshpass");
    args.push("sshpass", "-p", password);
  }
  args.push(
    "scp",
    "-o",
    "StrictHostKeyChecking=accept-new",
    "-o",
    `ConnectTimeout=${conn.connectTimeoutSeconds ?? DEFAULT_CONNECT_TIMEOUT}`,
    "-o",
    "LogLevel=ERROR",
  );
  pushSshAuthOptions(node, args);
  args.push("-P", String(conn.port ?? DEFAULT_PORT), localPath, `${conn.user}@${conn.host}:${remotePath}`);
  return args;
}

export function buildRemoteInvocation(
  node: ResolvedNode,
  command: string,
  sudo = false,
): RemoteInvocation {
  let remote: string;
  let stdin: string | undefined;
  if (sudo) {
    if (node.tomcat.sudoMode === "nopasswd") {
      remote = `sudo -n bash -c ${shQuote(command)}`;
    } else {
      const password = sudoPassword(node);
      remote = `sudo -S -p '' bash -c ${shQuote(command)}`;
      stdin = `${password}\n`;
    }
  } else {
    remote = `bash -c ${shQuote(command)}`;
  }
  const argv = buildSshArgv(node, remote);
  return stdin === undefined ? { argv } : { argv, stdin };
}

function formatFailure(nodeId: string, command: string, status: number, stderr: string, stdout: string): Error {
  const detail = `${stderr}\n${stdout}`.trim();
  return new Error(
    `remote command thất bại trên ${nodeId} (exit ${status}): ${command}${detail ? `\n${detail}` : ""}`,
  );
}

export function createSshTransport(node: ResolvedNode): NodeTransport {
  const nodeId = node.id;
  return {
    nodeId,
    connectionType: "ssh",
    run(command, options: RunOptions = {}): RunResult {
      const { sudo = false, check = true, capture = true } = options;
      const inv = buildRemoteInvocation(node, command, sudo);
      const result = spawnSync(inv.argv[0]!, inv.argv.slice(1), {
        encoding: "utf8",
        input: options.input ?? inv.stdin,
        maxBuffer: MAX_BUFFER,
        stdio: ["pipe", capture ? "pipe" : "ignore", "pipe"],
      });
      const status = result.status ?? 1;
      const stdout = capture ? String(result.stdout ?? "") : "";
      const stderr = `${String(result.stderr ?? "")}${result.error ? result.error.message : ""}`;
      if (check && status !== 0) {
        throw formatFailure(nodeId, command, status, stderr, stdout);
      }
      return { status, stdout, stderr };
    },
    runBuffer(command, sudo = false): Buffer {
      const inv = buildRemoteInvocation(node, command, sudo);
      const result = spawnSync(inv.argv[0]!, inv.argv.slice(1), {
        input: inv.stdin,
        maxBuffer: MAX_BUFFER_LARGE,
      });
      const status = result.status ?? 1;
      if (status !== 0) {
        throw new Error(
          `remote buffer command thất bại trên ${nodeId}: ${command}\n${String(result.stderr ?? "")}`,
        );
      }
      if (Buffer.isBuffer(result.stdout)) return result.stdout;
      return Buffer.from(result.stdout ?? "");
    },
    uploadFile(localPath, remotePath): void {
      if (!fs.existsSync(localPath)) {
        throw new Error(`Không có file local để upload: ${localPath}`);
      }
      const argv = buildScpArgv(node, localPath, remotePath);
      const result = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
      if ((result.status ?? 1) !== 0) {
        throw new Error(
          `scp thất bại lên ${nodeId}: ${remotePath}\n${result.stderr ?? result.error?.message ?? ""}`,
        );
      }
    },
    spawnStream(command, sudo) {
      const inv = buildRemoteInvocation(node, command, sudo);
      const child = spawn(inv.argv[0]!, inv.argv.slice(1), {
        stdio: ["pipe", "inherit", "inherit"],
      });
      if (inv.stdin !== undefined && child.stdin) {
        child.stdin.write(inv.stdin);
        child.stdin.end();
      }
      return child;
    },
  };
}
