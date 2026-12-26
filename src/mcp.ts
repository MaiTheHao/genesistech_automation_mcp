#!/usr/bin/env node
import { format } from "node:util";
import { serveStdio } from "./modules/mcp/server.ts";

function writeStderr(args: unknown[]): void {
  let text: string;
  try {
    text = format(...args);
  } catch {
    text = args
      .map((arg) => {
        try {
          return typeof arg === "string" ? arg : String(arg);
        } catch {
          return "[unprintable]";
        }
      })
      .join(" ");
  }
  process.stderr.write(`${text}\n`);
}

console.log = (...args: unknown[]): void => {
  writeStderr(args);
};
console.info = (...args: unknown[]): void => {
  writeStderr(args);
};

serveStdio();
