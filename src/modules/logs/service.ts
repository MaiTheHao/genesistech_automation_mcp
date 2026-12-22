import fs from "node:fs";
import path from "node:path";
import { spawnSync, type ChildProcess } from "node:child_process";
import type { ResolvedNode } from "../config/index.ts";
import { getTransportService } from "../transport/index.ts";

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function timestamp(): string {
  const d = new Date();
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export interface LogsOptions {
  lines?: number;
  grep?: string;
  follow?: boolean;
  fetch?: string;
  journal?: number;
  file?: string;
}

const DEFAULT_LOG_FILES = [
  "application.log",
  "application-error.log",
  "catalina.{date}.log",
  "catalina.out",
  "localhost.{date}.log",
  "smrsiot/app.log",
];

export class LogsService {
  resolveFiles(node: ResolvedNode, options: LogsOptions = {}): string[] {
    const transport = getTransportService().forNode(node);
    let candidates: string[];
    if (options.file) {
      candidates = options.file
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => (item.startsWith("/") ? item : path.join(node.tomcat.logsDir, item)));
    } else {
      const patterns = node.logging.files?.length ? node.logging.files : DEFAULT_LOG_FILES;
      const todayOut = transport.run("date +%F", { check: false }).stdout.trim();
      const today = todayOut || new Date().toISOString().slice(0, 10);
      candidates = patterns.map((pattern) => {
        const expanded = pattern.replace(/\{date\}/g, today);
        return expanded.startsWith("/") ? expanded : path.join(node.tomcat.logsDir, expanded);
      });
    }
    if (candidates.length === 0) return [];
    const script = `for f in ${candidates.map(shQuote).join(" ")}; do [ -f "$f" ] && echo "$f"; done`;
    const result = transport.run(script, { check: false });
    const files = result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (files.length === 0) {
      const fallback = transport.run(
        `latest=$(ls -t ${shQuote(node.tomcat.logsDir)}/catalina.*.log 2>/dev/null | grep -v '\\.gz$' | head -n 1 || true); [ -n "$latest" ] && echo "$latest" || true`,
        { check: false },
      );
      const latest = fallback.stdout.trim();
      if (latest) files.push(latest);
    }
    return [...new Set(files)];
  }

  read(node: ResolvedNode, options: LogsOptions = {}): { text: string; files: string[] } {
    const files = this.resolveFiles(node, options);
    if (files.length === 0) {
      throw new Error(
        `Không tìm thấy file log nào trên ${node.id} theo contract logging.files. Dùng --journal hoặc --file.`,
      );
    }
    const n = options.lines ?? 120;
    const quoted = files.map(shQuote).join(" ");
    const transport = getTransportService().forNode(node);
    if (options.grep) {
      const script = `for f in ${quoted}; do
  [ -f "$f" ] || continue
  echo "==> $f <=="
  tail -n ${n} "$f" | grep -E -- ${shQuote(options.grep)} || true
done`;
      const result = transport.run(script, { sudo: true });
      return { text: result.stdout, files };
    }
    const script = `for f in ${quoted}; do
  [ -f "$f" ] || continue
  echo "==> $f <=="
  tail -n ${n} "$f"
done`;
    const result = transport.run(script, { sudo: true });
    return { text: result.stdout, files };
  }

  journal(node: ResolvedNode, lines: number): { text: string } {
    const transport = getTransportService().forNode(node);
    const result = transport.run(
      `journalctl -u ${shQuote(node.tomcat.service)} -n ${lines} --no-pager`,
      { sudo: true },
    );
    return { text: result.stdout };
  }

  fetch(
    node: ResolvedNode,
    targetDir: string,
    options: LogsOptions = {},
  ): { archivePath: string; extractDir: string; bytes: number; files: string[] } {
    const files = this.resolveFiles(node, options);
    if (files.length === 0) throw new Error(`Không có file log để tải trên ${node.id}`);
    const outDir = path.resolve(targetDir);
    fs.mkdirSync(outDir, { recursive: true });
    const stamp = timestamp();
    const archivePath = path.join(outDir, `logs-${node.id}-${stamp}.tar.gz`);
    const relFiles = files.map((file) => file.replace(/^\/+/, ""));
    const transport = getTransportService().forNode(node);
    const buffer = transport.runBuffer(`cd / && tar czf - ${relFiles.map(shQuote).join(" ")}`, true);
    fs.writeFileSync(archivePath, buffer);
    const extractDir = path.join(outDir, `logs-${node.id}-${stamp}`);
    fs.mkdirSync(extractDir, { recursive: true });
    const extract = spawnSync("tar", ["-xzf", archivePath, "-C", extractDir], { encoding: "utf8" });
    if ((extract.status ?? 1) !== 0) {
      throw new Error(`giải nén log thất bại: ${extract.stderr}`);
    }
    return { archivePath, extractDir, bytes: buffer.length, files };
  }

  follow(node: ResolvedNode, options: LogsOptions = {}): { child: ChildProcess; files: string[] } {
    const files = this.resolveFiles(node, options);
    const n = options.journal !== undefined ? options.journal : options.lines ?? 80;
    const inner =
      options.journal !== undefined
        ? `journalctl -u ${shQuote(node.tomcat.service)} -n ${n} -f --no-pager`
        : files.length
          ? `tail -n ${n} -F ${files.map(shQuote).join(" ")}`
          : `journalctl -u ${shQuote(node.tomcat.service)} -n ${n} -f --no-pager`;
    const transport = getTransportService().forNode(node);
    const child = transport.spawnStream(inner, true);
    return { child, files };
  }
}

export const logsService = new LogsService();
