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
import { runtimeService } from "../src/modules/runtime/index.ts";
import { DomainError } from "../src/modules/shared/errors.ts";
import {
  isSensitiveKey,
  parseAndRedactProperties,
  redactJsonSecrets,
  redactXmlAttributes,
  escapeXmlAttr,
  smrsiotService,
  smrcService,
  smrcDbService,
  smrcAdminService,
  validateReadOnlySql,
} from "../src/modules/smrs/index.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-smrs-"));
  write(root, "config/clusters/example-cluster.json", {
    apiVersion: "genesistech.cluster/v1",
    id: "example-cluster",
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
        user: "tomcat",
        group: "tomcat",
        sudoMode: "nopasswd",
      },
      deploy: { backupDir: "/var/backups/genesistech-deploy" },
      logging: { files: ["catalina.out", "application.log"] },
    },
  });

  const baseNode = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    apiVersion: "genesistech.node/v2",
    id,
    role: "gateway",
    connection: { type: "local" },
    apps: [
      { name: "smrsiot", context: "smrsiot", configDir: "/etc/smrsiot" },
      { name: "smrc", context: "smrc" },
    ],
    deploy: {
      primaryApp: "smrsiot",
      war: "artifacts/app.war",
      context: "smrsiot",
      build: { type: "none" },
      config: [
        { source: `config/nodes/example-cluster/files/${id}/config.properties`, target: "/etc/smrsiot/config.properties", owner: "root", group: "tomcat", mode: "0640" },
        { source: `config/nodes/example-cluster/files/${id}/setup.json`, target: "/etc/smrsiot/setup.json", owner: "root", group: "tomcat", mode: "0640" },
      ],
    },
    logging: { engine: "log4j2", runtimeConfigurable: false },
    probes: [{ path: "/health", accept: [200] }],
    ...extra,
  });

  write(root, "config/nodes/example-cluster/example-node.json", baseNode("example-node"));
  write(root, "config/nodes/example-cluster/example-ro.json", baseNode("example-ro", { access: "ro" }));
  // local files for push
  write(root, "config/nodes/example-cluster/files/example-node/config.properties", "deviceUser=u\ndevicePass=p\ni2c.bus=1\n");
  write(root, "config/nodes/example-cluster/files/example-node/setup.json", JSON.stringify([{ naturalId: "TEMP-01", category: "sensor", isActive: true }]));
  write(root, "config/nodes/example-cluster/files/example-ro/config.properties", "deviceUser=u\ndevicePass=p\n");
  write(root, "config/nodes/example-cluster/files/example-ro/setup.json", "[]\n");
  write(root, "artifacts/app.war", "war");
  return { root, config: new ConfigService({ root, env: {} }) };
}

class FakeTransport implements NodeTransport {
  readonly nodeId = "fake";
  readonly connectionType = "local" as const;
  calls: Array<{ command: string; options: RunOptions }> = [];
  uploads: Array<{ localPath: string; remotePath: string }> = [];
  overrides: Array<{ match: string | RegExp; result: Partial<RunResult> | ((cmd: string) => Partial<RunResult>) }> = [];
  bufferOverrides: Array<{ match: string | RegExp; result: Buffer | ((cmd: string) => Buffer) }> = [];

  run(command: string, options: RunOptions = {}): RunResult {
    this.calls.push({ command, options });
    for (let i = this.overrides.length - 1; i >= 0; i--) {
      const override = this.overrides[i]!;
      const hit = typeof override.match === "string" ? command.includes(override.match) : override.match.test(command);
      if (!hit) continue;
      const result = typeof override.result === "function" ? override.result(command) : override.result;
      return { status: result.status ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
    }
    if (command.includes("echo OK")) return { status: 0, stdout: "OK\n", stderr: "" };
    if (command.includes("is-active")) return { status: 0, stdout: "active\n", stderr: "" };
    if (command.includes("curl -sS -o /dev/null") || command.includes("curl -s -o /dev/null")) return { status: 0, stdout: "200\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  }

  runBuffer(command: string, sudo = false): Buffer {
    this.calls.push({ command, options: { sudo } });
    for (let i = this.bufferOverrides.length - 1; i >= 0; i--) {
      const override = this.bufferOverrides[i]!;
      const hit = typeof override.match === "string" ? command.includes(override.match) : override.match.test(command);
      if (!hit) continue;
      return typeof override.result === "function" ? override.result(command) : override.result;
    }
    return Buffer.from("");
  }

  uploadFile(localPath: string, remotePath: string): void {
    this.uploads.push({ localPath, remotePath });
  }

  spawnStream(): ReturnType<typeof import("node:child_process").spawn> {
    throw new Error("not used");
  }
}

async function withFake<T>(fn: (fake: FakeTransport, fixture: { root: string; config: ConfigService }) => Promise<T> | T): Promise<T> {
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

test("redaction helpers detect and redact secrets", () => {
  assert.equal(isSensitiveKey("devicePass"), true);
  assert.equal(isSensitiveKey("api_key"), true);
  assert.equal(isSensitiveKey("jwtToken"), true);
  assert.equal(isSensitiveKey("deviceUser"), false);

  const props = parseAndRedactProperties("deviceUser=u\ndevicePass=secret\napiKey=abc\nplain=value\n#commented=x\n");
  assert.deepEqual(props, { deviceUser: "u", devicePass: "<REDACTED>", apiKey: "<REDACTED>", plain: "value" });

  const json = redactJsonSecrets({ user: "u", password: "p", nested: [{ token: "t", ok: 1 }], note: "Bearer abc.def" }) as any;
  assert.equal(json.user, "u");
  assert.equal(json.password, "<REDACTED>");
  assert.equal(json.nested[0].token, "<REDACTED>");
  assert.equal(json.nested[0].ok, 1);
  assert.match(json.note, /<REDACTED>/);

  const attrs = redactXmlAttributes({ name: "dbPassword", value: "s3cr3t", override: "false" });
  assert.equal(attrs.name, "dbPassword");
  assert.equal(attrs.value, "<REDACTED>");
  assert.equal(attrs.override, "false");
  const resAttrs = redactXmlAttributes({ name: "jdbc/app", password: "db-secret", username: "app" });
  assert.equal(resAttrs.password, "<REDACTED>");
  assert.equal(resAttrs.username, "app");

  assert.equal(escapeXmlAttr("a&b\"<>'\n\r"), "a&amp;b&quot;&lt;&gt;&apos;&#10;&#13;");
});

test("smrsiot.getConfig reads allowlisted files and redacts secrets", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-cluster/example-node");
    fake.overrides.push({ match: "config.properties", result: { stdout: "deviceUser=alice\ndevicePass=secret\nhost=192.0.2.10\n" } });
    fake.overrides.push({ match: "setup.json", result: { stdout: JSON.stringify([{ naturalId: "TEMP-01", apiKey: "k1", isActive: true }]) } });

    const res = smrsiotService.getConfig(node);
    assert.equal(res.nodeId, "example-node");
    assert.equal(res.configDir, "/etc/smrsiot");
    assert.equal(res.files.length, 2);
    const props = res.files.find((f) => f.name === "config.properties")!;
    assert.equal((props.redacted as any).deviceUser, "alice");
    assert.equal((props.redacted as any).devicePass, "<REDACTED>");
    assert.equal((props.redacted as any).host, "192.0.2.10");
    const setup = res.files.find((f) => f.name === "setup.json")!;
    assert.equal((setup.redacted as any)[0].naturalId, "TEMP-01");
    assert.equal((setup.redacted as any)[0].apiKey, "<REDACTED>");

    assert.throws(() => smrsiotService.getConfig(node, { files: ["../secrets.txt"] }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
    assert.throws(() => smrsiotService.getConfig(node, { files: ["nope.txt"] }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT" && /Allowlist/.test(e.hint ?? ""));
  });
});

test("smrsiot.getDevices returns summary and single device; missing -> DEVICE_NOT_FOUND", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    const payload = JSON.stringify([
      { naturalId: "TEMP-01", category: "sensor", specificType: "SHT40", gpioPin: 4, isActive: true, roomCode: "R1", secretToken: "x" },
      { naturalId: "HUM-01", category: "sensor", isActive: false },
    ]);
    fake.overrides.push({ match: "setup.json", result: { stdout: payload } });

    const all = smrsiotService.getDevices(node);
    assert.equal(all.count, 2);
    assert.deepEqual(all.devices.map((d) => d.naturalId), ["TEMP-01", "HUM-01"]);
    assert.equal(all.devices[0]!.gpioPin, 4);

    fake.overrides.push({ match: "setup.json", result: { stdout: payload } });
    const one = smrsiotService.getDevices(node, { naturalId: "TEMP-01" });
    assert.equal(one.device?.naturalId, "TEMP-01");
    assert.equal((one.device as any).secretToken, "<REDACTED>");

    fake.overrides.push({ match: "setup.json", result: { stdout: payload } });
    assert.throws(() => smrsiotService.getDevices(node, { naturalId: "NOPE-01" }), (e: any) => {
      return e instanceof DomainError && e.code === "DEVICE_NOT_FOUND" && Array.isArray(e.details?.available) && e.details.available.includes("TEMP-01");
    });
  });
});

test("smrsiot.getTelemetry parses status/body and handles error cases without leaking secrets", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");

    fake.overrides.push({
      match: /api\/v2\/telemetry|signin|awk/,
      result: { stdout: "__HTTP_STATUS__:200\n{\"devices\":[{\"naturalId\":\"TEMP-01\",\"temperatures\":[1],\"humidities\":[]}]}" },
    });
    const ok = smrsiotService.getTelemetry(node);
    assert.equal(ok.ok, true);
    assert.equal(ok.httpStatus, 200);
    assert.equal(ok.deviceCount, 1);
    assert.equal(ok.empty, false);
    assert.equal(ok.devices[0]!.naturalId, "TEMP-01");
    assert.equal(ok.devices[0]!.hasTemperature, true);
    assert.equal(ok.devices[0]!.hasHumidity, false);

    // missing creds
    fake.overrides.push({ match: /api\/v2\/telemetry|signin|awk/, result: { stdout: "__HTTP_STATUS__:0\n__ERROR__:MISSING_CREDENTIALS\n" } });
    assert.throws(() => smrsiotService.getTelemetry(node), (e: any) => e instanceof DomainError && /deviceUser/.test(e.message));

    // signin failed
    fake.overrides.push({ match: /api\/v2\/telemetry|signin|awk/, result: { stdout: "__HTTP_STATUS__:401\n__ERROR__:SIGNIN_FAILED\n" } });
    const bad = smrsiotService.getTelemetry(node);
    assert.equal(bad.ok, false);
    assert.equal(bad.httpStatus, 401);
    assert.equal(bad.deviceCount, 0);

    // ensure the command did not contain secrets literals
    const telemetryCalls = fake.calls.filter((c) => c.command.includes("api/v2/telemetry") || c.command.includes("signin"));
    for (const c of telemetryCalls) {
      assert.doesNotMatch(c.command, /secret/);
      assert.doesNotMatch(c.command, /Bearer\s+[A-Za-z0-9\-._~+/]+=*/);
    }
  });
});

test("smrsiot.diagW1 parses bus, devices, phantom, dtoverlay and dmesg", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    const out = [
      "__SECTION__:BUS",
      "PRESENT=1",
      "28-00000aaaaaaa",
      "00-000000000000",
      "w1_bus_master1",
      "__SECTION__:SLAVES",
      "28-00000aaaaaaa",
      "00-000000000000",
      "__SECTION__:SLAVE_DATA",
      "__DEV__:/sys/bus/w1/devices/28-00000aaaaaaa/w1_slave",
      "50 05 4b 46 7f ff 0c 10 1c : crc=1c YES",
      "50 05 4b 46 7f ff 0c 10 1c t=23125",
      "__ENDDEV__",
      "__SECTION__:DMESG",
      "[  123.456] w1-gpio: problem",
      "__SECTION__:DTO_FIRMWARE",
      "3:dtoverlay=w1-gpio",
      "__SECTION__:DTO_BOOT",
      "__MISSING__",
    ].join("\n");
    fake.overrides.push({ match: "w1_master_slaves", result: { stdout: out } });
    const res = smrsiotService.diagW1(node);
    assert.equal(res.busPresent, true);
    assert.equal(res.validDevices.length, 1);
    assert.equal(res.validDevices[0]!.id, "28-00000aaaaaaa");
    assert.equal(res.validDevices[0]!.crcOk, true);
    assert.equal(res.validDevices[0]!.tempC, 23.125);
    assert.deepEqual(res.phantomDevices, ["00-000000000000"]);
    assert.equal(res.dtoverlay.configPath, "/boot/firmware/config.txt");
    assert.equal(res.dtoverlay.enabled, true);
    assert.ok(res.dmesgTail.some((l) => l.includes("w1-gpio")));
    assert.ok(res.findings.some((f) => f.includes("phantom")));
  });
});

test("smrsiot.diagI2c validates bus and parses i2cdetect/config/journal", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    assert.throws(() => smrsiotService.diagI2c(node, { bus: 99 }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
    assert.throws(() => smrsiotService.diagI2c(node, { bus: 1.2 as any }), /bus I2C/);

    const out = [
      "__SECTION__:BUSES",
      "/dev/i2c-1",
      "__SECTION__:DETECT",
      "__AVAILABLE__:1",
      "     0  1  2  3  4  5  6  7  8  9  a  b  c  d  e  f",
      "40: 40 -- -- -- 44 -- -- -- -- -- -- -- -- -- -- --",
      "70: -- -- -- -- -- -- -- UU -- -- -- -- -- -- -- --",
      "__SECTION__:CFG",
      "i2c.bus=1",
      "i2c.enabled=true",
      "apiPassword=secret",
      "__SECTION__:JOURNAL",
      "Dec 26 10:00:00 host app[1]: SHT40 read ok",
    ].join("\n");
    fake.overrides.push({ match: "i2cdetect", result: { stdout: out } });
    const res = smrsiotService.diagI2c(node, { bus: 1 });
    assert.equal(res.bus, 1);
    assert.deepEqual(res.buses, ["/dev/i2c-1"]);
    assert.equal(res.i2cdetectAvailable, true);
    assert.ok(res.detectedAddresses.includes("0x40"));
    assert.ok(res.detectedAddresses.includes("0x44"));
    assert.ok(res.kernelBoundAddresses.includes("0x77"));
    assert.equal(res.configEntries["i2c.bus"], "1");
    assert.equal(res.configEntries["i2c.enabled"], "true");
    assert.equal((res.configEntries as any).apiPassword, undefined); // filtered to i2c.*
    assert.ok(res.journalTail.some((l) => l.includes("SHT40")));

    // graceful missing i2cdetect
    fake.overrides.push({ match: "i2cdetect", result: { stdout: "__SECTION__:BUSES\n/dev/i2c-1\n__SECTION__:DETECT\n__AVAILABLE__:0\n__SECTION__:CFG\n__SECTION__:JOURNAL\n" } });
    const res2 = smrsiotService.diagI2c(node);
    assert.equal(res2.i2cdetectAvailable, false);
    assert.deepEqual(res2.detectedAddresses, []);
  });
});

test("smrsiot.pullConfig dryRun makes zero transport/fs calls and validates paths", async () => {
  await withFake(async (fake, { config, root }) => {
    const node = config.resolveNode("example-node");
    const destDir = path.join(root, "config/nodes/example-cluster/files/example-node");
    // ensure no marker file exists
    const marker = path.join(destDir, "config.properties.dryrun-marker");
    const callsBefore = fake.calls.length;

    const res = smrsiotService.pullConfig(node, { files: ["config.properties"], dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.nodeId, "example-node");
    assert.equal(res.destDir, destDir);
    assert.equal(res.files.length, 1);
    assert.equal(res.files[0]!.name, "config.properties");
    assert.equal(res.files[0]!.remotePath, "/etc/smrsiot/config.properties");
    assert.equal(res.files[0]!.localPath, path.join(destDir, "config.properties"));
    assert.equal(fake.calls.length, callsBefore); // zero transport calls
    assert.equal(fs.existsSync(marker), false);

    // traversal / invalid names
    assert.throws(() => smrsiotService.pullConfig(node, { files: ["../x"] }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
    assert.throws(() => smrsiotService.pullConfig(node, { files: ["/etc/passwd"] }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
    assert.throws(() => smrsiotService.pullConfig(node, { files: ["foo\\bar"] }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
  });
});

test("smrsiot.pullConfig real pull writes 0600 and returns bytes only", async () => {
  await withFake(async (fake, { config, root }) => {
    const node = config.resolveNode("example-node");
    fake.bufferOverrides.push({ match: "config.properties", result: Buffer.from("deviceUser=u\ndevicePass=s\n", "utf8") });

    const res = smrsiotService.pullConfig(node, { files: ["config.properties"] });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.equal(res.files.length, 1);
    assert.equal(res.files[0]!.bytes, Buffer.byteLength("deviceUser=u\ndevicePass=s\n", "utf8"));
    const local = res.files[0]!.localPath;
    assert.equal(fs.existsSync(local), true);
    const stat = fs.statSync(local);
    assert.equal(stat.mode & 0o777, 0o600);
    const content = fs.readFileSync(local, "utf8");
    assert.match(content, /devicePass=s/); // local file is the real pulled content (redaction is only for getConfig view)
    // result must not contain secret contents
    assert.equal("content" in res.files[0]!, false);
    assert.equal("raw" in res.files[0]!, false);
  });
});

test("smrsiot.pullConfig surfaces EACCES/EROFS as DomainError with hint", async () => {
  await withFake(async (fake, { config, root }) => {
    const node = config.resolveNode("example-node");
    fake.bufferOverrides.push({ match: "setup.json", result: Buffer.from("[]\n") });
    const destDir = path.join(root, "config/nodes/example-cluster/files/example-node");
    fs.mkdirSync(destDir, { recursive: true });
    // remove existing file so write must create it (dir perms then matter)
    try { fs.unlinkSync(path.join(destDir, "setup.json")); } catch { /* ignore */ }
    // make dir read-only to force EACCES
    fs.chmodSync(destDir, 0o555);
    try {
      assert.throws(() => smrsiotService.pullConfig(node, { files: ["setup.json"] }), (e: any) => {
        return e instanceof DomainError && e.code === "TRANSPORT_ERROR" && typeof e.hint === "string" && /quyền|read-only|ghi/i.test(e.hint);
      });
    } finally {
      fs.chmodSync(destDir, 0o755);
    }
  });
});

test("smrsiot.pushConfig rejects ro without allowWrite with zero transport calls (unless dryRun)", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-ro");
    await assert.rejects(() => smrsiotService.pushConfig(node, { files: ["config.properties"] }), (e: any) => {
      return e instanceof DomainError && e.code === "READONLY_NODE" && e.retryWith?.allow_write === true;
    });
    assert.equal(fake.calls.length, 0);
    assert.equal(fake.uploads.length, 0);

    // dryRun on ro is allowed and makes zero transport calls
    const dry = await smrsiotService.pushConfig(node, { files: ["config.properties"], dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.restarted, false);
    assert.equal(fake.calls.length, 0);
    assert.equal(fake.uploads.length, 0);
    assert.equal(dry.files[0]!.name, "config.properties");
  });
});

test("smrsiot.pushConfig uploads, backs up, installs, and restarts", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    // runtime probes default to 200/active
    const res = await smrsiotService.pushConfig(node, { files: ["config.properties", "setup.json"], allowWrite: true, timeoutSeconds: 5 });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.equal(res.restarted, true);
    assert.equal(res.files.length, 2);
    assert.equal(fake.uploads.length, 2);
    assert.ok(fake.uploads[0]!.remotePath.includes("/tmp/genesistech-smrsiot-"));
    // backup+install script was run
    const installCalls = fake.calls.filter((c) => c.command.includes("smrsiot-config"));
    assert.ok(installCalls.length >= 2);
    assert.match(installCalls[0]!.command, /cp -a/);
    assert.match(installCalls[0]!.command, /chmod/);
    assert.ok(res.backupDir?.includes("/var/backups/genesistech-deploy/"));
  });
});

test("smrsiot.pushConfig noRestart skips restart", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    const res = await smrsiotService.pushConfig(node, { files: ["config.properties"], noRestart: true });
    assert.equal(res.restarted, false);
    assert.equal(fake.calls.some((c) => c.command.includes("systemctl restart")), false);
  });
});

test("smrc.getTelemetryStatus validates lines and parses summary", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    assert.throws(() => smrcService.getTelemetryStatus(node, { lines: 0 }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
    assert.throws(() => smrcService.getTelemetryStatus(node, { lines: 20001 }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
    assert.throws(() => smrcService.getTelemetryStatus(node, { file: "../x" }), /file không hợp lệ/);

    const log = [
      "2026-12-26 10:00:00 INFO GLOBAL_TELEMETRY_COLLECTION_JOB Starting batch collection for 2 gateways expected",
      "2026-12-26 10:00:01 INFO Source [GW-01] processed 5/5 ok",
      "2026-12-26 10:00:02 ERROR Source [GW-02] processed 1/3 Failed",
      "2026-12-26 10:00:03 INFO other line ignored",
    ].join("\n");
    fake.overrides.push({ match: "tail -n 1500", result: { stdout: log } });
    const res = smrcService.getTelemetryStatus(node);
    assert.equal(res.nodeId, "example-node");
    assert.equal(res.file, "application.log");
    assert.equal(res.lastRunAt, "2026-12-26 10:00:00");
    assert.equal(res.gatewaysExpected, 2);
    assert.equal(res.sources.length, 2);
    const gw1 = res.sources.find((s) => s.source === "GW-01")!;
    assert.equal(gw1.processed, 5);
    assert.equal(gw1.total, 5);
    assert.equal(gw1.ok, true);
    const gw2 = res.sources.find((s) => s.source === "GW-02")!;
    assert.equal(gw2.processed, 1);
    assert.equal(gw2.total, 3);
    assert.equal(gw2.ok, false);
    assert.equal(res.errorCount >= 1, true);
    assert.ok(res.recentLines.length >= 3);
  });
});

test("smrc.getContextConfig parses and redacts XML params and filters by key", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    const xml = `<?xml version='1.0' encoding='utf-8'?>
<Context>
  <Parameter name="jdbcUrl" value="jdbc:mariadb://192.0.2.10/db" override="false"/>
  <Parameter name="dbPassword" value="s3cr3t" override="false"/>
  <Environment name="apiToken" value="tok" type="java.lang.String"/>
</Context>`;
    fake.overrides.push({ match: "Catalina/localhost/ROOT.xml", result: { stdout: xml } });
    const res = smrcService.getContextConfig(node, { context: "ROOT" });
    assert.equal(res.context, "ROOT");
    const jdbc = res.params.find((p) => p.name === "jdbcUrl")!;
    assert.equal(jdbc.value, "jdbc:mariadb://192.0.2.10/db");
    assert.equal(jdbc.redacted, false);
    const pw = res.params.find((p) => p.name === "dbPassword")!;
    assert.equal(pw.value, "<REDACTED>");
    assert.equal(pw.redacted, true);
    const tok = res.params.find((p) => p.name === "apiToken")!;
    assert.equal(tok.redacted, true);

    fake.overrides.push({ match: "Catalina/localhost/ROOT.xml", result: { stdout: xml } });
    const filtered = smrcService.getContextConfig(node, { key: "jdbcUrl" });
    assert.deepEqual(filtered.params.map((p) => p.name), ["jdbcUrl"]);

    assert.throws(() => smrcService.getContextConfig(node, { context: "../bad" }), /context không hợp lệ/);
  });
});

test("smrc.setContextConfig guards ro, validates input, dryRun diffs without mutation, and writes+restarts", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    const ro = config.resolveNode("example-ro");
    const xml = `<Context>\n  <Parameter name="jdbcUrl" value="old" override="false"/>\n</Context>\n`;

    // ro guard
    await assert.rejects(() => smrcService.setContextConfig(ro, { set: { jdbcUrl: "new" } }), (e: any) => {
      return e instanceof DomainError && e.code === "READONLY_NODE" && e.retryWith?.allow_write === true;
    });
    assert.equal(fake.calls.length, 0);

    // validation
    fake.overrides.push({ match: "Catalina/localhost/ROOT.xml", result: { stdout: xml } });
    await assert.rejects(() => smrcService.setContextConfig(node, { set: {} }), /không được rỗng/);
    fake.overrides.push({ match: "Catalina/localhost/ROOT.xml", result: { stdout: xml } });
    await assert.rejects(() => smrcService.setContextConfig(node, { set: { "bad key": "x" } }), /Key không hợp lệ/);
    fake.overrides.push({ match: "Catalina/localhost/ROOT.xml", result: { stdout: xml } });
    await assert.rejects(() => smrcService.setContextConfig(node, { set: { ok: "line\nbreak" } }), /CR\/LF\/NUL/);

    // dryRun returns diff, no mutation (no upload, no install script)
    fake.overrides.push({ match: "Catalina/localhost/ROOT.xml", result: { stdout: xml } });
    const callsBefore = fake.calls.length;
    const dry = await smrcService.setContextConfig(node, { context: "ROOT", set: { jdbcUrl: "new&val\"<>" , added: "1" }, dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.restarted, false);
    const changed = dry.changes.find((c) => c.name === "jdbcUrl")!;
    assert.equal(changed.action, "update");
    assert.equal(changed.before, "old");
    assert.equal(changed.after, "new&val\"<>");
    const inserted = dry.changes.find((c) => c.name === "added")!;
    assert.equal(inserted.action, "insert");
    assert.equal(inserted.before, null);
    // no uploads and no mkdir/cp/chmod install scripts after dryRun
    assert.equal(fake.uploads.length, 0);
    const mutating = fake.calls.slice(callsBefore).filter((c) => c.command.includes("mkdir -p") || c.command.includes("cp -a") || c.command.includes("systemctl restart"));
    assert.equal(mutating.length, 0);

    // real run: backup, install 0640, restart
    fake.overrides.push({ match: "Catalina/localhost/ROOT.xml", result: { stdout: xml } });
    const res = await smrcService.setContextConfig(node, { context: "ROOT", set: { jdbcUrl: "new" }, allowWrite: true, timeoutSeconds: 5 });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, false);
    assert.equal(res.restarted, true);
    assert.ok(res.backupPath?.includes("/var/backups/genesistech-deploy/"));
    assert.equal(fake.uploads.length, 1);
    const install = fake.calls.find((c) => c.command.includes("chmod 0640") && c.command.includes("Catalina/localhost/ROOT.xml"));
    assert.ok(install, "expected install script with chmod 0640");
    assert.match(install!.command, /cp -a/);

    // invalid XML
    fake.overrides.push({ match: "Catalina/localhost/BAD.xml", result: { stdout: "<not-context/>" } });
    await assert.rejects(() => smrcService.setContextConfig(node, { context: "BAD", set: { x: "1" }, dryRun: true }), (e: any) => e instanceof DomainError && e.code === "XML_INVALID");
  });
});

test("smrc.rateLimitProbe validates input and parses status counts", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    assert.throws(() => smrcService.rateLimitProbe(node, { path: "no-slash" }), (e: any) => e instanceof DomainError && e.code === "INVALID_ARGUMENT");
    assert.throws(() => smrcService.rateLimitProbe(node, { count: 0 }), /count/);
    assert.throws(() => smrcService.rateLimitProbe(node, { count: 201 }), /count/);
    assert.throws(() => smrcService.rateLimitProbe(node, { count: 1.5 as any }), /count/);

    fake.overrides.push({
      match: "curl -s -o /dev/null",
      result: { stdout: "200\n200\n429\n429\n500\n__ELAPSED_MS__:42\n" },
    });
    const res = smrcService.rateLimitProbe(node, { path: "/api/v1/public/time", count: 5 });
    assert.equal(res.nodeId, "example-node");
    assert.equal(res.url, "http://127.0.0.1:8080/api/v1/public/time");
    assert.equal(res.count, 5);
    assert.deepEqual(res.statusCounts, { "200": 2, "429": 2, "500": 1 });
    assert.equal(res.rateLimited, true);
    assert.equal(res.elapsedMs, 42);

    // bounded count/path appear in command
    const cmd = fake.calls.find((c) => c.command.includes("curl -s -o /dev/null"))!.command;
    assert.match(cmd, /COUNT=5/);
    assert.match(cmd, /\/api\/v1\/public\/time/);
  });
});

test("smrc getContextConfig/setContextConfig use transport sudo without hardcoded sudo -n", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    fake.overrides.push({
      match: "Catalina/localhost/ROOT.xml",
      result: { stdout: '<Context><Parameter name="k1" value="v1" override="false"/></Context>' },
    });
    smrcService.getContextConfig(node);
    await smrcService.setContextConfig(node, { set: { k1: "v2" }, noRestart: true });
    for (const call of fake.calls) {
      assert.equal(call.command.includes("sudo -n"), false, `unexpected sudo -n: ${call.command}`);
      assert.equal(call.options.sudo, true, `expected sudo:true for: ${call.command}`);
    }
  });
});

test("smrcDb rejects non-readonly SQL and multi-statement queries", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    assert.equal(validateReadOnlySql("  SELECT 1; "), "SELECT 1");
    for (const bad of [
      "DELETE FROM rooms",
      "UPDATE rooms SET code='X'",
      "DROP TABLE rooms",
      "SELECT 1; DROP TABLE rooms",
      "SELECT * FROM rooms -- comment",
      "SELECT * FROM rooms INTO OUTFILE '/tmp/a'",
    ]) {
      assert.throws(
        () => smrcDbService.query(node, { sql: bad }),
        (e: unknown) => e instanceof DomainError && e.code === "INVALID_ARGUMENT",
        `expected reject for: ${bad}`,
      );
    }
    assert.equal(fake.calls.length, 0);
  });
});

test("smrcDb resolves credentials from context.xml with fallback and never leaks password", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    fake.overrides.push({
      match: "__CRED_SOURCE__",
      result: {
        stdout: [
          "__CRED_SOURCE__:context_xml:/etc/tomcat10/context.xml",
          "gateway_id\tnatural_id\tcurrent_value\tupdated_at",
          "gw-1\tTEMP-01\t26.64\t2026-12-26 10:00:00",
          "gw-1\tHUM-01\t47.7\t2026-12-26 10:00:00",
        ].join("\n"),
      },
    });
    const q = smrcDbService.query(node, { sql: "SELECT natural_id, current_value, updated_at FROM hardware_configs" });
    assert.equal(q.ok, true);
    assert.equal(q.credentialSource, "context_xml:/etc/tomcat10/context.xml");
    assert.equal(q.rowCount, 2);
    assert.equal(q.rows[0]?.natural_id, "TEMP-01");
    assert.equal(fake.calls[0]?.options.sudo, true);
    assert.equal(fake.calls[0]?.command.includes("sudo -n"), false);
    assert.match(fake.calls[0]?.command ?? "", /MYSQL_PWD=/);

    const metrics = smrcDbService.getTelemetryMetrics(node, { gatewayId: "gw-1" });
    assert.equal(metrics.count, 2);
    assert.equal(metrics.metrics[0]?.gatewayId, "gw-1");
    assert.equal(metrics.metrics[0]?.naturalId, "TEMP-01");
    assert.equal(metrics.metrics[0]?.currentValue, "26.64");
    assert.equal(metrics.metrics[0]?.extra.gateway_id, undefined);
  });
});

test("smrcAdmin enforces ro guard and dryRun across upsertRoom, deleteHardwareConfigs, triggerSetup, triggerTelemetry", async () => {
  await withFake(async (fake, { config }) => {
    const ro = config.resolveNode("example-ro");
    const rw = config.resolveNode("example-node");

    assert.throws(
      () => smrcAdminService.upsertRoom(ro, { roomCode: "R101", payload: { name: "Lab" } }),
      (e: unknown) => e instanceof DomainError && e.code === "READONLY_NODE",
    );
    assert.throws(
      () => smrcAdminService.deleteHardwareConfigs(ro, { gatewayId: "gw-1" }),
      (e: unknown) => e instanceof DomainError && e.code === "READONLY_NODE",
    );
    assert.throws(
      () => smrcAdminService.triggerSetup(ro, { gatewayId: "gw-1" }),
      (e: unknown) => e instanceof DomainError && e.code === "READONLY_NODE",
    );
    assert.throws(
      () => smrcAdminService.triggerTelemetry(ro, { gatewayId: "gw-1" }),
      (e: unknown) => e instanceof DomainError && e.code === "READONLY_NODE",
    );
    assert.equal(fake.calls.length, 0);

    const d1 = smrcAdminService.upsertRoom(ro, { roomCode: "R101", payload: { name: "Lab" }, dryRun: true });
    const d2 = smrcAdminService.deleteHardwareConfigs(ro, { gatewayId: "gw-1", dryRun: true });
    const d3 = smrcAdminService.triggerSetup(ro, { gatewayId: "gw-1", dryRun: true });
    const d4 = smrcAdminService.triggerTelemetry(ro, { gatewayId: "gw-1", dryRun: true });
    assert.equal(d1.dryRun, true);
    assert.equal(d2.dryRun, true);
    assert.equal(d3.dryRun, true);
    assert.equal(d4.dryRun, true);
    assert.match(d4.url, /\/api\/v1\/telemetries\/gateway\/gw-1$/);
    assert.equal(fake.calls.length, 0);

    fake.overrides.push({
      match: "__HTTP_STATUS__",
      result: { stdout: '__HTTP_STATUS__:200\n{"status":"ok"}\n' },
    });
    const live = smrcAdminService.triggerTelemetry(rw, { gatewayId: "gw-1" });
    assert.equal(live.ok, true);
    assert.equal(live.httpStatus, 200);
    assert.equal(fake.calls.length, 1);
  });
});

test("smrcDb missing credentials returns CONFIG_ERROR with candidates hint", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    fake.overrides.push({
      match: "__CRED_SOURCE__",
      result: { stdout: "__DB_ERROR__:MISSING_DB_CREDENTIALS\n" },
    });
    assert.throws(
      () => smrcDbService.query(node, { sql: "SELECT 1" }),
      (e: unknown) =>
        e instanceof DomainError &&
        e.code === "CONFIG_ERROR" &&
        /jdbcUrl/.test(e.hint ?? "") &&
        Array.isArray((e.details as { candidates?: unknown } | undefined)?.candidates),
    );
    assert.match(fake.calls[0]?.command ?? "", /jdbcUrl\|url/);
  });
});

test("smrc telemetry_status bounds recentLines, omits invalid lastRunAt and truncates by maxChars", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    const noise = "[job:GLOBAL_TELEMETRY_COLLECTION_JOB] [HumidityMetricServiceImpl] no timestamp";
    const log = [
      ...Array.from({ length: 80 }, (_, i) => `${noise} line-${i} ${"x".repeat(40)}`),
    ].join("\n");
    fake.overrides.push({ match: "tail -n 1500", result: { stdout: log } });
    const res = smrcService.getTelemetryStatus(node);
    assert.equal(res.lastRunAt, undefined);
    assert.equal(res.recentLines.length, 50);
    assert.equal(res.truncated, true);
    assert.equal(res.recentLines[res.recentLines.length - 1]?.includes("line-79"), true);

    const tight = smrcService.getTelemetryStatus(node, { maxChars: 300 });
    assert.equal(tight.recentLines.join("\n").length <= 300, true);
    assert.equal(tight.truncated, true);
  });
});

test("smrc context_config falls back to context.xml when ROOT.xml is absent", async () => {
  await withFake(async (fake, { config }) => {
    const node = config.resolveNode("example-node");
    const xml = '<Context><Parameter name="appMode" value="prod"/></Context>';
    fake.overrides.push({
      match: "Catalina/localhost/ROOT.xml",
      result: {
        stdout: `__CONTEXT_PATH__:/etc/tomcat10/context.xml\n${xml}`,
      },
    });
    const res = smrcService.getContextConfig(node, { context: "ROOT" });
    assert.equal(res.path, "/etc/tomcat10/context.xml");
    assert.equal(res.params[0]?.name, "appMode");
    assert.match(fake.calls[0]?.command ?? "", /\/etc\/tomcat10\/context\.xml/);

    fake.overrides.push({
      match: "Catalina/localhost/ROOT.xml",
      result: { stdout: "__CONTEXT_MISSING__\n" },
    });
    assert.throws(
      () => smrcService.getContextConfig(node, { context: "ROOT" }),
      (e: unknown) => e instanceof DomainError && e.code === "TRANSPORT_ERROR" && /context\.xml/.test(e.message),
    );
  });
});

test("smrcAdmin handles 401 with AUTH_ERROR hint and auto-signs in with env credentials", async () => {
  await withFake(async (fake, { config, root }) => {
    const node = config.resolveNode("example-node");
    fake.overrides.push({
      match: "__HTTP_STATUS__",
      result: { stdout: "__HTTP_STATUS__:401\nAuthentication required to access this resource\n" },
    });
    assert.throws(
      () => smrcAdminService.listRooms(node),
      (e: unknown) =>
        e instanceof DomainError &&
        e.code === "AUTH_ERROR" &&
        /SMRC_API_TOKEN/.test(e.hint ?? "") &&
        (e.details as { authSource?: string } | undefined)?.authSource === "none",
    );

    const prevConfig = getConfigService();
    setConfigService(
      new ConfigService({ root, env: { SMRC_API_USER: "admin", SMRC_API_PASSWORD: "secret-pw" } }),
    );
    try {
      fake.overrides.push({
        match: "__HTTP_STATUS__",
        result: (cmd) =>
          cmd.includes("/auth/signin")
            ? { stdout: '__HTTP_STATUS__:200\n{"status":200,"data":{"token":"tok-123","type":"Bearer"}}\n' }
            : { stdout: '__HTTP_STATUS__:200\n{"status":200,"data":[]}\n' },
      });
      const before = fake.calls.length;
      const ok = smrcAdminService.listRooms(node);
      assert.equal(ok.ok, true);
      assert.equal(ok.httpStatus, 200);
      assert.equal(fake.calls.length, before + 2);
      assert.match(fake.calls[before]?.command ?? "", /\/auth\/signin/);
      assert.match(fake.calls[before + 1]?.command ?? "", /tok-123/);
      assert.equal(JSON.stringify(ok).includes("secret-pw"), false);
    } finally {
      setConfigService(prevConfig);
    }
  });
});
