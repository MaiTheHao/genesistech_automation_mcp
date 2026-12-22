import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigService } from "../src/modules/config/index.ts";
import {
  TransportService,
  setTransportService,
  getTransportService,
  type RunOptions,
  type RunResult,
  type NodeTransport,
} from "../src/modules/transport/index.ts";
import { VerifyService, verifyService } from "../src/modules/verify/index.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-verify-"));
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
      logging: { files: ["catalina.out"] },
    },
  });
  write(root, "config/nodes/alpha/app.json", {
    apiVersion: "genesistech.node/v2",
    id: "app",
    role: "main",
    connection: { type: "local" },
    apps: [{ name: "app", context: "ROOT" }],
    deploy: { war: "artifacts/app.war", context: "ROOT", build: { type: "none" } },
    logging: { engine: "log4j2", runtimeConfigurable: false },
    probes: [{ path: "/health", accept: [200] }],
  });
  return { root, config: new ConfigService({ root, env: {} }) };
}

class FakeTransport implements NodeTransport {
  readonly nodeId = "fake";
  readonly connectionType = "local" as const;
  calls: Array<{ command: string; options: RunOptions }> = [];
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
    if (command.includes("echo OK")) return { status: 0, stdout: "OK\n", stderr: "" };
    if (command.includes("is-active")) return { status: 0, stdout: "active\n", stderr: "" };
    if (command.includes("curl")) return { status: 0, stdout: "200\n", stderr: "" };
    if (command.includes("unzip -l")) return { status: 0, stdout: "WEB-INF/classes/log4j2.xml\n", stderr: "" };
    if (command.includes("test -d")) return { status: 0, stdout: "yes\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  }

  runBuffer(command: string, sudo = false): Buffer {
    this.calls.push({ command, options: { sudo } });
    return Buffer.alloc(0);
  }

  uploadFile(): void {}

  spawnStream(command: string, sudo: boolean): ReturnType<typeof import("node:child_process").spawn> {
    this.calls.push({ command, options: { sudo } });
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

test("verify returns ok with connection, service, dirs, log engine and probe checks", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    const result = verifyService.verify(node);
    assert.equal(result.ok, true, JSON.stringify(result.checks));
    const names = result.checks.map((check) => check.name);
    assert.ok(names.includes("connection"));
    assert.ok(names.includes("service"));
    assert.ok(names.includes("dir:webapps"));
    assert.ok(names.includes("dir:logsDir"));
    assert.ok(names.includes("dir:configDir"));
    assert.ok(names.includes("log-engine"));
    assert.ok(names.includes("probe:/health"));
    assert.ok(fake.calls.some((call) => call.command === "echo OK"));
    assert.ok(fake.calls.some((call) => call.command.includes("test -d '/var/lib/tomcat10/webapps'")));
  });
});

test("verify reports failures for service, missing dir, failed probe and connection", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({ match: "echo OK", result: { status: 1, stderr: "denied" } });
    fake.overrides.push({ match: "is-active", result: { stdout: "inactive\n" } });
    fake.overrides.push({ match: "test -d '/var/log/tomcat10'", result: { stdout: "no\n" } });
    fake.overrides.push({ match: "curl", result: { stdout: "500\n" } });
    const result = verifyService.verify(node);
    assert.equal(result.ok, false);
    const byName = new Map(result.checks.map((check) => [check.name, check]));
    assert.equal(byName.get("connection")!.ok, false);
    assert.equal(byName.get("service")!.ok, false);
    assert.equal(byName.get("dir:logsDir")!.ok, false);
    assert.equal(byName.get("probe:/health")!.ok, false);
  });
});

test("verify warns on log engine mismatch and unknown engine without breaking detail", async () => {
  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({ match: "unzip -l", result: { stdout: "WEB-INF/classes/logback.xml\n" } });
    const mismatch = verifyService.verify(node);
    const engineCheck = mismatch.checks.find((check) => check.name === "log-engine");
    assert.ok(engineCheck);
    assert.match(engineCheck!.detail, /MISMATCH/);
    assert.equal(engineCheck!.ok, true);
    assert.equal(mismatch.ok, true);
  });

  await withFake(async (fake, config) => {
    const node = config.resolveNode("app");
    fake.overrides.push({ match: "unzip -l", result: { stdout: "" } });
    const result = verifyService.verify(node);
    const engineCheck = result.checks.find((check) => check.name === "log-engine");
    assert.ok(engineCheck);
    assert.match(engineCheck!.detail, /không đọc được WAR/);
  });
});

test("VerifyService class is exported", () => {
  assert.equal(typeof new VerifyService().verify, "function");
  assert.equal(typeof verifyService.verify, "function");
});
