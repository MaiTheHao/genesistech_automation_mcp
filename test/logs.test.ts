import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ConfigService } from "../src/modules/config/index.ts";
import {
  TransportService,
  setTransportService,
  getTransportService,
  type RunOptions,
  type RunResult,
  type NodeTransport,
} from "../src/modules/transport/index.ts";
import { LogsService, logsService } from "../src/modules/logs/index.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-logs-"));
  write(root, "config/clusters/alpha.json", {
    apiVersion: "genesistech.cluster/v1",
    id: "alpha",
    defaults: {
      access: "rw",
      tomcat: {
        service: "tomcat10",
        catalinaHome: "/usr/share/tomcat10",
        catalinaBase: "/var/lib/tomcat10",
        webapps: "/var/lib/tomcat10/webapps",
        configDir: "/etc/tomcat10",
        logsDir: "/var/log/tomcat10",
        httpPort: 8080,
        sudoMode: "nopasswd",
      },
      deploy: { backupDir: "/var/backups/genesistech-deploy" },
      logging: { files: ["catalina.{date}.log", "catalina.out"] },
    },
  });
  write(root, "config/nodes/alpha/app.json", {
    apiVersion: "genesistech.node/v2",
    id: "app",
    role: "main",
    connection: { type: "local" },
    deploy: { war: "artifacts/app.war", context: "ROOT", build: { type: "none" } },
    logging: { engine: "log4j2", runtimeConfigurable: false },
  });
  return { root, config: new ConfigService({ root, env: {} }) };
}

const FOR_FILES = /for f in .*; do \[ -f "\$f" \] && echo "\$f"; done/;

class FakeTransport implements NodeTransport {
  readonly nodeId = "fake";
  readonly connectionType = "local" as const;
  calls: Array<{ command: string; options: RunOptions }> = [];
  uploads: Array<{ localPath: string; remotePath: string }> = [];
  streams: Array<{ command: string; sudo: boolean }> = [];
  runBufferResult: Buffer = Buffer.alloc(0);
  overrides: Array<{ match: string | RegExp; result: Partial<RunResult> }> = [];

  run(command: string, options: RunOptions = {}): RunResult {
    this.calls.push({ command, options });
    for (const override of this.overrides) {
      const hit = typeof override.match === "string" ? command.includes(override.match) : override.match.test(command);
      if (!hit) continue;
      return {
        status: override.result.status ?? 0,
        stdout: override.result.stdout ?? "",
        stderr: override.result.stderr ?? "",
      };
    }
    if (command.includes("date +%F")) return { status: 0, stdout: "2026-12-22\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  }

  runBuffer(command: string, sudo = false): Buffer {
    this.calls.push({ command, options: { sudo } });
    return this.runBufferResult;
  }

  uploadFile(localPath: string, remotePath: string): void {
    this.uploads.push({ localPath, remotePath });
  }

  spawnStream(command: string, sudo: boolean): ReturnType<typeof import("node:child_process").spawn> {
    this.streams.push({ command, sudo });
    return { kill() {}, on() {} } as unknown as ReturnType<typeof import("node:child_process").spawn>;
  }
}

async function withFake<T>(fn: (fake: FakeTransport, config: ConfigService) => Promise<T> | T): Promise<T> {
  const fixture = makeFixture();
  const fake = new FakeTransport();
  const prev = getTransportService();
  setTransportService(new TransportService({ factory: () => fake }));
  try {
    return await fn(fake, fixture.config);
  } finally {
    setTransportService(prev);
  }
}

test("resolveFiles expands {date} and checks existence via transport", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({
      match: FOR_FILES,
      result: { stdout: "/var/log/tomcat10/catalina.2026-12-22.log\n" },
    });
    const files = logsService.resolveFiles(node);
    assert.deepEqual(files, ["/var/log/tomcat10/catalina.2026-12-22.log"]);
    assert.ok(fake.calls.some((call) => call.command.includes("date +%F")));
    assert.ok(fake.calls.some((call) => call.command.includes("/var/log/tomcat10/catalina.2026-12-22.log")));
  });
});

test("resolveFiles --file resolves relative names and falls back to latest catalina log", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({ match: FOR_FILES, result: { stdout: "" } });
    fake.overrides.push({
      match: "ls -t",
      result: { stdout: "/var/log/tomcat10/catalina.2026-12-21.log\n" },
    });
    const files = logsService.resolveFiles(node, { file: "app.log, /tmp/other.log" });
    assert.deepEqual(files, ["/var/log/tomcat10/catalina.2026-12-21.log"]);
    const forCall = fake.calls.find((call) => call.command.includes("for f in"));
    assert.ok(forCall);
    assert.match(forCall!.command, /\/var\/log\/tomcat10\/app\.log/);
    assert.match(forCall!.command, /\/tmp\/other\.log/);
  });
});

test("read returns text with sudo and supports grep; missing files throws", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({
      match: FOR_FILES,
      result: { stdout: "/var/log/tomcat10/catalina.out\n" },
    });
    fake.overrides.push({
      match: "grep -E",
      result: { stdout: "==> /var/log/tomcat10/catalina.out <==\nERROR boom\n" },
    });
    const result = logsService.read(node, { lines: 5, grep: "ERROR" });
    assert.equal(result.files.length, 1);
    assert.match(result.text, /ERROR boom/);
    const tailCall = fake.calls.find((call) => call.command.includes("grep -E"));
    assert.ok(tailCall);
    assert.equal(tailCall!.options.sudo, true);
    assert.match(tailCall!.command, /tail -n 5/);

    const plain = logsService.read(node, { lines: 7 });
    assert.ok(plain.files.length === 1);
    const plainCall = fake.calls.find((call) => call.command.includes("tail -n 7"));
    assert.ok(plainCall);
    assert.equal(plainCall!.options.sudo, true);
  });

  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({ match: FOR_FILES, result: { stdout: "" } });
    fake.overrides.push({ match: "ls -t", result: { stdout: "" } });
    assert.throws(() => logsService.read(node), /Không tìm thấy file log/);
  });
});

test("journal runs journalctl with sudo and returns text", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({ match: "journalctl", result: { stdout: "line-1\nline-2\n" } });
    const result = logsService.journal(node, 42);
    assert.equal(result.text, "line-1\nline-2\n");
    const call = fake.calls.find((item) => item.command.includes("journalctl"));
    assert.ok(call);
    assert.equal(call!.options.sudo, true);
    assert.match(call!.command, /-n 42 --no-pager/);
  });
});

test("fetch downloads tar buffer, writes archive and extracts into target dir", async () => {
  const sourceRoot = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-tar-src-"));
  const rel = "var/log/tomcat10/catalina.2026-12-22.log";
  write(sourceRoot, rel, "hello log\n");
  const tarPath = path.join(sourceRoot, "archive.tar.gz");
  const tar = spawnSync("tar", ["-czf", tarPath, "-C", sourceRoot, rel], { encoding: "utf8" });
  assert.equal(tar.status, 0, tar.stderr);
  const tarBuffer = fs.readFileSync(tarPath);

  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({
      match: FOR_FILES,
      result: { stdout: "/var/log/tomcat10/catalina.2026-12-22.log\n" },
    });
    fake.runBufferResult = tarBuffer;
    const targetDir = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-logs-fetch-"));
    const result = logsService.fetch(node, targetDir);
    assert.equal(result.bytes, tarBuffer.length);
    assert.equal(fs.existsSync(result.archivePath), true);
    assert.equal(result.files.length, 1);
    assert.equal(fs.existsSync(path.join(result.extractDir, rel)), true);
    const bufferCall = fake.calls.find((call) => call.command.includes("tar czf -"));
    assert.ok(bufferCall);
    assert.equal(bufferCall!.options.sudo, true);
    assert.match(bufferCall!.command, /cd \/ && tar czf - 'var\/log\/tomcat10\/catalina\.2026-12-22\.log'/);
  });
});

test("follow spawns stream on files or journalctl fallback", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({
      match: FOR_FILES,
      result: { stdout: "/var/log/tomcat10/catalina.out\n" },
    });
    const result = logsService.follow(node, { lines: 20 });
    assert.equal(result.files.length, 1);
    assert.equal(fake.streams.length, 1);
    assert.equal(fake.streams[0]!.sudo, true);
    assert.match(fake.streams[0]!.command, /tail -n 20 -F '\/var\/log\/tomcat10\/catalina\.out'/);
  });

  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({ match: FOR_FILES, result: { stdout: "" } });
    fake.overrides.push({ match: "ls -t", result: { stdout: "" } });
    const result = logsService.follow(node, { lines: 15 });
    assert.equal(result.files.length, 0);
    assert.match(fake.streams[0]!.command, /journalctl -u 'tomcat10' -n 15 -f --no-pager/);
  });
});

test("LogsService class is exported", () => {
  assert.equal(typeof new LogsService().resolveFiles, "function");
  assert.equal(typeof logsService.read, "function");
});

test("resolveFiles uses sudo for file discovery", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({
      match: FOR_FILES,
      result: { stdout: "/var/log/tomcat10/smrsiot/app.log\n" },
    });
    const files = logsService.resolveFiles(node, { file: "smrsiot/app.log" });
    assert.deepEqual(files, ["/var/log/tomcat10/smrsiot/app.log"]);
    const checkCall = fake.calls.find((call) => FOR_FILES.test(call.command));
    assert.ok(checkCall);
    assert.equal(checkCall!.options.sudo, true);
  });
});

test("read applies context, ignoreCase, traceId, ip and since across multiple files", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({
      match: FOR_FILES,
      result: { stdout: "/var/log/tomcat10/a.log\n/var/log/tomcat10/b.log\n" },
    });
    fake.overrides.push({
      match: "tail -n 200",
      result: { stdout: "==> /var/log/tomcat10/a.log <==\nmatched line\n" },
    });
    const res = logsService.read(node, {
      lines: 200,
      grep: "ERROR",
      context: 3,
      ignoreCase: true,
      traceId: "tr-123",
      ip: "10.0.0.5",
      since: "2026-12-26 10:00:00",
    });
    assert.equal(res.files.length, 2);
    const readCall = fake.calls.find((call) => call.command.includes("tail -n 200"));
    assert.ok(readCall);
    assert.match(readCall!.command, /awk -v since='2026-12-26 10:00:00'/);
    assert.match(readCall!.command, /grep -E -i -- 'ERROR'/);
    assert.match(readCall!.command, /grep -F -i -- 'tr-123'/);
    assert.match(readCall!.command, /grep -F -C 3 -- '10\.0\.0\.5'/);
  });
});

test("journal passes --since and rejects invalid context", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({
      match: "journalctl",
      result: { stdout: "journal line\n" },
    });
    logsService.journal(node, 50, { since: "10 minutes ago", grep: "WARN", context: 2 });
    const call = fake.calls.find((c) => c.command.includes("journalctl"));
    assert.ok(call);
    assert.match(call!.command, /--since '10 minutes ago'/);
    assert.match(call!.command, /grep -E -C 2 -- 'WARN'/);

    assert.throws(
      () => logsService.journal(node, 50, { context: 99 }),
      /context phải là số nguyên trong \[0, 20\]/,
    );
  });
});
