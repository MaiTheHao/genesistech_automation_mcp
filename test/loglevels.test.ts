import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ConfigService,
  setConfigService,
  getConfigService,
} from "../src/modules/config/index.ts";
import {
  TransportService,
  setTransportService,
  getTransportService,
  type RunOptions,
  type RunResult,
  type NodeTransport,
} from "../src/modules/transport/index.ts";
import {
  LogLevelsService,
  logLevelsService,
  buildDropIn,
  normalizeLogKey,
  validateLevel,
} from "../src/modules/loglevels/index.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

const DEFAULT_KEYS = [
  "ROOT_LOG_LEVEL",
  "APP_LOG_LEVEL",
  "APM_LOG_LEVEL",
  "SQL_LOG_LEVEL",
  "SQL_BIND_LEVEL",
  "HIBERNATE_STAT_LEVEL",
  "HTTP_LOG_LEVEL",
  "HTTP_WIRE_LOG_LEVEL",
];

function baseCluster(): Record<string, unknown> {
  return {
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
      logging: {
        readWritePaths: ["/etc/smrsiot/"],
        keys: DEFAULT_KEYS,
        presetDefault: "prod",
        files: ["catalina.{date}.log", "catalina.out"],
      },
    },
  };
}

function node(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "genesistech.node/v2",
    id,
    role: "main",
    access: "rw",
    connection: { type: "local" },
    apps: [{ name: "app", context: "ROOT" }],
    deploy: { war: "artifacts/app.war", context: "ROOT", build: { type: "none" } },
    logging: {
      engine: "log4j2",
      runtimeConfigurable: true,
      dropIn: "/etc/systemd/system/tomcat10.service.d/override.conf",
    },
    ...extra,
  };
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-loglevels-"));
  write(root, "config/clusters/alpha.json", baseCluster());
  write(root, "config/nodes/alpha/rw.json", node("rw"));
  write(root, "config/nodes/alpha/ro.json", node("ro", { access: "ro" }));
  write(root, "config/nodes/alpha/gateway.json", node("gateway", {
    logging: { engine: "logback", runtimeConfigurable: false, reason: "logback.xml hardcode" },
  }));
  return { root, config: new ConfigService({ root, env: {} }) };
}

class FakeTransport implements NodeTransport {
  readonly nodeId = "fake";
  readonly connectionType = "local" as const;
  calls: Array<{ command: string; options: RunOptions }> = [];
  uploads: Array<{ localPath: string; remotePath: string }> = [];
  streams: Array<{ command: string; sudo: boolean }> = [];
  overrides: Array<{ match: string | RegExp; result: Partial<RunResult> | ((cmd: string) => Partial<RunResult>) }> = [];

  run(command: string, options: RunOptions = {}): RunResult {
    this.calls.push({ command, options });
    for (const override of this.overrides) {
      const hit = typeof override.match === "string" ? command.includes(override.match) : override.match.test(command);
      if (!hit) continue;
      const result = typeof override.result === "function" ? override.result(command) : override.result;
      return { status: result.status ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    }
    if (command.includes("echo OK")) return { status: 0, stdout: "OK\n", stderr: "" };
    if (command.includes("is-active")) return { status: 0, stdout: "active\n", stderr: "" };
    if (command.includes("curl")) return { status: 0, stdout: "200\n", stderr: "" };
    if (command.includes("unzip -l")) return { status: 0, stdout: "WEB-INF/classes/log4j2.xml\n", stderr: "" };
    if (command.startsWith("cat ")) {
      return { status: 0, stdout: "-DROOT_LOG_LEVEL=INFO\n-DAPP_LOG_LEVEL=DEBUG\n", stderr: "" };
    }
    const backup = /BACKUP='([^']+)'/.exec(command);
    if (backup) return { status: 0, stdout: `BACKUP=${backup[1]}\n`, stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  }

  runBuffer(command: string, sudo = false): Buffer {
    this.calls.push({ command, options: { sudo } });
    return Buffer.alloc(0);
  }

  uploadFile(localPath: string, remotePath: string): void {
    this.uploads.push({ localPath, remotePath });
  }

  spawnStream(command: string, sudo: boolean): ReturnType<typeof import("node:child_process").spawn> {
    this.streams.push({ command, sudo });
    return { kill() {}, on() {} } as unknown as ReturnType<typeof import("node:child_process").spawn>;
  }
}

async function withFake<T>(
  fn: (fake: FakeTransport, fixture: { root: string; config: ConfigService }) => Promise<T> | T,
): Promise<T> {
  const fixture = makeFixture();
  const fake = new FakeTransport();
  const prevTransport = getTransportService();
  const prevConfig = getConfigService();
  setTransportService(new TransportService({ factory: () => fake }));
  setConfigService(fixture.config);
  try {
    return await fn(fake, fixture);
  } finally {
    setTransportService(prevTransport);
    setConfigService(prevConfig);
  }
}

test("dropin builder emits keys, readWritePaths and short aliases", () => {
  const fixture = makeFixture();
  const rw = fixture.config.resolveNode("rw");
  const content = buildDropIn(rw, { ROOT_LOG_LEVEL: "DEBUG", APP_LOG_LEVEL: "INFO" });
  assert.match(content, /^\[Service\]\n/);
  assert.match(content, /ReadWritePaths=\/etc\/smrsiot\//);
  assert.match(content, /-DROOT_LOG_LEVEL=DEBUG/);
  assert.match(content, /-DAPP_LOG_LEVEL=INFO/);
  assert.match(content, /-DAPM_LOG_LEVEL=OFF/);
  assert.equal(content.trimEnd().endsWith('"'), true);

  assert.equal(normalizeLogKey(rw, "APP"), "APP_LOG_LEVEL");
  assert.equal(normalizeLogKey(rw, "root_log_level"), "ROOT_LOG_LEVEL");
  assert.throws(() => normalizeLogKey(rw, "NOPE"), /không hợp lệ/);
  assert.equal(validateLevel("APP_LOG_LEVEL", "debug"), "DEBUG");
  assert.throws(() => validateLevel("APM_LOG_LEVEL", "INFO"), /không hợp lệ/);

  const gateway = fixture.config.resolveNode("gateway");
  assert.throws(() => buildDropIn(gateway, {}), /dropIn/);
});

test("logback gateway rejects runtime loglevels before touching transport", async () => {
  await withFake(async (fake, { config }) => {
    const gateway = config.resolveNode("gateway");
    const cfg = logLevelsService.getConfig(gateway);
    assert.equal(cfg.runtimeConfigurable, false);
    assert.equal(cfg.contractEngine, "logback");
    assert.ok(cfg.warnings.some((line) => line.includes("OLD LOG SYSTEM")));
    const beforeCalls = fake.calls.length;
    await assert.rejects(
      () => logLevelsService.apply(gateway, { preset: "dev" }),
      /không hỗ trợ đổi log level runtime/,
    );
    assert.equal(fake.calls.length, beforeCalls);
    assert.equal(fake.uploads.length, 0);
  });
});

test("readonly ro rejects loglevels write without allowWrite and makes zero calls", async () => {
  await withFake(async (fake, { config }) => {
    const ro = config.resolveNode("ro");
    await assert.rejects(() => logLevelsService.apply(ro, { preset: "dev" }), /readonly/);
    assert.equal(fake.calls.length, 0);
    assert.equal(fake.uploads.length, 0);

    const dry = await logLevelsService.apply(ro, { preset: "dev", dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.restarted, false);
    assert.equal(fake.uploads.length, 0);
    assert.equal(
      fake.calls.some((call) => call.command.includes("systemctl restart") || call.command.includes("daemon-reload")),
      false,
    );
    assert.ok(dry.lines.some((line) => line.includes("dry-run")));
  });
});

test("apply writes dropin, backs up dropin dir, restarts and waits ready", async () => {
  await withFake(async (fake, { config }) => {
    const rw = config.resolveNode("rw");
    fake.overrides.push({
      match: "cat ",
      result: { stdout: "-DROOT_LOG_LEVEL=INFO\n-DAPP_LOG_LEVEL=DEBUG\n" },
    });
    const result = await logLevelsService.apply(rw, {
      preset: "dev",
      set: ["APP=WARN"],
      timeoutSeconds: 5,
    });
    assert.equal(result.dryRun, false);
    assert.equal(result.restarted, true);
    assert.equal(result.before.ROOT_LOG_LEVEL, "INFO");
    assert.equal(result.after.APP_LOG_LEVEL, "WARN");
    assert.equal(result.after.APM_LOG_LEVEL, "TRACE");
    assert.equal(fake.uploads.length, 1);
    assert.match(fake.uploads[0]!.remotePath, /override-.*\.conf$/);
    const script = fake.calls.find((call) => call.command.includes("systemctl daemon-reload"));
    assert.ok(script, "expected drop-in install script call");
    assert.equal(script!.options.sudo, true);
    assert.match(script!.command, /cp -a '\/etc\/systemd\/system\/tomcat10\.service\.d' '\/var\/backups\/genesistech-deploy\/[^']+\/systemd-dropin'/);
    assert.match(script!.command, /systemctl restart 'tomcat10'/);
    assert.ok(result.backupPath?.includes("/var/backups/genesistech-deploy/"));
    assert.ok(result.probes && result.probes.length >= 1);
    assert.equal(result.probes![0]!.accepted, true);
    assert.ok(result.lines.some((line) => line.includes("backup")));
  });
});

test("apply with noRestart skips restart and reports restarted false", async () => {
  await withFake(async (fake, { config }) => {
    const rw = config.resolveNode("rw");
    const result = await logLevelsService.apply(rw, { preset: "prod", noRestart: true });
    assert.equal(result.restarted, false);
    const script = fake.calls.find((call) => call.command.includes("daemon-reload"));
    assert.ok(script);
    assert.match(script!.command, /if \[ 0 = "1" \]/);
    assert.equal(fake.calls.some((call) => call.command.includes("is-active")), false);
  });
});

test("getConfig warns on engine mismatch and parses levels filtered to node keys", async () => {
  await withFake(async (fake, { config }) => {
    const rw = config.resolveNode("rw");
    fake.overrides.push({
      match: "unzip -l",
      result: { stdout: "WEB-INF/classes/logback.xml\n" },
    });
    fake.overrides.push({
      match: "cat ",
      result: { stdout: "-DROOT_LOG_LEVEL=WARN\n-DBOGUS_LOG_LEVEL=DEBUG\n-DAPP_LOG_LEVEL=TRACE\n" },
    });
    const cfg = logLevelsService.getConfig(rw);
    assert.equal(cfg.contractEngine, "log4j2");
    assert.equal(cfg.actualEngine, "logback");
    assert.ok(cfg.warnings.some((line) => line.includes("MISMATCH")));
    assert.deepEqual(cfg.current, { ROOT_LOG_LEVEL: "WARN", APP_LOG_LEVEL: "TRACE" });
    assert.ok(cfg.source.includes("override.conf") || cfg.source.includes("tomcat10.service.d"));
  });
});

test("LogLevelsService class is exported with same API", () => {
  const service = new LogLevelsService();
  assert.equal(typeof service.detectEngine, "function");
  assert.equal(typeof service.readLevels, "function");
  assert.equal(typeof service.getConfig, "function");
  assert.equal(typeof service.apply, "function");
  assert.equal(typeof logLevelsService.apply, "function");
});
