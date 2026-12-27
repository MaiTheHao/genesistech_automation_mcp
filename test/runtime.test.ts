import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  ConfigService,
  getConfigService,
  setConfigService,
} from "../src/modules/config/index.ts";
import type { ResolvedNode } from "../src/modules/config/index.ts";
import {
  TransportService,
  getTransportService,
  setTransportService,
} from "../src/modules/transport/index.ts";
import type {
  NodeTransport,
  RunOptions,
  RunResult,
  TransportFactory,
} from "../src/modules/transport/index.ts";
import {
  normalizeProbes,
  probeCommand,
  runtimeService,
} from "../src/modules/runtime/index.ts";
import type { ProbeResult } from "../src/modules/runtime/index.ts";
import { buildService } from "../src/modules/build/index.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function baseCluster(id: string): Record<string, unknown> {
  return {
    apiVersion: "genesistech.cluster/v1",
    id,
    description: `cluster ${id}`,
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
      logging: { files: ["catalina.out"] },
    },
  };
}

function localNode(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "genesistech.node/v2",
    id,
    role: "local",
    access: "rw",
    connection: { type: "local" },
    deploy: { war: "artifacts/shared.war", context: "ROOT", build: { type: "none" } },
    logging: { engine: "log4j2", runtimeConfigurable: false },
    probes: [],
    ...extra,
  };
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-runtime-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/nodes/alpha/local-rw.json", localNode("local-rw"));
  write(root, "config/nodes/alpha/local-ro.json", localNode("local-ro", { access: "ro" }));
  write(root, "config/nodes/alpha/probe-node.json", localNode("probe-node", {
    probes: [{ path: "health", accept: [200, 302] }],
  }));
  return { root, config: new ConfigService({ root, env: {} }) };
}

interface FakeCall {
  command: string;
  options: RunOptions;
}

interface FakeTransport {
  transport: NodeTransport;
  calls: FakeCall[];
}

function makeFake(
  node: ResolvedNode,
  handler: (command: string) => { status: number; stdout: string; stderr: string },
): FakeTransport {
  const calls: FakeCall[] = [];
  const transport: NodeTransport = {
    nodeId: node.id,
    connectionType: node.connection.type,
    run(command, options: RunOptions = {}): RunResult {
      calls.push({ command, options });
      const result = handler(command);
      if ((options.check ?? true) && result.status !== 0) {
        throw new Error(`fake transport failure (exit ${result.status})`);
      }
      return result;
    },
    runBuffer: () => Buffer.alloc(0),
    uploadFile: () => {
      throw new Error("uploadFile not used in runtime tests");
    },
    spawnStream: () => {
      throw new Error("spawnStream not used in runtime tests");
    },
  };
  return { transport, calls };
}

const readyHandler = (command: string): { status: number; stdout: string; stderr: string } => {
  if (command.includes("systemctl is-active")) return { status: 0, stdout: "active\n", stderr: "" };
  if (command.includes("curl")) return { status: 0, stdout: "200\n", stderr: "" };
  return { status: 0, stdout: "", stderr: "" };
};

async function withFakeTransport<T>(
  factory: TransportFactory,
  fn: () => Promise<T> | T,
): Promise<T> {
  const original = getTransportService();
  try {
    setTransportService(new TransportService({ factory }));
    return await fn();
  } finally {
    setTransportService(original);
  }
}

function withProcessEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const key of Object.keys(overrides)) saved.set(key, process.env[key]);
  try {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("normalizeProbes defaults to / [200] and probeCommand builds curl", () => {
  const { config } = makeFixture();
  const rw = config.resolveNode("local-rw");
  assert.deepEqual(normalizeProbes(rw), [{ path: "/", accept: [200] }]);
  const probeNode = config.resolveNode("probe-node");
  assert.deepEqual(normalizeProbes(probeNode), [{ path: "/health", accept: [200, 302] }]);
  const cmd = probeCommand(8080, "/health");
  assert.ok(cmd.includes("curl -sS -o /dev/null -w '%{http_code}' --max-time 4"));
  assert.ok(cmd.includes("http://127.0.0.1:8080/health"));
  assert.ok(cmd.includes("|| echo 000"));
});

test("runtime isActive/probes/status use transport and evaluate acceptance", async () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local-rw");
  const fake = makeFake(node, readyHandler);
  await withFakeTransport(() => fake.transport, () => {
    assert.equal(runtimeService.isActive(node), "active");
    const probes: ProbeResult[] = runtimeService.probes(node);
    assert.deepEqual(probes, [{ path: "/", code: 200, accepted: true }]);
    const status = runtimeService.status(node);
    assert.equal(status.active, "active");
    assert.equal(status.ok, true);
    assert.deepEqual(status.probes, probes);
  });
  assert.ok(
    fake.calls.some(
      (call) => call.command.includes("systemctl is-active") && call.command.includes("'tomcat10'"),
    ),
  );
  assert.ok(
    fake.calls.some(
      (call) =>
        call.command.includes("curl") && call.command.includes("http://127.0.0.1:8080/"),
    ),
  );

  const probeNode = config.resolveNode("probe-node");
  const configured = makeFake(probeNode, (command) => {
    if (command.includes("systemctl is-active")) return { status: 0, stdout: "active\n", stderr: "" };
    if (command.includes("curl")) return { status: 0, stdout: "302\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
  await withFakeTransport(() => configured.transport, () => {
    const status = runtimeService.status(probeNode);
    assert.deepEqual(status.probes, [{ path: "/health", code: 302, accepted: true }]);
    assert.equal(status.ok, true);
  });
  assert.ok(
    configured.calls.some((call) => call.command.includes("http://127.0.0.1:8080/health")),
  );

  const failing = makeFake(node, (command) => {
    if (command.includes("systemctl is-active")) return { status: 0, stdout: "active\n", stderr: "" };
    if (command.includes("curl")) return { status: 0, stdout: "500\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
  await withFakeTransport(() => failing.transport, () => {
    const status = runtimeService.status(node);
    assert.deepEqual(status.probes, [{ path: "/", code: 500, accepted: false }]);
    assert.equal(status.ok, false);
    assert.equal(status.ssh.ok, true);
    assert.equal(status.service.ok, true);
  });
});

test("status separates ssh failure from service and probe", async () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local-rw");
  const sshDown = makeFake(node, (command) => {
    if (command === "true") {
      return { status: 255, stdout: "", stderr: "ssh: connect to host timed out" };
    }
    return { status: 0, stdout: "active\n", stderr: "" };
  });
  await withFakeTransport(() => sshDown.transport, () => {
    const status = runtimeService.status(node);
    assert.equal(status.ok, false);
    assert.equal(status.ssh.ok, false);
    assert.match(status.ssh.error ?? "", /timed out/);
    assert.equal(status.service.ok, false);
    assert.equal(status.service.active, "unreachable");
    assert.deepEqual(status.probes, []);
  });
  assert.equal(sshDown.calls.length, 1);
});

test("status reports active service with failing probe reason", async () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local-rw");
  const probeFail = makeFake(node, (command) => {
    if (command === "true") return { status: 0, stdout: "", stderr: "" };
    if (command.includes("systemctl is-active")) return { status: 0, stdout: "active\n", stderr: "" };
    if (command.includes("curl")) {
      return { status: 0, stdout: "000\n", stderr: "curl: (7) Failed to connect to 127.0.0.1 port 8080" };
    }
    return { status: 0, stdout: "", stderr: "" };
  });
  await withFakeTransport(() => probeFail.transport, () => {
    const status = runtimeService.status(node);
    assert.equal(status.ok, false);
    assert.equal(status.ssh.ok, true);
    assert.equal(status.service.ok, true);
    assert.equal(status.probes[0]?.accepted, false);
    assert.equal(status.probes[0]?.code, 0);
    assert.match(status.probes[0]?.reason ?? "", /Failed to connect/);
  });
});

test("controlService emits phase progress events", async () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local-rw");
  const fake = makeFake(node, readyHandler);
  const events: Array<{ phase: string; message: string }> = [];
  await withFakeTransport(() => fake.transport, async () => {
    await runtimeService.controlService(node, "restart", {
      timeoutSeconds: 5,
      onProgress: (ev) => events.push({ phase: ev.phase, message: ev.message }),
    });
  });
  assert.ok(events.some((e) => e.phase === "control_service"));
  assert.ok(events.some((e) => e.phase === "wait_ready"));
});

test("runtime waitReady resolves when ready and throws on timeout", async () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local-rw");
  const ready = makeFake(node, readyHandler);
  await withFakeTransport(() => ready.transport, async () => {
    const result = await runtimeService.waitReady(node, 5);
    assert.equal(result.active, "active");
    assert.ok(result.elapsedSeconds >= 0);
    assert.equal(result.probes.length, 1);
    assert.equal(result.probes[0]!.accepted, true);
  });

  const inactive = makeFake(node, (command) => {
    if (command.includes("systemctl is-active")) {
      return { status: 0, stdout: "inactive\n", stderr: "" };
    }
    return { status: 0, stdout: "000\n", stderr: "" };
  });
  await withFakeTransport(() => inactive.transport, async () => {
    const started = Date.now();
    await assert.rejects(
      () => runtimeService.waitReady(node, 0),
      /Hết 0s node "local-rw" chưa ready: service=inactive probes=\/=0/,
    );
    assert.ok(Date.now() - started < 1000, "timeout 0 must not sleep");
  });
  assert.ok(inactive.calls.some((call) => call.command.includes("systemctl is-active")));
  assert.ok(inactive.calls.some((call) => call.command.includes("curl")));
});

test("runtime controlService routes start/stop via sudo and waits ready", async () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local-rw");

  const startFake = makeFake(node, readyHandler);
  await withFakeTransport(() => startFake.transport, async () => {
    const result = await runtimeService.controlService(node, "start", { timeoutSeconds: 5 });
    assert.equal(result.action, "start");
    assert.equal(result.nodeId, "local-rw");
    assert.equal(result.active, "active");
    assert.equal(result.probes?.[0]?.accepted, true);
  });
  const startCall = startFake.calls.find((call) => call.command.includes("systemctl start"));
  assert.ok(startCall, "systemctl start call expected");
  assert.equal(startCall.options.sudo, true);
  assert.ok(startFake.calls.some((call) => call.command.includes("systemctl is-active")));

  const stopFake = makeFake(node, (command) => {
    if (command.includes("systemctl stop")) return { status: 0, stdout: "", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  });
  await withFakeTransport(() => stopFake.transport, async () => {
    const result = await runtimeService.controlService(node, "stop", { timeoutSeconds: 5 });
    assert.deepEqual(result, { action: "stop", nodeId: "local-rw" });
  });
  assert.equal(stopFake.calls.length, 1);
  assert.ok(stopFake.calls[0]!.command.includes("systemctl stop 'tomcat10'"));
  assert.equal(stopFake.calls[0]!.options.sudo, true);
});

test("runtime controlService rejects ro nodes without allowWrite before transport calls", async () => {
  const { config } = makeFixture();
  const roNode = config.resolveNode("local-ro");
  const roFake = makeFake(roNode, readyHandler);
  await withFakeTransport(() => roFake.transport, async () => {
    await assert.rejects(
      () => runtimeService.controlService(roNode, "restart"),
      /access="ro".*allowWrite/,
    );
    assert.equal(roFake.calls.length, 0);

    const ok = await runtimeService.controlService(roNode, "stop", { allowWrite: true });
    assert.deepEqual(ok, { action: "stop", nodeId: "local-ro" });
  });
  assert.equal(roFake.calls.length, 1);
  assert.ok(roFake.calls[0]!.command.includes("systemctl stop"));
});

function makeBuildFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-build-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/nodes/alpha/mvn-node.json", localNode("mvn-node", {
    deploy: {
      war: "artifacts/app.war",
      context: "ROOT",
      build: {
        type: "maven",
        projectDir: "source/app",
        requiredJavaMajor: 21,
      },
      config: [],
    },
  }));
  write(root, "config/nodes/alpha/none-node.json", localNode("none-node"));
  fs.mkdirSync(path.join(root, "source/app"), { recursive: true });
  fs.mkdirSync(path.join(root, "artifacts"), { recursive: true });

  const jdkHome = path.join(root, "tools/jdk21");
  const javaBin = path.join(jdkHome, "bin/java");
  write(root, "tools/jdk21/bin/java", [
    "#!/usr/bin/env bash",
    'echo "    java.specification.version = 21" >&2',
    "exit 0",
    "",
  ].join("\n"));
  fs.chmodSync(javaBin, 0o755);

  const mavenHome = path.join(root, "tools/maven");
  const mvnBin = path.join(mavenHome, "bin/mvn");
  write(root, "tools/maven/bin/mvn", [
    "#!/usr/bin/env bash",
    'echo "fake-mvn args: $*"',
    'if [ "$FAKE_MVN_MODE" = "fail" ]; then',
    '  echo "mvn-boom" >&2',
    "  exit 2",
    "fi",
    'if [ "$FAKE_MVN_MODE" != "no-war" ]; then',
    '  printf "war-bytes" > "$FAKE_WAR_TARGET"',
    "fi",
    "exit 0",
    "",
  ].join("\n"));
  fs.chmodSync(mvnBin, 0o755);

  return { root, config: new ConfigService({ root, env: {} }) };
}

test("build none returns built=false; maven runs captured fake mvn and checks war", () => {
  const { root, config } = makeBuildFixture();
  const noneNode = config.resolveNode("none-node");
  const noneResult = buildService.build(noneNode);
  assert.deepEqual(noneResult, { built: false, warPath: noneNode.warPath, lines: [] });

  const mvnNode = config.resolveNode("mvn-node");
  const originalConfig = getConfigService();
  try {
    setConfigService(config);
    withProcessEnv(
      {
        MVN: path.join(root, "tools/maven"),
        JAVA_HOME: path.join(root, "tools/jdk21"),
        FAKE_MVN_MODE: "ok",
        FAKE_WAR_TARGET: mvnNode.warPath,
      },
      () => {
        const result = buildService.build(mvnNode, {});
        assert.equal(result.built, true);
        assert.equal(result.warPath, mvnNode.warPath);
        assert.ok(fs.existsSync(mvnNode.warPath));
        assert.ok(
          result.lines.some((line) => line.includes("fake-mvn args: -B clean package -DskipTests")),
          result.lines.join("\n"),
        );
        assert.ok(
          result.lines.some((line) => line.includes(path.join(root, "source/app"))),
          result.lines.join("\n"),
        );

        const testsResult = buildService.build(mvnNode, { withTests: true });
        assert.equal(testsResult.built, true);
        assert.ok(
          testsResult.lines.some((line) => line.includes("fake-mvn args: -B clean verify")),
          testsResult.lines.join("\n"),
        );
      },
    );
  } finally {
    setConfigService(originalConfig);
  }
});

test("build maven throws on mvn failure and missing warPath", () => {
  const { root, config } = makeBuildFixture();
  const mvnNode = config.resolveNode("mvn-node");
  const originalConfig = getConfigService();
  try {
    setConfigService(config);

    withProcessEnv(
      {
        MVN: path.join(root, "tools/maven"),
        JAVA_HOME: path.join(root, "tools/jdk21"),
        FAKE_MVN_MODE: "fail",
        FAKE_WAR_TARGET: mvnNode.warPath,
      },
      () => {
        assert.throws(
          () => buildService.build(mvnNode),
          (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.match(error.message, /mvn thất bại trên node "mvn-node" \(exit 2\)/);
            assert.match(error.message, /mvn-boom/);
            return true;
          },
        );
      },
    );

    fs.rmSync(mvnNode.warPath, { force: true });
    withProcessEnv(
      {
        MVN: path.join(root, "tools/maven"),
        JAVA_HOME: path.join(root, "tools/jdk21"),
        FAKE_MVN_MODE: "no-war",
        FAKE_WAR_TARGET: mvnNode.warPath,
      },
      () => {
        assert.throws(() => buildService.build(mvnNode), /Build xong nhưng thiếu WAR/);
      },
    );
  } finally {
    setConfigService(originalConfig);
  }
});
