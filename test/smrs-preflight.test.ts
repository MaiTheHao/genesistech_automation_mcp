import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ConfigService,
  getConfigService,
  setConfigService,
} from "../src/modules/config/index.ts";
import {
  TransportService,
  getTransportService,
  setTransportService,
  type NodeTransport,
  type RunOptions,
  type RunResult,
} from "../src/modules/transport/index.ts";
import { smrsiotService } from "../src/modules/smrs/smrsiot.ts";
import { smrsiotPreflightService } from "../src/modules/smrs/preflight.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-preflight-"));
  write(root, "config/clusters/lab.json", {
    apiVersion: "genesistech.cluster/v1",
    id: "lab",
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
        sudoMode: "password",
      },
      deploy: { backupDir: "/var/backups/genesistech-deploy" },
      logging: { files: ["catalina.out"] },
    },
  });
  write(root, "config/nodes/lab/gw-1.json", {
    apiVersion: "genesistech.node/v2",
    id: "gw-1",
    role: "gateway",
    connection: {
      type: "ssh",
      host: "192.0.2.20",
      user: "deploy",
      auth: { method: "password", passwordEnv: "TEST_SSH_PASS" },
      sudoPasswordEnv: "TEST_SUDO_PASS",
    },
    apps: [{ name: "smrsiot", context: "smrsiot", configDir: "/etc/smrsiot" }],
    deploy: { war: "artifacts/smrsiot.war", context: "smrsiot", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
  });
  return {
    root,
    config: new ConfigService({
      root,
      env: { TEST_SSH_PASS: "p1", TEST_SUDO_PASS: "p2" },
    }),
  };
}

class RecordingTransport implements NodeTransport {
  readonly nodeId = "gw-1";
  readonly connectionType = "ssh" as const;
  calls: Array<{ command: string; options: RunOptions }> = [];
  uploads: Array<{ localPath: string; remotePath: string }> = [];
  handler: (command: string) => RunResult;

  constructor(handler: (command: string) => RunResult) {
    this.handler = handler;
  }

  run(command: string, options: RunOptions = {}): RunResult {
    this.calls.push({ command, options });
    return this.handler(command);
  }

  runBuffer(command: string, sudo = false): Buffer {
    this.calls.push({ command, options: { sudo } });
    return Buffer.from(this.handler(command).stdout, "utf8");
  }

  uploadFile(localPath: string, remotePath: string): void {
    this.uploads.push({ localPath, remotePath });
  }

  spawnStream(): never {
    throw new Error("not used");
  }
}

test("smrsiot methods route sudo through transport options without hardcoded sudo -n", async () => {
  const { root, config } = makeFixture();
  write(root, "config/nodes/lab/files/gw-1/config.properties", "i2c.44=sht4x\n");
  write(root, "config/nodes/lab/files/gw-1/setup.json", JSON.stringify([{ naturalId: "DEV1" }]));
  const node = config.resolveNode("lab/gw-1");
  const fake = new RecordingTransport((cmd) => {
    if (cmd.includes("setup.json") && cmd.startsWith("cat ")) {
      return { status: 0, stdout: JSON.stringify([{ naturalId: "DEV1" }]), stderr: "" };
    }
    if (cmd.includes("config.properties") && cmd.startsWith("cat ")) {
      return { status: 0, stdout: "i2c.44=sht4x\n", stderr: "" };
    }
    if (cmd.includes("__SECTION__:BUSES")) {
      return { status: 0, stdout: "__SECTION__:BUSES\n/dev/i2c-1\n__SECTION__:DETECT\n__AVAILABLE__:1\n__SECTION__:CFG\ni2c.44=sht4x\n__SECTION__:JOURNAL\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  });

  const prevCfg = getConfigService();
  const prevTr = getTransportService();
  setConfigService(config);
  setTransportService(new TransportService({ factory: () => fake }));
  try {
    smrsiotService.getConfig(node);
    smrsiotService.getDevices(node);
    smrsiotService.diagI2c(node, { bus: 1 });
    smrsiotService.pullConfig(node, { files: ["setup.json"] });
    await smrsiotService.pushConfig(node, { files: ["setup.json"], noRestart: true });
  } finally {
    setConfigService(prevCfg);
    setTransportService(prevTr);
  }

  assert.ok(fake.calls.length >= 5);
  for (const call of fake.calls) {
    assert.equal(call.command.includes("sudo -n"), false, `hardcoded sudo -n in: ${call.command}`);
    assert.equal(call.options.sudo, true, `expected sudo:true for: ${call.command}`);
  }
});

test("preflight passes valid I2C mapping and unique naturalIds", () => {
  const { root, config } = makeFixture();
  write(root, "config/nodes/lab/files/gw-1/config.properties", "i2c.23=bh1750\ni2c.44=sht4x\n");
  write(
    root,
    "config/nodes/lab/files/gw-1/setup.json",
    JSON.stringify([
      { naturalId: "LUX-01", specificType: "BH1750", gpioPin: 23, roomCode: "ROOM-A" },
      { naturalId: "TEMP-01", specificType: "SHT40", gpioPin: "44", roomCode: "ROOM-A" },
    ]),
  );
  const node = config.resolveNode("lab/gw-1");
  const prevCfg = getConfigService();
  setConfigService(config);
  try {
    const res = smrsiotPreflightService.validate(node, {
      source: "local",
      knownRoomCodes: ["ROOM-A", "ROOM-B"],
    });
    assert.equal(res.ok, true);
    assert.equal(res.deviceCount, 2);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(res.warnings, []);
  } finally {
    setConfigService(prevCfg);
  }
});

test("preflight detects missing i2c entry, duplicate naturalId, bus pin 2/3 misuse, and unknown roomCode", () => {
  const { root, config } = makeFixture();
  write(root, "config/nodes/lab/files/gw-1/config.properties", "i2c.44=bh1750\n");
  write(
    root,
    "config/nodes/lab/files/gw-1/setup.json",
    JSON.stringify([
      { naturalId: "DUP-1", specificType: "BH1750", gpioPin: 23, roomCode: "MISSING-ROOM" },
      { naturalId: "DUP-1", specificType: "SHT40", gpioPin: 2, roomCode: "ROOM-A" },
      { naturalId: "MISMATCH-1", specificType: "SHT40", gpioPin: 44, roomCode: "ROOM-A" },
    ]),
  );
  const node = config.resolveNode("lab/gw-1");
  const prevCfg = getConfigService();
  setConfigService(config);
  try {
    const res = smrsiotPreflightService.validate(node, {
      source: "local",
      knownRoomCodes: ["ROOM-A"],
    });
    assert.equal(res.ok, false);
    const errorCodes = res.errors.map((e) => e.code);
    assert.ok(errorCodes.includes("MISSING_I2C_CONFIG"));
    assert.ok(errorCodes.includes("DUPLICATE_NATURAL_ID"));
    assert.ok(errorCodes.includes("I2C_BUS_PIN_MISUSE"));
    assert.ok(errorCodes.includes("UNKNOWN_ROOM_CODE"));
    assert.ok(res.warnings.some((w) => w.code === "I2C_DRIVER_MISMATCH"));
  } finally {
    setConfigService(prevCfg);
  }
});
