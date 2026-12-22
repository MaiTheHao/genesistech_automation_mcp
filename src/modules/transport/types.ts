import type { ChildProcess } from "node:child_process";
import type { ConnectionType, ResolvedNode } from "../config/index.ts";

export interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  sudo?: boolean;
  check?: boolean;
  capture?: boolean;
  input?: string;
}

export interface NodeTransport {
  readonly nodeId: string;
  readonly connectionType: ConnectionType;
  run(command: string, options?: RunOptions): RunResult;
  runBuffer(command: string, sudo?: boolean): Buffer;
  uploadFile(localPath: string, remotePath: string): void;
  spawnStream(command: string, sudo: boolean): ChildProcess;
}

export interface TransportFactory {
  (node: ResolvedNode): NodeTransport;
}

export interface TransportServiceOptions {
  factory?: TransportFactory;
}
