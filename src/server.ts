#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createControlPlaneServer } from "./modules/web/server.ts";

export interface ServerCliOptions {
  host: string;
  port: number;
  staticDir?: string;
}

function parsePort(raw: string, source: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid ${source} port: ${raw}`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65535) {
    throw new Error(`Invalid ${source} port: ${raw}`);
  }
  return value;
}

export function parseServerArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ServerCliOptions {
  let host = "127.0.0.1";
  let port: number | undefined;
  let staticDir: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (!token.startsWith("--")) {
      throw new Error(`Unexpected argument: ${token}`);
    }
    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);
    const takeValue = (): string => {
      if (inline !== undefined && inline !== "") return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for --${name}`);
      }
      index += 1;
      return next;
    };
    switch (name) {
      case "port":
        port = parsePort(takeValue(), "--port");
        break;
      case "host":
        host = takeValue();
        break;
      case "static":
        staticDir = takeValue();
        break;
      case "help":
      case "h":
        throw new Error("Usage: node src/server.ts [--port <n>] [--host <ip>] [--static <dir>]");
      default:
        throw new Error(`Unknown option: --${name}`);
    }
  }

  if (port === undefined) {
    const envPort = env.PORT;
    port = envPort !== undefined && envPort !== "" ? parsePort(envPort, "PORT") : 4310;
  }

  let resolvedStatic = staticDir !== undefined ? path.resolve(process.cwd(), staticDir) : undefined;
  if (resolvedStatic === undefined) {
    const defaultStatic = path.resolve(process.cwd(), "frontend/dist");
    if (fs.existsSync(defaultStatic) && fs.statSync(defaultStatic).isDirectory()) {
      resolvedStatic = defaultStatic;
    }
  }

  return {
    host,
    port,
    ...(resolvedStatic !== undefined ? { staticDir: resolvedStatic } : {}),
  };
}

export function startControlPlaneServer(options: ServerCliOptions): ReturnType<typeof createControlPlaneServer> {
  const server = createControlPlaneServer({
    host: options.host,
    port: options.port,
    ...(options.staticDir !== undefined ? { staticDir: options.staticDir } : {}),
  });
  let stopping = false;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    server.close(() => {
      process.exit(0);
    });
    server.closeAllConnections?.();
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  server.on("error", (error: Error) => {
    process.stderr.write(`Server error: ${error.message}\n`);
    process.exitCode = 1;
  });
  server.listen(options.port, options.host, () => {
    const address = server.address();
    const actualPort =
      address !== null && typeof address === "object" ? address.port : options.port;
    const hostForUrl =
      options.host === "0.0.0.0" || options.host === "::" ? "127.0.0.1" : options.host;
    const hostPart = hostForUrl.includes(":") ? `[${hostForUrl}]` : hostForUrl;
    process.stdout.write(`GenesisTech control plane listening on http://${hostPart}:${actualPort}\n`);
  });
  return server;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(entry)).href;
  }
}

if (isEntryPoint()) {
  try {
    const options = parseServerArgs(process.argv.slice(2));
    startControlPlaneServer(options);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
