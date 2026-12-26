import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { ConfigService, setConfigService } from "../src/modules/config/index.ts";
import {
  TransportService,
  setTransportService,
  type NodeTransport,
  type RunResult,
} from "../src/modules/transport/index.ts";
import { deployService, type DeployOptions, type DeployResult } from "../src/modules/deploy/index.ts";
import { DomainError } from "../src/modules/shared/errors.ts";
import {
  McpServer,
  MCP_INSTRUCTIONS,
  serveStdio,
  truncateLogTail,
} from "../src/modules/mcp/index.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET_VALUE = "super-secret-value-do-not-leak";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

const LONG_LOG_TEXT = Array.from({ length: 40 }, (_, index) => {
  const n = String(index + 1).padStart(3, "0");
  return `line-${n}-${"abcdefghij".repeat(3)}`;
}).join("\n");

const DIAG_W1_OUTPUT = [
  "__SECTION__:BUS",
  "PRESENT=1",
  "28-0000001",
  "__SECTION__:SLAVES",
  "28-0000001",
  "__SECTION__:SLAVE_DATA",
  "__DEV__:/sys/bus/w1/devices/28-0000001/w1_slave",
  "72 01 4b 46 7f ff 0e 10 57 : crc=57 YES",
  "72 01 4b 46 7f ff 0e 10 57 t=25000",
  "__ENDDEV__",
  "__SECTION__:DMESG",
  "w1_bus_master1: registered",
  "__SECTION__:DTO_FIRMWARE",
  "10:dtoverlay=w1-gpio",
  "__SECTION__:DTO_BOOT",
  "__MISSING__",
].join("\n");

const CONTEXT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<Context>
  <Parameter name="appMode" value="prod" override="false"/>
  <Parameter name="apiSecret" value="supersecret" override="false"/>
  <Environment name="JAVA_OPTS" value="x" type="java.lang.String"/>
</Context>
`;

const TELEMETRY_STATUS_LOG = [
  "2026-01-01 00:00:00 INFO Starting batch collection",
  "2026-01-01 00:00:00 INFO Source [TEMP-01] processed=2/2 ok",
  "2026-01-01 00:00:01 ERROR Source [TEMP-01] failed",
].join("\n");

function ok(stdout: string): RunResult {
  return { status: 0, stdout, stderr: "" };
}

function makeFixture(): {
  root: string;
  config: ConfigService;
  transport: TransportService;
  calls: string[];
} {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-mcp-"));
  const cluster = {
    apiVersion: "genesistech.cluster/v1",
    id: "example-cluster",
    description: "synthetic example cluster",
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
  const exampleNode = {
    apiVersion: "genesistech.node/v2",
    id: "example-node",
    role: "gateway",
    access: "rw",
    connection: {
      type: "ssh",
      host: "192.0.2.10",
      user: "deploy",
      auth: { method: "password", passwordEnv: "TEST_SSH_PASSWORD" },
    },
    apps: [
      {
        name: "smrsiot",
        role: "gateway-app",
        context: "smrsiot",
        war: "artifacts/smrsiot.war",
        configDir: "/etc/smrsiot",
        logSystem: "log4j2",
        logLevelsSupported: true,
      },
      {
        name: "smrc",
        role: "server-app",
        context: "smrc",
        war: "artifacts/smrc.war",
        configDir: "/etc/smrc",
      },
    ],
    deploy: {
      primaryApp: "smrsiot",
      war: "artifacts/example.war",
      context: "ROOT",
      build: { type: "none" },
      config: [],
    },
    logging: {
      engine: "log4j2",
      runtimeConfigurable: true,
      appName: "smrsiot",
      dropIn: "/etc/systemd/system/tomcat10.service.d/override.conf",
      keys: ["APP_LOG_LEVEL", "ROOT_LOG_LEVEL"],
    },
    probes: [{ path: "/health", accept: [200] }],
  };
  const localNode = {
    apiVersion: "genesistech.node/v2",
    id: "example-local",
    role: "local",
    access: "rw",
    connection: { type: "local" },
    apps: [{ name: "app", context: "ROOT", logSystem: "log4j2", logLevelsSupported: true }],
    deploy: {
      primaryApp: "app",
      war: "artifacts/example.war",
      context: "ROOT",
      build: { type: "none" },
      config: [],
    },
    logging: {
      engine: "log4j2",
      runtimeConfigurable: true,
      appName: "app",
      dropIn: "/etc/systemd/system/tomcat10.service.d/local.conf",
      keys: ["APP_LOG_LEVEL", "ROOT_LOG_LEVEL"],
    },
    probes: [{ path: "/health", accept: [200] }],
  };
  const readonlyNode = {
    apiVersion: "genesistech.node/v2",
    id: "example-ro",
    role: "main",
    access: "ro",
    connection: { type: "local" },
    deploy: {
      war: "artifacts/example.war",
      context: "ROOT",
      build: { type: "none" },
      config: [],
    },
    logging: {
      engine: "log4j2",
      runtimeConfigurable: true,
      appName: "app",
      dropIn: "/etc/systemd/system/tomcat10.service.d/ro.conf",
      keys: ["APP_LOG_LEVEL", "ROOT_LOG_LEVEL"],
    },
    probes: [{ path: "/health", accept: [200] }],
  };
  write(root, "config/clusters/example-cluster.json", cluster);
  write(root, "config/nodes/example-cluster/example-node.json", exampleNode);
  write(root, "config/nodes/example-cluster/example-local.json", localNode);
  write(root, "config/nodes/example-cluster/example-ro.json", readonlyNode);
  write(root, "artifacts/example.war", "dummy-example-war");
  write(root, "artifacts/smrsiot.war", "dummy-smrsiot-war");
  write(root, "artifacts/smrc.war", "dummy-smrc-war");

  const config = new ConfigService({ root, env: { TEST_SSH_PASSWORD: SECRET_VALUE } });
  const calls: string[] = [];
  const fakeTransport = (nodeId: string): NodeTransport => ({
    nodeId,
    connectionType: "local",
    run(command: string): RunResult {
      calls.push(`${nodeId}:${command}`);
      if (command.includes("systemctl is-active")) {
        return ok(nodeId === "example-ro" ? "inactive\n" : "active\n");
      }
      if (command.includes("__ELAPSED_MS__")) {
        return ok("200\n200\n429\n__ELAPSED_MS__:123\n");
      }
      if (command.includes("api/v2/telemetry")) {
        return ok(
          '__HTTP_STATUS__:200\n{"devices":[{"naturalId":"TEMP-01","temperatures":[21.5],"humidities":[50]}]}',
        );
      }
      if (command.includes("__SECTION__:BUS")) {
        return ok(DIAG_W1_OUTPUT);
      }
      if (command.includes("Catalina/localhost/")) {
        return ok(CONTEXT_XML);
      }
      if (command.includes("GLOBAL_TELEMETRY_COLLECTION_JOB")) {
        return ok(`${TELEMETRY_STATUS_LOG}\n`);
      }
      if (command.includes("journalctl")) {
        if (command.includes("TelemetryController")) {
          return ok(
            "TelemetryController reading sensors\nSHT40 temperature=21.5\nFailed to collect telemetry on TEMP-01\n",
          );
        }
        return ok("journal-line-1\njournal-line-2\n");
      }
      if (command.includes('echo "==> $f <=="')) {
        return ok(`${LONG_LOG_TEXT}\n`);
      }
      if (command.includes("[ -f \"$f\" ] && echo \"$f\"")) {
        return ok("/var/log/tomcat10/catalina.out\n");
      }
      if (command.includes('echo "BACKUP=$BACKUP"')) {
        return ok("BACKUP=/var/backups/genesistech-deploy/20260101-000000\n");
      }
      if (command.includes("unzip -l")) {
        return ok("WEB-INF/classes/log4j2.xml\n");
      }
      if (command.includes("grep -oE")) {
        return ok("-DAPP_LOG_LEVEL=INFO -DROOT_LOG_LEVEL=WARN\n");
      }
      if (command.includes("systemctl ")) {
        return ok("");
      }
      if (command.includes("curl -sS -o /dev/null -w")) {
        return ok(nodeId === "example-ro" ? "503\n" : "200\n");
      }
      if (command.trim() === "echo OK") {
        return ok("OK\n");
      }
      if (command.includes("test -d")) {
        return ok("yes\n");
      }
      if (command.includes("setup.json")) {
        return ok(
          JSON.stringify([
            {
              naturalId: "TEMP-01",
              category: "sensor",
              specificType: "temperature",
              gpioPin: 4,
              isActive: true,
              roomCode: "R1",
            },
          ]),
        );
      }
      if (command.includes("config.properties")) {
        return ok("deviceUser=u\ndevicePass=topsecretvalue\nfoo=bar\n");
      }
      return ok("");
    },
    runBuffer(): Buffer {
      return Buffer.from("");
    },
    uploadFile(localPath: string, remotePath: string): void {
      calls.push(`upload:${localPath}->${remotePath}`);
    },
    spawnStream(): never {
      throw new Error("spawnStream not expected in MCP tests");
    },
  });

  const transport = new TransportService({
    factory: (node) => fakeTransport(node.id),
  });
  return { root, config, transport, calls };
}

const fixture = makeFixture();
setConfigService(fixture.config);
setTransportService(fixture.transport);

interface ResponseLike {
  jsonrpc: string;
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: Record<string, unknown>;
}

function asResponse(value: unknown): ResponseLike {
  assert.ok(value !== null && typeof value === "object", "expected a JSON-RPC response object");
  return value as ResponseLike;
}

function contentOf(response: ResponseLike): { text: string; isError: boolean; data: any } {
  assert.equal(response.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(response.error)}`);
  const result = response.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  assert.ok(Array.isArray(result.content) && result.content.length > 0);
  assert.equal(result.content[0]?.type, "text");
  const text = result.content[0]!.text;
  return { text, isError: result.isError === true, data: JSON.parse(text) };
}

async function call(server: McpServer, name: string, args?: Record<string, unknown>): Promise<ResponseLike> {
  return asResponse(
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: args === undefined ? { name } : { name, arguments: args },
    }),
  );
}

async function readJsonResponse(
  server: McpServer,
  method: string,
  params?: Record<string, unknown>,
  id: string | number = 1,
): Promise<ResponseLike> {
  return asResponse(
    await server.handle({
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }),
  );
}

test("protocol negotiation, serverInfo, capabilities, instructions and ping", async () => {
  const server = new McpServer();
  for (const version of ["2024-11-05", "2025-03-26", "2025-06-18"]) {
    const response = await readJsonResponse(server, "initialize", {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: "test", version: "0" },
    });
    const result = response.result as {
      protocolVersion: string;
      capabilities: unknown;
      serverInfo: { name: string; version: string };
      instructions: string;
    };
    assert.equal(result.protocolVersion, version);
    assert.deepEqual(result.capabilities, {
      tools: { listChanged: false },
      resources: { subscribe: false, listChanged: false },
      prompts: { listChanged: false },
    });
    assert.deepEqual(result.serverInfo, { name: "genesistech-deploy-tool", version: "3.0.0" });
    assert.equal(result.instructions, MCP_INSTRUCTIONS);
    assert.match(result.instructions, /GenesisTech control plane/);
  }

  const unknown = await readJsonResponse(server, "initialize", { protocolVersion: "2099-01-01" });
  assert.equal((unknown.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
  const omitted = await readJsonResponse(server, "initialize");
  assert.equal((omitted.result as { protocolVersion: string }).protocolVersion, "2024-11-05");
  const badParams = await readJsonResponse(server, "initialize", undefined);
  assert.ok(badParams.result);
  const invalidInit = asResponse(await server.handle({ jsonrpc: "2.0", id: 9, method: "initialize", params: "nope" }));
  assert.equal(invalidInit.error?.code, -32602);

  assert.equal(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal(await server.handle({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }), null);
  assert.equal(await server.handle({ jsonrpc: "2.0", method: "ping" }), null);
  assert.deepEqual((await readJsonResponse(server, "ping")).result, {});
  assert.equal((await readJsonResponse(server, "unknown/method")).error?.code, -32601);
  assert.equal(
    asResponse(await server.handle({ jsonrpc: "1.0", id: 1, method: "ping" })).error?.code,
    -32600,
  );
  assert.equal(
    asResponse(await server.handle({ jsonrpc: "2.0", id: { bad: true }, method: "ping" })).error?.code,
    -32600,
  );
});

test("tools/list golden 11-tool contract, annotations, no oneOf and token budget", async () => {
  const server = new McpServer();
  const response = await readJsonResponse(server, "tools/list");
  const tools = (response.result as {
    tools: Array<{
      name: string;
      description: string;
      inputSchema: { type: string; properties?: Record<string, unknown>; additionalProperties?: boolean };
      annotations?: Record<string, unknown>;
    }>;
  }).tools;
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "app_config",
    "deploy",
    "get_log_levels",
    "health",
    "inventory",
    "logs",
    "service",
    "set_log_levels",
    "smrc",
    "smrsiot",
    "validate",
  ]);

  const readOnlyNames = [
    "inventory",
    "validate",
    "health",
    "logs",
    "get_log_levels",
    "smrsiot",
    "smrc",
  ];
  const mutatingNames = ["service", "deploy", "set_log_levels", "app_config"];
  for (const tool of tools) {
    const annotation = tool.annotations ?? {};
    if (readOnlyNames.includes(tool.name)) {
      assert.equal(annotation.readOnlyHint, true, `${tool.name} readOnlyHint`);
      assert.equal(annotation.destructiveHint, false, `${tool.name} destructiveHint`);
      assert.equal(annotation.idempotentHint, true, `${tool.name} idempotentHint`);
    } else {
      assert.ok(mutatingNames.includes(tool.name));
      assert.equal(annotation.readOnlyHint, false, `${tool.name} readOnlyHint`);
      assert.equal(annotation.destructiveHint, true, `${tool.name} destructiveHint`);
      assert.equal(annotation.idempotentHint, false, `${tool.name} idempotentHint`);
      assert.equal(annotation.openWorldHint, true, `${tool.name} openWorldHint`);
    }
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.additionalProperties, false, `${tool.name} additionalProperties`);
    assert.ok(tool.description.length > 5, `${tool.name} description`);
  }
  assert.equal(tools.find((tool) => tool.name === "inventory")?.annotations?.openWorldHint, false);
  assert.equal(tools.find((tool) => tool.name === "validate")?.annotations?.openWorldHint, false);
  for (const name of ["health", "logs", "get_log_levels", "smrsiot", "smrc"]) {
    assert.equal(tools.find((tool) => tool.name === name)?.annotations?.openWorldHint, true);
  }

  const serialized = JSON.stringify(tools);
  assert.equal(serialized.includes('"oneOf"'), false, "no tool schema may use oneOf");
  assert.equal(serialized.includes("--allow-write"), false);
  assert.ok(serialized.length < 9000, `tools/list token budget exceeded: ${serialized.length} chars`);
  const setLevels = tools.find((tool) => tool.name === "set_log_levels");
  const setSchema = setLevels?.inputSchema.properties?.set as { type?: string } | undefined;
  assert.equal(setSchema?.type, "array");
});

test("inventory compact summary, full format and secret redaction", async () => {
  const server = new McpServer();
  const summaryResponse = await call(server, "inventory");
  const summaryContent = contentOf(summaryResponse);
  assert.equal(summaryContent.text.includes(SECRET_VALUE), false);
  const summary = summaryContent.data as {
    clusters: Array<{ id: string; description?: string; nodeCount: number }>;
    nodes: Array<Record<string, unknown>>;
  };
  assert.equal(summary.clusters.length, 1);
  assert.equal(summary.clusters[0]?.id, "example-cluster");
  assert.equal(summary.clusters[0]?.nodeCount, 3);
  assert.equal(summary.nodes.length, 3);
  const nodeSummary = summary.nodes.find((node) => node.id === "example-node");
  assert.deepEqual(nodeSummary, {
    selector: "example-cluster/example-node",
    cluster: "example-cluster",
    id: "example-node",
    role: "gateway",
    access: "rw",
    connection: "ssh:192.0.2.10",
    apps: ["smrsiot", "smrc"],
    logConfigurable: true,
    secretsReady: true,
  });
  const localSummary = summary.nodes.find((node) => node.id === "example-local");
  assert.equal(localSummary?.connection, "local");

  const single = contentOf(await call(server, "inventory", { node: "example-node" }));
  assert.deepEqual(single.data, { node: nodeSummary });

  const full = contentOf(await call(server, "inventory", { node: "example-node", format: "full" }));
  assert.equal(full.text.includes(SECRET_VALUE), false);
  const fullNode = full.data.node as {
    selector: string;
    tomcat: { service: string };
    deploy: { war: string };
    connection: { type: string; host?: string };
  };
  assert.equal(fullNode.selector, "example-cluster/example-node");
  assert.equal(fullNode.tomcat.service, "tomcat10");
  assert.ok(fullNode.deploy.war.endsWith(path.join("artifacts", "example.war")));
  assert.equal(fullNode.connection.type, "ssh");
  assert.equal(fullNode.connection.host, "192.0.2.10");
  assert.equal(full.text.includes('"authPassword"'), false);
  assert.equal(full.text.includes('"sudoPassword"'), false);

  // Accept legacy alias `selector` in handlers.
  const alias = contentOf(await call(server, "inventory", { selector: "example-local" }));
  assert.equal((alias.data.node as { id: string }).id, "example-local");

  const filtered = contentOf(await call(server, "inventory", { cluster: "example-cluster" }));
  assert.equal((filtered.data.nodes as unknown[]).length, 3);
  assert.equal((filtered.data.clusters as unknown[]).length, 1);
});

test("validate and health status/verify summary/full", async () => {
  const server = new McpServer();
  const validation = contentOf(await call(server, "validate"));
  assert.equal(validation.data.ok, true);
  assert.equal(validation.data.clusters, 1);
  assert.equal(validation.data.nodes, 3);
  assert.deepEqual(validation.data.errors, []);

  const singleStatus = contentOf(await call(server, "health", { node: "example-node" }));
  assert.deepEqual(singleStatus.data, {
    ok: true,
    mode: "status",
    checked: 1,
    healthy: 1,
    failing: [],
  });

  const clusterStatus = contentOf(
    await call(server, "health", { cluster: "example-cluster", mode: "status" }),
  );
  assert.equal(clusterStatus.data.ok, false);
  assert.equal(clusterStatus.data.mode, "status");
  assert.equal(clusterStatus.data.checked, 3);
  assert.equal(clusterStatus.data.healthy, 2);
  assert.equal(clusterStatus.data.failing.length, 1);
  const failing = clusterStatus.data.failing[0] as {
    id: string;
    active?: string;
    probes?: Array<{ accepted: boolean }>;
  };
  assert.equal(failing.id, "example-ro");
  assert.equal(failing.active, "inactive");
  assert.ok(Array.isArray(failing.probes) && failing.probes.length > 0);
  assert.equal(failing.probes?.every((probe) => probe.accepted === false), true);

  const fullVerify = contentOf(
    await call(server, "health", { node: "example-node", mode: "verify", format: "full" }),
  );
  assert.equal(fullVerify.data.ok, true);
  assert.equal(fullVerify.data.mode, "verify");
  assert.equal(fullVerify.data.checked, 1);
  assert.equal(fullVerify.data.healthy, 1);
  const verifyResult = fullVerify.data.results[0] as { ok: boolean; checks: Array<{ name: string; ok: boolean }> };
  assert.equal(verifyResult.ok, true);
  assert.ok(verifyResult.checks.length >= 4);
  assert.ok(verifyResult.checks.every((check) => check.ok));

  const clusterVerify = contentOf(
    await call(server, "health", { cluster: "example-cluster", mode: "verify", format: "summary" }),
  );
  assert.equal(clusterVerify.data.ok, false);
  assert.equal(clusterVerify.data.mode, "verify");
  assert.equal(clusterVerify.data.failing[0].id, "example-ro");
  const failingChecks = clusterVerify.data.failing[0].checks as Array<{ ok: boolean }>;
  assert.ok(failingChecks.length > 0);
  assert.equal(failingChecks.every((check) => check.ok === false), true);
});

test("logs tail truncation, journal source and smrsiot_telemetry preset", async () => {
  const server = new McpServer();
  const appLogs = contentOf(
    await call(server, "logs", {
      node: "example-local",
      source: "app",
      lines: 40,
      max_chars: 200,
    }),
  );
  const appData = appLogs.data as {
    text: string;
    chars: number;
    totalChars: number;
    truncated: boolean;
    files: string[];
    source: string;
  };
  assert.equal(appData.source, "app");
  assert.equal(appData.truncated, true);
  assert.ok(appData.totalChars > 200);
  assert.equal(appData.chars, appData.text.length);
  assert.ok(appData.chars <= 200);
  assert.ok(appData.text.includes("line-040-last") || appData.text.includes("line-040"));
  assert.equal(appData.text.includes("line-001"), false);
  for (const line of appData.text.split("\n").filter(Boolean)) {
    assert.ok(line.startsWith("line-"), `tail cut must stay on line boundary: ${line}`);
  }
  assert.ok(Array.isArray(appData.files) && appData.files.length === 1);

  const journal = contentOf(
    await call(server, "logs", { node: "example-local", source: "journal", lines: 5 }),
  );
  assert.equal(journal.data.source, "journal");
  assert.equal(journal.data.journal, 5);
  assert.ok(journal.data.text.includes("journal-line-1"));
  assert.equal(journal.data.truncated, false);

  const preset = contentOf(
    await call(server, "logs", {
      node: "example-node",
      source: "journal",
      preset: "smrsiot_telemetry",
      lines: 10,
    }),
  );
  assert.equal(preset.data.source, "journal");
  assert.equal(preset.data.preset, "smrsiot_telemetry");
  assert.ok(preset.data.text.includes("TelemetryController"));
  assert.ok(preset.data.text.includes("TEMP-01"));

  const direct = truncateLogTail("a1\na2\na3\na4\n", 8);
  assert.equal(direct.truncated, true);
  assert.equal(direct.text, "a3\na4\n");
  assert.equal(direct.chars, direct.text.length);
  assert.equal(direct.totalChars, "a1\na2\na3\na4\n".length);
});

test("smrsiot devices, config redaction, diag_w1 and telemetry", async () => {
  const server = new McpServer();

  const devices = contentOf(await call(server, "smrsiot", { node: "example-node", action: "devices" }));
  assert.equal(devices.data.nodeId, "example-node");
  assert.equal(devices.data.configDir, "/etc/smrsiot");
  assert.equal(devices.data.count, 1);
  assert.equal(devices.data.devices[0].naturalId, "TEMP-01");

  const device = contentOf(
    await call(server, "smrsiot", {
      node: "example-node",
      action: "devices",
      natural_id: "TEMP-01",
    }),
  );
  assert.equal(device.data.device.naturalId, "TEMP-01");

  const config = contentOf(
    await call(server, "smrsiot", {
      node: "example-node",
      action: "config",
      files: ["config.properties"],
    }),
  );
  assert.equal(config.text.includes("topsecretvalue"), false);
  assert.equal(config.data.files[0].name, "config.properties");
  assert.equal(config.data.files[0].redacted.devicePass, "<REDACTED>");
  assert.equal(config.data.files[0].redacted.deviceUser, "u");

  const diag = contentOf(
    await call(server, "smrsiot", { node: "example-node", action: "diag_w1" }),
  );
  assert.equal(diag.data.busPresent, true);
  assert.equal(diag.data.validDevices[0].id, "28-0000001");
  assert.equal(diag.data.validDevices[0].crcOk, true);
  assert.equal(diag.data.validDevices[0].tempC, 25);
  assert.deepEqual(diag.data.findings, []);

  const telemetry = contentOf(
    await call(server, "smrsiot", { node: "example-node", action: "telemetry" }),
  );
  assert.equal(telemetry.data.ok, true);
  assert.equal(telemetry.data.httpStatus, 200);
  assert.equal(telemetry.data.deviceCount, 1);
  assert.equal(telemetry.data.empty, false);
  assert.equal(telemetry.data.devices[0].naturalId, "TEMP-01");
  assert.equal(telemetry.data.devices[0].hasTemperature, true);
  assert.equal(telemetry.data.devices[0].hasHumidity, true);

  const bad = await call(server, "smrsiot", { node: "example-node", action: "unknown" });
  assert.equal(bad.error?.code, -32602);
});

test("smrc telemetry_status, context_config redaction and rate_limit_probe", async () => {
  const server = new McpServer();

  const status = contentOf(
    await call(server, "smrc", { node: "example-node", action: "telemetry_status" }),
  );
  assert.equal(status.data.nodeId, "example-node");
  assert.equal(status.data.file, "application.log");
  assert.equal(status.data.sources.length, 1);
  assert.equal(status.data.sources[0].source, "TEMP-01");
  assert.ok(status.data.errorCount >= 1);
  assert.ok(Array.isArray(status.data.recentLines));

  const context = contentOf(
    await call(server, "smrc", { node: "example-node", action: "context_config", context: "ROOT" }),
  );
  assert.equal(context.text.includes("supersecret"), false);
  assert.equal(context.data.context, "ROOT");
  assert.ok(context.data.path.includes("Catalina/localhost/ROOT.xml"));
  const params = context.data.params as Array<{ name: string; value: string; redacted: boolean }>;
  const appMode = params.find((param) => param.name === "appMode");
  const apiSecret = params.find((param) => param.name === "apiSecret");
  assert.equal(appMode?.value, "prod");
  assert.equal(appMode?.redacted, false);
  assert.equal(apiSecret?.redacted, true);
  assert.equal(apiSecret?.value, "<REDACTED>");

  const filtered = contentOf(
    await call(server, "smrc", {
      node: "example-node",
      action: "context_config",
      context: "ROOT",
      key: "appMode",
    }),
  );
  assert.equal(filtered.data.params.length, 1);

  const probe = contentOf(
    await call(server, "smrc", {
      node: "example-node",
      action: "rate_limit_probe",
      path: "/api/v1/public/time",
      count: 3,
    }),
  );
  assert.equal(probe.data.count, 3);
  assert.deepEqual(probe.data.statusCounts, { "200": 2, "429": 1 });
  assert.equal(probe.data.rateLimited, true);
  assert.equal(probe.data.elapsedMs, 123);
  assert.ok(probe.data.url.endsWith("/api/v1/public/time"));

  const bad = await call(server, "smrc", { node: "example-node", action: "nope" });
  assert.equal(bad.error?.code, -32602);
});

test("app_config pull_smrsiot dry_run, ro guards and set_smrc_context dry_run", async () => {
  const server = new McpServer();
  const callsBefore = fixture.calls.length;

  const pull = contentOf(
    await call(server, "app_config", {
      node: "example-node",
      action: "pull_smrsiot",
      dry_run: true,
    }),
  );
  assert.equal(pull.data.ok, true);
  assert.equal(pull.data.dryRun, true);
  assert.equal(pull.data.nodeId, "example-node");
  assert.deepEqual(
    (pull.data.files as Array<{ name: string }>).map((item) => item.name),
    ["config.properties", "setup.json"],
  );
  assert.equal(fixture.calls.length, callsBefore, "pull dry_run must not call transport");

  const pushRo = contentOf(
    await call(server, "app_config", { node: "example-ro", action: "push_smrsiot" }),
  );
  assert.equal(pushRo.isError, true);
  assert.equal(pushRo.data.error.code, "READONLY_NODE");
  assert.deepEqual(pushRo.data.error.retryWith, { allow_write: true });
  assert.equal(pushRo.text.includes("--allow-write"), false);
  assert.equal(fixture.calls.length, callsBefore, "ro guard must not call transport");

  const pushRoDry = contentOf(
    await call(server, "app_config", {
      node: "example-ro",
      action: "push_smrsiot",
      dry_run: true,
    }),
  );
  assert.equal(pushRoDry.data.dryRun, true);
  assert.equal(pushRoDry.data.ok, true);
  assert.equal(fixture.calls.length, callsBefore, "push dry_run must not call transport");

  const setRo = contentOf(
    await call(server, "app_config", {
      node: "example-ro",
      action: "set_smrc_context",
      context: "ROOT",
      set: { appMode: "dev" },
    }),
  );
  assert.equal(setRo.isError, true);
  assert.equal(setRo.data.error.code, "READONLY_NODE");
  assert.deepEqual(setRo.data.error.retryWith, { allow_write: true });
  assert.equal(fixture.calls.length, callsBefore, "ro guard must not call transport");

  const setDry = contentOf(
    await call(server, "app_config", {
      node: "example-node",
      action: "set_smrc_context",
      context: "ROOT",
      set: { appMode: "dev", newKey: "x" },
      dry_run: true,
    }),
  );
  assert.equal(setDry.data.ok, true);
  assert.equal(setDry.data.dryRun, true);
  assert.equal(setDry.data.restarted, false);
  const changes = setDry.data.changes as Array<{
    name: string;
    before: string | null;
    after: string;
    action: string;
  }>;
  const modeChange = changes.find((item) => item.name === "appMode");
  const insertChange = changes.find((item) => item.name === "newKey");
  assert.deepEqual(modeChange, { name: "appMode", before: "prod", after: "dev", action: "update" });
  assert.deepEqual(insertChange, { name: "newKey", before: null, after: "x", action: "insert" });
  assert.equal(fixture.calls.length, callsBefore + 1, "dry_run reads XML only");
  assert.equal(
    fixture.calls.slice(callsBefore + 1).some((entry) => entry.startsWith("upload:")),
    false,
  );

  const bad = await call(server, "app_config", { node: "example-node", action: "nope" });
  assert.equal(bad.error?.code, -32602);
});

test("deploy dry_run, hybrid app deploy, strips lines[] and ro guard", async () => {
  const server = new McpServer();
  const callsBefore = fixture.calls.length;

  const plan = contentOf(
    await call(server, "deploy", { node: "example-local", dry_run: true }),
  );
  assert.equal(plan.data.dryRun, true);
  assert.equal(plan.data.nodeId, "example-local");
  assert.equal(plan.data.cluster, "example-cluster");
  assert.equal(plan.data.context, "ROOT");
  assert.ok(plan.data.warPath.endsWith(path.join("artifacts", "example.war")));
  assert.ok(plan.data.remoteWar.endsWith(path.join("webapps", "ROOT.war")));
  assert.deepEqual(plan.data.configs, []);
  assert.equal(plan.data.backupDir, "/var/backups/genesistech-deploy");
  assert.equal("lines" in plan.data, false);
  assert.equal("app" in plan.data, false);
  assert.equal(fixture.calls.length, callsBefore, "deploy dry_run must not call transport");

  const hybrid = contentOf(
    await call(server, "deploy", { node: "example-node", app: "smrc", dry_run: true }),
  );
  assert.equal(hybrid.data.app, "smrc");
  assert.equal(hybrid.data.context, "smrc");
  assert.ok(hybrid.data.warPath.endsWith(path.join("artifacts", "smrc.war")));
  assert.ok(hybrid.data.remoteWar.endsWith(path.join("webapps", "smrc.war")));
  assert.equal("lines" in hybrid.data, false);
  assert.equal(fixture.calls.length, callsBefore, "hybrid dry_run must not call transport");

  const actual = contentOf(await call(server, "deploy", { node: "example-local" }));
  assert.equal(actual.data.dryRun, false);
  assert.equal(actual.data.nodeId, "example-local");
  assert.equal(typeof actual.data.warBytes, "number");
  assert.ok((actual.data.warBytes as number) > 0);
  assert.equal(actual.data.backupPath, "/var/backups/genesistech-deploy/20260101-000000");
  assert.equal("backupDir" in actual.data, false);
  assert.ok(Array.isArray(actual.data.probes));
  assert.equal(typeof actual.data.elapsedSeconds, "number");
  assert.equal("lines" in actual.data, false);
  assert.ok(fixture.calls.length > callsBefore);

  const callsBeforeRo = fixture.calls.length;
  const readonlyDeploy = contentOf(await call(server, "deploy", { node: "example-ro" }));
  assert.equal(readonlyDeploy.isError, true);
  assert.equal(readonlyDeploy.data.error.code, "READONLY_NODE");
  assert.deepEqual(readonlyDeploy.data.error.retryWith, { allow_write: true });
  assert.equal(readonlyDeploy.text.includes("--allow-write"), false);
  assert.equal(fixture.calls.length, callsBeforeRo, "ro deploy rejection must not call transport");

  const badApp = contentOf(
    await call(server, "deploy", { node: "example-node", app: "missing", dry_run: true }),
  );
  assert.equal(badApp.isError, true);
  assert.equal(badApp.data.error.code, "APP_NOT_FOUND");
});

test("service, get_log_levels and set_log_levels (array set, strips lines)", async () => {
  const server = new McpServer();

  const callsBefore = fixture.calls.length;
  const plan = contentOf(
    await call(server, "service", { node: "example-local", action: "restart", dry_run: true }),
  );
  assert.equal(plan.data.dryRun, true);
  assert.equal(plan.data.action, "restart");
  assert.equal(plan.data.nodeId, "example-local");
  assert.equal(plan.data.service, "tomcat10");
  assert.equal(plan.data.timeoutSeconds, 180);
  assert.equal(fixture.calls.length, callsBefore, "service dry_run must not call transport");

  const restarted = contentOf(
    await call(server, "service", { node: "example-local", action: "restart" }),
  );
  assert.equal(restarted.data.dryRun, false);
  assert.equal(restarted.data.action, "restart");
  assert.equal(restarted.data.nodeId, "example-local");
  assert.equal(restarted.data.active, "active");
  assert.equal(restarted.data.probes[0].accepted, true);
  assert.ok(fixture.calls.length > callsBefore);

  const badAction = await call(server, "service", { node: "example-local", action: "reload" });
  assert.equal(badAction.error?.code, -32602);

  const levels = contentOf(await call(server, "get_log_levels", { node: "example-local" }));
  assert.equal(levels.data.nodeId, "example-local");
  assert.equal(levels.data.contractEngine, "log4j2");
  assert.equal(levels.data.actualEngine, "log4j2");
  assert.equal(levels.data.runtimeConfigurable, true);
  assert.deepEqual(levels.data.current, { APP_LOG_LEVEL: "INFO", ROOT_LOG_LEVEL: "WARN" });
  assert.deepEqual(levels.data.warnings, []);

  const setPlan = contentOf(
    await call(server, "set_log_levels", {
      node: "example-local",
      preset: "dev",
      set: ["APP_LOG_LEVEL=DEBUG"],
      dry_run: true,
    }),
  );
  assert.equal(setPlan.data.dryRun, true);
  assert.equal(setPlan.data.nodeId, "example-local");
  assert.equal(setPlan.data.before.APP_LOG_LEVEL, "INFO");
  assert.equal(setPlan.data.after.APP_LOG_LEVEL, "DEBUG");
  assert.equal(setPlan.data.after.ROOT_LOG_LEVEL, "INFO");
  assert.ok(setPlan.data.dropInPath.endsWith("local.conf"));
  assert.equal(setPlan.data.restarted, false);
  assert.equal("lines" in setPlan.data, false);
  assert.equal("probes" in setPlan.data, false);

  const setAsString = await call(server, "set_log_levels", {
    node: "example-local",
    set: "APP_LOG_LEVEL=DEBUG",
    dry_run: true,
  });
  assert.equal(setAsString.error?.code, -32602);

  const callsBeforeRo = fixture.calls.length;
  const roApply = contentOf(
    await call(server, "set_log_levels", {
      node: "example-ro",
      preset: "dev",
    }),
  );
  assert.equal(roApply.isError, true);
  assert.equal(roApply.data.error.code, "READONLY_NODE");
  assert.deepEqual(roApply.data.error.retryWith, { allow_write: true });
  assert.equal(fixture.calls.length, callsBeforeRo);
});

test("resources list, templates, read inventory/node/schemas and -32002 unknown", async () => {
  const server = new McpServer();

  const list = await readJsonResponse(server, "resources/list");
  const resources = (list.result as {
    resources: Array<{ uri: string; name: string; title: string; mimeType: string }>;
  }).resources;
  assert.deepEqual(
    resources.map((item) => ({
      uri: item.uri,
      name: item.name,
      title: item.title,
      mimeType: item.mimeType,
    })),
    [
      {
        uri: "genesistech://inventory",
        name: "inventory",
        title: "Cluster & Node Inventory",
        mimeType: "application/json",
      },
      {
        uri: "genesistech://schemas/cluster",
        name: "cluster-schema",
        title: "Cluster Config Schema",
        mimeType: "application/json",
      },
      {
        uri: "genesistech://schemas/node",
        name: "node-schema",
        title: "Node Config Schema",
        mimeType: "application/json",
      },
    ],
  );

  const templates = await readJsonResponse(server, "resources/templates/list");
  assert.deepEqual(
    (templates.result as { resourceTemplates: unknown[] }).resourceTemplates,
    [
      {
        uriTemplate: "genesistech://node/{cluster}/{id}",
        name: "node",
        title: "Node Config",
        mimeType: "application/json",
      },
    ],
  );

  const inventory = await readJsonResponse(server, "resources/read", { uri: "genesistech://inventory" });
  const inventoryContent = (inventory.result as {
    contents: Array<{ uri: string; mimeType: string; text: string }>;
  }).contents[0]!;
  assert.equal(inventoryContent.uri, "genesistech://inventory");
  assert.equal(inventoryContent.mimeType, "application/json");
  assert.equal(inventoryContent.text.includes(SECRET_VALUE), false);
  const inventoryData = JSON.parse(inventoryContent.text) as {
    clusters: unknown[];
    nodes: Array<{ connection: string; id: string }>;
  };
  assert.equal(inventoryData.clusters.length, 1);
  assert.equal(inventoryData.nodes.length, 3);
  assert.equal(inventoryData.nodes.find((node) => node.id === "example-node")?.connection, "ssh:192.0.2.10");

  const node = await readJsonResponse(server, "resources/read", {
    uri: "genesistech://node/example-cluster/example-node",
  });
  const nodeContent = (node.result as {
    contents: Array<{ uri: string; mimeType: string; text: string }>;
  }).contents[0]!;
  assert.equal(nodeContent.text.includes(SECRET_VALUE), false);
  assert.equal(nodeContent.text.includes('"authPassword"'), false);
  const nodeData = JSON.parse(nodeContent.text) as {
    selector: string;
    secrets: { authResolved: boolean; sudoResolved: boolean };
  };
  assert.equal(nodeData.selector, "example-cluster/example-node");
  assert.equal(nodeData.secrets.authResolved, true);
  assert.equal(nodeData.secrets.sudoResolved, true);

  const clusterSchema = await readJsonResponse(server, "resources/read", {
    uri: "genesistech://schemas/cluster",
  });
  const clusterSchemaText = (clusterSchema.result as {
    contents: Array<{ mimeType: string; text: string }>;
  }).contents[0]!;
  assert.equal(clusterSchemaText.mimeType, "application/json");
  assert.equal(JSON.parse(clusterSchemaText.text).$id, "genesistech.cluster/v1");

  const nodeSchema = await readJsonResponse(server, "resources/read", {
    uri: "genesistech://schemas/node",
  });
  const nodeSchemaText = (nodeSchema.result as {
    contents: Array<{ mimeType: string; text: string }>;
  }).contents[0]!;
  assert.equal(nodeSchemaText.mimeType, "application/json");
  assert.equal(JSON.parse(nodeSchemaText.text).$id, "genesistech.node/v2");

  const unknown = await readJsonResponse(server, "resources/read", { uri: "genesistech://nope" });
  assert.equal(unknown.error?.code, -32002);
  assert.deepEqual(unknown.error?.data, { code: "UNKNOWN_RESOURCE" });

  const unknownNode = await readJsonResponse(server, "resources/read", {
    uri: "genesistech://node/example-cluster/missing",
  });
  assert.equal(unknownNode.error?.code, -32002);

  const missingUri = await readJsonResponse(server, "resources/read", {});
  assert.equal(missingUri.error?.code, -32602);
});

test("prompts list/get all four workflow prompts and missing arg errors", async () => {
  const server = new McpServer();
  const list = await readJsonResponse(server, "prompts/list");
  const prompts = (list.result as {
    prompts: Array<{ name: string; description: string; arguments: Array<{ name: string; required?: boolean }> }>;
  }).prompts;
  assert.deepEqual(
    prompts.map((prompt) => prompt.name).sort(),
    ["adjust-log-levels", "diagnose-smrsiot", "safe-deploy", "triage-node"],
  );
  const safeDeploy = prompts.find((prompt) => prompt.name === "safe-deploy");
  assert.deepEqual(
    safeDeploy?.arguments.map((arg) => arg.name),
    ["node", "app", "artifact", "context", "with_config"],
  );
  assert.equal(safeDeploy?.arguments.find((arg) => arg.name === "node")?.required, true);

  const samples: Array<{ name: string; args: Record<string, string>; expects: string[] }> = [
    {
      name: "safe-deploy",
      args: { node: "example-node", app: "smrc", artifact: "artifacts/smrc.war", context: "smrc", with_config: "true" },
      expects: ["inventory", "deploy", "health", "logs", "dry_run=true"],
    },
    {
      name: "triage-node",
      args: { node: "example-node" },
      expects: ["health", "logs", "get_log_levels", "mode=\"verify\""],
    },
    {
      name: "adjust-log-levels",
      args: { node: "example-node", preset: "dev", set: "APP_LOG_LEVEL=DEBUG" },
      expects: ["inventory", "get_log_levels", "set_log_levels", "dry_run=true", "allow_write=true"],
    },
    {
      name: "diagnose-smrsiot",
      args: { node: "example-node", natural_id: "TEMP-01" },
      expects: ["inventory", "health", "logs", "smrsiot", "smrsiot_telemetry", "diag_w1"],
    },
  ];

  for (const sample of samples) {
    const response = await readJsonResponse(server, "prompts/get", {
      name: sample.name,
      arguments: sample.args,
    });
    const result = response.result as {
      description: string;
      messages: Array<{ role: string; content: { type: string; text: string } }>;
    };
    assert.equal(typeof result.description, "string");
    assert.equal(result.messages.length, 1);
    assert.equal(result.messages[0]?.role, "user");
    assert.equal(result.messages[0]?.content.type, "text");
    const text = result.messages[0]!.content.text;
    const bullets = text.split("\n").filter((line) => line.startsWith("- "));
    assert.ok(bullets.length >= 5 && bullets.length <= 7, `${sample.name} bullet count ${bullets.length}`);
    for (const expected of sample.expects) {
      assert.ok(text.includes(expected), `${sample.name} should mention ${expected}`);
    }
  }

  for (const name of ["safe-deploy", "triage-node", "adjust-log-levels", "diagnose-smrsiot"]) {
    const missing = await readJsonResponse(server, "prompts/get", { name, arguments: {} });
    assert.equal(missing.error?.code, -32602, `${name} missing node`);
    assert.deepEqual(missing.error?.data, { code: "INVALID_ARGUMENT" });
  }
  const unknown = await readJsonResponse(server, "prompts/get", { name: "nope", arguments: { node: "example-node" } });
  assert.equal(unknown.error?.code, -32602);
  const missingName = await readJsonResponse(server, "prompts/get", {});
  assert.equal(missingName.error?.code, -32602);
});

test("GENESISTECH_MCP_LEGACY_TOOLS=1 opt-in aliases delegate to v3 handlers", async () => {
  const server = new McpServer();
  const previous = process.env.GENESISTECH_MCP_LEGACY_TOOLS;
  try {
    delete process.env.GENESISTECH_MCP_LEGACY_TOOLS;
    const base = await readJsonResponse(server, "tools/list");
    assert.equal((base.result as { tools: unknown[] }).tools.length, 11);

    process.env.GENESISTECH_MCP_LEGACY_TOOLS = "1";
    const legacy = await readJsonResponse(server, "tools/list");
    const tools = (legacy.result as { tools: Array<{ name: string }> }).tools;
    assert.equal(tools.length, 20);
    for (const alias of [
      "list_clusters",
      "list_nodes",
      "get_node",
      "validate_config",
      "verify_node",
      "node_status",
      "service_control",
      "deploy_node",
      "get_logs",
    ]) {
      assert.ok(tools.some((tool) => tool.name === alias), `missing legacy alias ${alias}`);
    }
    assert.equal(JSON.stringify(tools).includes('"oneOf"'), false);

    const clusters = contentOf(await call(server, "list_clusters"));
    assert.equal(clusters.data.length, 1);
    assert.equal(clusters.data[0].id, "example-cluster");
    assert.equal(clusters.data[0].nodeCount, 3);

    const nodes = contentOf(await call(server, "list_nodes", { cluster: "example-cluster" }));
    assert.equal(nodes.data.length, 3);
    assert.ok(nodes.data[0].selector.startsWith("example-cluster/"));

    const node = contentOf(await call(server, "get_node", { selector: "example-node" }));
    assert.equal(node.data.selector, "example-cluster/example-node");
    assert.equal(node.text.includes(SECRET_VALUE), false);

    const validation = contentOf(await call(server, "validate_config"));
    assert.equal(validation.data.ok, true);

    const verify = contentOf(await call(server, "verify_node", { selector: "example-node" }));
    assert.equal(verify.data.ok, true);
    assert.ok(Array.isArray(verify.data.results));

    const status = contentOf(await call(server, "node_status", { selector: "example-local" }));
    assert.equal(status.data.ok, true);
    assert.equal(status.data.results[0].status.active, "active");

    const logs = contentOf(await call(server, "get_logs", { selector: "example-local", journal: true }));
    assert.equal(logs.data.journal, 80);
    assert.ok(logs.data.text.includes("journal-line-1"));

    const badJournal = await call(server, "get_logs", { selector: "example-local", journal: "many" });
    assert.equal(badJournal.error?.code, -32602);

    const servicePlan = contentOf(
      await call(server, "service_control", {
        selector: "example-local",
        action: "restart",
        dry_run: true,
      }),
    );
    assert.equal(servicePlan.data.dryRun, true);

    const deployPlan = contentOf(
      await call(server, "deploy_node", { selector: "example-local", dry_run: true }),
    );
    assert.equal(deployPlan.data.dryRun, true);
    assert.equal("lines" in deployPlan.data, false);
  } finally {
    if (previous === undefined) delete process.env.GENESISTECH_MCP_LEGACY_TOOLS;
    else process.env.GENESISTECH_MCP_LEGACY_TOOLS = previous;
  }
});

interface StdioHarness {
  input: PassThrough;
  output: PassThrough;
  errors: PassThrough;
  lines: ResponseLike[];
  errorText: () => string;
}

function createStdioHarness(): StdioHarness {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors = new PassThrough();
  const lines: ResponseLike[] = [];
  let buffer = "";
  let errorBuffer = "";
  output.setEncoding("utf8");
  errors.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line.trim()) lines.push(JSON.parse(line) as ResponseLike);
      newline = buffer.indexOf("\n");
    }
  });
  errors.on("data", (chunk: string) => {
    errorBuffer += chunk;
  });
  serveStdio({ input, output, errorOutput: errors });
  return { input, output, errors, lines, errorText: () => errorBuffer };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function fakeDeployResult(overrides: Partial<DeployResult> = {}): DeployResult {
  return {
    dryRun: false,
    nodeId: "example-node",
    cluster: "example-cluster",
    warPath: "/tmp/example.war",
    context: "ROOT",
    remoteWar: "/var/lib/tomcat10/webapps/ROOT.war",
    configs: [],
    backupDir: "/var/backups/genesistech-deploy",
    backupPath: "/var/backups/genesistech-deploy/20260101-000000",
    warBytes: 10,
    probes: [{ path: "/", code: 200, accepted: true }],
    elapsedSeconds: 0.1,
    lines: ["internal-lines-should-not-leak"],
    ...overrides,
  };
}

test("concurrent stdio dispatch, ping while slow in-flight, progress notifications and cancellation", async () => {
  const harness = createStdioHarness();
  const originalDeploy = deployService.deploy;
  try {
    let releaseSlow!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    let slowStarted = false;
    deployService.deploy = async (
      _selector: string,
      options: DeployOptions = {},
    ): Promise<DeployResult> => {
      slowStarted = true;
      options.onProgress?.({ phase: "start", message: "planning", nodeId: "example-node" });
      await gate;
      options.onProgress?.({ phase: "done", message: "applying", nodeId: "example-node" });
      return fakeDeployResult({ app: options.app });
    };

    harness.input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: {
          name: "deploy",
          arguments: { node: "example-node", dry_run: false },
          _meta: { progressToken: "tok-1" },
        },
      })}\n`,
    );
    await waitFor(() => (slowStarted ? true : undefined));

    harness.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" })}\n`);
    const pong = await waitFor(() => harness.lines.find((line) => line.id === 11));
    assert.deepEqual(pong.result, {});
    assert.equal(
      harness.lines.some((line) => line.id === 10),
      false,
      "slow request must still be in flight when ping responds",
    );

    releaseSlow();
    const slow = await waitFor(() => harness.lines.find((line) => line.id === 10));
    const slowContent = contentOf(slow);
    assert.equal(slowContent.data.dryRun, false);
    assert.equal("lines" in slowContent.data, false);

    const progress = harness.lines.filter(
      (line) =>
        line.method === "notifications/progress" &&
        line.params?.progressToken === "tok-1",
    );
    assert.ok(progress.length >= 2, "expected progress notifications");
    assert.deepEqual(
      progress.map((line) => line.params?.progress),
      [1, 2],
    );
    assert.equal(progress[0]?.params?.message, "planning");
    assert.equal(progress[1]?.params?.message, "applying");

    let cancelWaiting = false;
    deployService.deploy = async (
      _selector: string,
      options: DeployOptions = {},
    ): Promise<DeployResult> => {
      cancelWaiting = true;
      options.onProgress?.({ phase: "wait", message: "waiting for cancel", nodeId: "example-node" });
      await new Promise<never>((_resolve, reject) => {
        const abort = (): void =>
          reject(new DomainError("CANCELLED", "Operation cancelled"));
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener("abort", abort, { once: true });
      });
      return fakeDeployResult();
    };

    harness.input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: { name: "deploy", arguments: { node: "example-node" } },
      })}\n`,
    );
    await waitFor(() => (cancelWaiting ? true : undefined));
    harness.input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 12 },
      })}\n`,
    );
    harness.input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 13, method: "ping" })}\n`);
    const afterCancel = await waitFor(() => harness.lines.find((line) => line.id === 13));
    assert.deepEqual(afterCancel.result, {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(
      harness.lines.some((line) => line.id === 12),
      false,
      "cancelled request must not produce a response",
    );
  } finally {
    deployService.deploy = originalDeploy;
    harness.input.end();
  }
});

test("spawned node src/mcp.ts stdio handshake keeps stdout strictly JSON-RPC", async () => {
  const child = spawn(process.execPath, ["src/mcp.ts"], {
    cwd: repoRoot,
    env: { ...process.env, GENESISTECH_MCP_LEGACY_TOOLS: "" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });

  const responses: ResponseLike[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out waiting for MCP handshake; stdout=${stdout} stderr=${stderr}`));
    }, 20000);
    const finish = (): void => {
      clearTimeout(timer);
      resolve();
    };
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", () => {
      if (responses.length >= 2) finish();
      else {
        clearTimeout(timer);
        reject(new Error(`child closed early; stdout=${stdout} stderr=${stderr}`));
      }
    });
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        assert.ok(line.trimStart().startsWith("{"), `stdout line is not JSON: ${line}`);
        const parsed = JSON.parse(line) as ResponseLike;
        assert.equal(parsed.jsonrpc, "2.0");
        responses.push(parsed);
      }
      if (responses.length >= 2) {
        child.stdin.end();
      }
    });
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18" },
      })}\n`,
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  });

  assert.equal(responses.length, 2);
  const init = responses.find((response) => response.id === 1);
  const list = responses.find((response) => response.id === 2);
  const initResult = init?.result as {
    protocolVersion: string;
    serverInfo: { name: string; version: string };
    instructions: string;
  };
  assert.equal(initResult.protocolVersion, "2025-06-18");
  assert.equal(initResult.serverInfo.name, "genesistech-deploy-tool");
  assert.equal(initResult.serverInfo.version, "3.0.0");
  assert.equal(initResult.instructions, MCP_INSTRUCTIONS);
  const listedTools = (list?.result as { tools: Array<{ name: string }> }).tools;
  assert.equal(listedTools.length, 11);
  assert.equal(stderr.includes("ReferenceError"), false);
  assert.equal(stdout.trim(), "");
});
