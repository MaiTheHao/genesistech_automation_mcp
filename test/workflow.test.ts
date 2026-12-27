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
import { DomainError } from "../src/modules/shared/errors.ts";
import { reconfigureGatewayService } from "../src/modules/smrs/workflow.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-workflow-"));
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
    access: "rw",
    connection: { type: "local", sudoPasswordEnv: "TEST_SUDO" },
    apps: [{ name: "smrsiot", context: "smrsiot", configDir: "/etc/smrsiot" }],
    deploy: { war: "artifacts/smrsiot.war", context: "smrsiot", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
  });
  write(root, "config/nodes/lab/smrc-main.json", {
    apiVersion: "genesistech.node/v2",
    id: "smrc-main",
    role: "main",
    access: "ro",
    connection: { type: "local", sudoPasswordEnv: "TEST_SUDO" },
    apps: [{ name: "smrc", context: "ROOT" }],
    deploy: { war: "artifacts/smrc.war", context: "ROOT", build: { type: "none" } },
    logging: { engine: "log4j2", runtimeConfigurable: false },
  });
  write(root, "config/nodes/lab/files/gw-1/config.properties", "i2c.44=sht4x\n");
  write(
    root,
    "config/nodes/lab/files/gw-1/setup.json",
    JSON.stringify([{ naturalId: "TEMP-1", specificType: "SHT40", gpioPin: 44, roomCode: "R1" }]),
  );
  return { root, config: new ConfigService({ root, env: { TEST_SUDO: "pw" } }) };
}

class FakeNodeTransport implements NodeTransport {
  readonly nodeId: string;
  readonly connectionType = "local" as const;
  calls: Array<{ nodeId: string; command: string; options: RunOptions }>;
  handler: (nodeId: string, command: string) => RunResult;

  constructor(
    nodeId: string,
    calls: Array<{ nodeId: string; command: string; options: RunOptions }>,
    handler: (nodeId: string, command: string) => RunResult,
  ) {
    this.nodeId = nodeId;
    this.calls = calls;
    this.handler = handler;
  }

  run(command: string, options: RunOptions = {}): RunResult {
    this.calls.push({ nodeId: this.nodeId, command, options });
    return this.handler(this.nodeId, command);
  }

  runBuffer(): Buffer {
    return Buffer.alloc(0);
  }

  uploadFile(): void {}

  spawnStream(): never {
    throw new Error("not used");
  }
}

test("reconfigureGateway dryRun runs preflight and performs zero mutations", async () => {
  const { config } = makeFixture();
  const gw = config.resolveNode("lab/gw-1");
  const smrc = config.resolveNode("lab/smrc-main");
  const calls: Array<{ nodeId: string; command: string; options: RunOptions }> = [];
  const prevCfg = getConfigService();
  const prevTr = getTransportService();
  setConfigService(config);
  setTransportService(
    new TransportService({
      factory: (n) =>
        new FakeNodeTransport(n.id, calls, (_id, cmd) => {
          if (cmd.includes("SELECT code FROM rooms")) {
            return { status: 0, stdout: "__CRED_SOURCE__:context_xml\ncode\nR1\n", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        }),
    }),
  );
  try {
    const res = await reconfigureGatewayService.run(gw, smrc, { dryRun: true });
    assert.equal(res.ok, true);
    assert.equal(res.dryRun, true);
    assert.equal(res.steps.length, 6);
    assert.equal(res.steps[0]?.status, "ok");
    assert.equal(res.steps[1]?.status, "planned");
    // Only the read-only roomCode query ran; zero mutations on gw or smrc
    assert.equal(calls.filter((c) => c.nodeId === "gw-1").length, 0);
  } finally {
    setConfigService(prevCfg);
    setTransportService(prevTr);
  }
});

test("reconfigureGateway blocks ro node without allowWrite before any mutation", async () => {
  const { config } = makeFixture();
  const gw = config.resolveNode("lab/gw-1");
  const smrc = config.resolveNode("lab/smrc-main");
  const calls: Array<{ nodeId: string; command: string; options: RunOptions }> = [];
  const prevCfg = getConfigService();
  const prevTr = getTransportService();
  setConfigService(config);
  setTransportService(
    new TransportService({
      factory: (n) => new FakeNodeTransport(n.id, calls, () => ({ status: 0, stdout: "", stderr: "" })),
    }),
  );
  try {
    await assert.rejects(
      () => reconfigureGatewayService.run(gw, smrc, { dryRun: false }),
      (e: unknown) => e instanceof DomainError && e.code === "READONLY_NODE",
    );
    assert.equal(calls.length, 0);
  } finally {
    setConfigService(prevCfg);
    setTransportService(prevTr);
  }
});

test("reconfigureGateway executes full 6-step pipeline and reports backupDir on mid-pipeline failure", async () => {
  const { config } = makeFixture();
  const gw = config.resolveNode("lab/gw-1");
  const smrc = config.resolveNode("lab/smrc-main");
  const calls: Array<{ nodeId: string; command: string; options: RunOptions }> = [];
  let failSetup = false;

  const prevCfg = getConfigService();
  const prevTr = getTransportService();
  setConfigService(config);
  setTransportService(
    new TransportService({
      factory: (n) =>
        new FakeNodeTransport(n.id, calls, (_id, cmd) => {
          if (cmd.includes("SELECT code FROM rooms")) {
            return { status: 0, stdout: "__CRED_SOURCE__:context_xml\ncode\nR1\n", stderr: "" };
          }
          if (cmd.includes("systemctl is-active")) {
            return { status: 0, stdout: "active\n", stderr: "" };
          }
          if (cmd.includes("curl -sS -o /dev/null")) {
            return { status: 0, stdout: "200\n", stderr: "" };
          }
          if (cmd.includes("/hardware-configs/setup/gateway/gw-1")) {
            return {
              status: 0,
              stdout: failSetup ? '__HTTP_STATUS__:500\n{"error":"boom"}\n' : '__HTTP_STATUS__:200\n{"ok":true}\n',
              stderr: "",
            };
          }
          if (cmd.includes("__HTTP_STATUS__")) {
            return { status: 0, stdout: '__HTTP_STATUS__:200\n{"ok":true}\n', stderr: "" };
          }
          if (cmd.includes("SELECT natural_id")) {
            return {
              status: 0,
              stdout: "__CRED_SOURCE__:context_xml\nnatural_id\tcurrent_value\tupdated_at\nTEMP-1\t25.5\t2026-12-26 10:00:00\n",
              stderr: "",
            };
          }
          return { status: 0, stdout: "", stderr: "" };
        }),
    }),
  );
  try {
    const okRes = await reconfigureGatewayService.run(gw, smrc, { allowWrite: true, timeoutSeconds: 5 });
    assert.equal(okRes.ok, true);
    assert.ok(okRes.backupDir?.includes("smrsiot-config"));
    assert.deepEqual(
      okRes.steps.map((s) => `${s.step}:${s.status}`),
      [
        "preflight:ok",
        "push_config:ok",
        "restart_gateway:ok",
        "delete_hardware_configs:ok",
        "trigger_setup:ok",
        "verify_telemetry:ok",
      ],
    );

    failSetup = true;
    const failRes = await reconfigureGatewayService.run(gw, smrc, { allowWrite: true, timeoutSeconds: 5 });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.failedStep, "trigger_setup");
    assert.ok(failRes.backupDir?.includes("smrsiot-config"));
    assert.match(failRes.rollbackHint ?? "", /Khôi phục file backup/);
  } finally {
    setConfigService(prevCfg);
    setTransportService(prevTr);
  }
});
