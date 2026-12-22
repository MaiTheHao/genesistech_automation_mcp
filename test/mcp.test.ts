import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ConfigService, getConfigService, setConfigService } from "../src/modules/config/index.ts";
import { TransportService, getTransportService, setTransportService } from "../src/modules/transport/index.ts";
import { McpServer } from "../src/modules/mcp/index.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SECRET_VALUE = "super-secret-value-do-not-leak";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function makeFixture(): { root: string; config: ConfigService; transport: TransportService; calls: string[] } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-mcp-"));
  const cluster = {
    apiVersion: "genesistech.cluster/v1",
    id: "alpha",
    description: "synthetic alpha cluster",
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
  };
  const local = {
    apiVersion: "genesistech.node/v2",
    id: "local-a",
    role: "app",
    access: "rw",
    connection: { type: "local" },
    apps: [{ name: "app", role: "server", context: "ROOT", logSystem: "log4j2", logLevelsSupported: true }],
    deploy: { primaryApp: "app", war: "artifacts/shared.war", context: "ROOT", build: { type: "none" } },
    logging: {
      engine: "log4j2",
      runtimeConfigurable: true,
      appName: "app",
      dropIn: "/etc/systemd/system/tomcat10.service.d/override.conf",
      keys: ["APP_LOG_LEVEL", "ROOT_LOG_LEVEL"],
    },
    probes: [{ path: "/", accept: [200] }],
  };
  const sshNode = {
    apiVersion: "genesistech.node/v2",
    id: "ssh-pass",
    role: "gateway",
    access: "rw",
    connection: {
      type: "ssh",
      host: "192.0.2.10",
      user: "deploy",
      auth: { method: "password", passwordEnv: "TEST_SSH_PASSWORD" },
    },
    deploy: { war: "artifacts/shared.war", context: "app", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
  };
  const readonlyNode = {
    apiVersion: "genesistech.node/v2",
    id: "ro-node",
    role: "main",
    access: "ro",
    connection: { type: "local" },
    deploy: { war: "artifacts/shared.war", context: "ROOT", build: { type: "none" } },
    logging: { engine: "log4j2", runtimeConfigurable: false },
  };
  write(root, "config/clusters/alpha.json", cluster);
  write(root, "config/nodes/alpha/local-a.json", local);
  write(root, "config/nodes/alpha/ssh-pass.json", sshNode);
  write(root, "config/nodes/alpha/ro-node.json", readonlyNode);
  write(root, "artifacts/shared.war", "dummy-war-bytes");

  const config = new ConfigService({ root, env: { TEST_SSH_PASSWORD: SECRET_VALUE } });
  const calls: string[] = [];
  const transport = new TransportService({
    factory: (node) => ({
      nodeId: node.id,
      connectionType: node.connection.type,
      run(command: string) {
        calls.push(command);
        return { status: 0, stdout: "active\n", stderr: "" };
      },
      runBuffer() {
        return Buffer.from("");
      },
      uploadFile() {
        calls.push("upload");
      },
      spawnStream(): never {
        throw new Error("spawnStream not expected in MCP tests");
      },
    }),
  });
  return { root, config, transport, calls };
}

const fixture = makeFixture();
const previousConfig = getConfigService();
const previousTransport = getTransportService();
setConfigService(fixture.config);
setTransportService(fixture.transport);

interface ResponseLike {
  jsonrpc: string;
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string };
}

function asResponse(value: unknown): ResponseLike {
  assert.ok(value !== null && typeof value === "object", "expected a JSON-RPC response object");
  return value as ResponseLike;
}

function contentOf(response: ResponseLike): { text: string; isError: boolean } {
  assert.equal(response.error, undefined, `unexpected JSON-RPC error: ${JSON.stringify(response.error)}`);
  const result = response.result as { content: Array<{ type: string; text: string }>; isError?: boolean };
  assert.ok(Array.isArray(result.content) && result.content.length > 0);
  assert.equal(result.content[0]?.type, "text");
  return { text: result.content[0]!.text, isError: result.isError === true };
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

test("initialize echoes protocolVersion, default protocol, ping, notifications ignored, unknown method", async () => {
  const server = new McpServer();

  const init = asResponse(
    await server.handle({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "0" } },
    }),
  );
  const initResult = init.result as {
    protocolVersion: string;
    capabilities: { tools: Record<string, unknown> };
    serverInfo: { name: string; version: string };
  };
  assert.equal(initResult.protocolVersion, "2025-03-26");
  assert.deepEqual(initResult.capabilities.tools, {});
  assert.equal(initResult.serverInfo.name, "genesistech-deploy-tool");
  assert.equal(typeof initResult.serverInfo.version, "string");

  const defaultInit = asResponse(await server.handle({ jsonrpc: "2.0", id: 2, method: "initialize" }));
  assert.equal((defaultInit.result as { protocolVersion: string }).protocolVersion, "2024-11-05");

  const badInit = asResponse(
    await server.handle({ jsonrpc: "2.0", id: 3, method: "initialize", params: "nope" }),
  );
  assert.equal(badInit.error?.code, -32602);

  assert.equal(await server.handle({ jsonrpc: "2.0", method: "notifications/initialized" }), null);
  assert.equal(await server.handle({ jsonrpc: "2.0", method: "ping" }), null);

  const ping = asResponse(await server.handle({ jsonrpc: "2.0", id: 4, method: "ping" }));
  assert.deepEqual(ping.result, {});

  const unknown = asResponse(await server.handle({ jsonrpc: "2.0", id: 5, method: "does/not/exist" }));
  assert.equal(unknown.error?.code, -32601);
  assert.match(unknown.error?.message ?? "", /does\/not\/exist/);

  const invalidRequest = asResponse(await server.handle({ jsonrpc: "1.0", id: 6, method: "ping" }));
  assert.equal(invalidRequest.error?.code, -32600);
});

test("tools/list exposes the expected tool set with schemas", async () => {
  const server = new McpServer();
  const response = asResponse(await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const tools = (response.result as {
    tools: Array<{ name: string; description: string; inputSchema: { type: string; properties?: Record<string, unknown> } }>;
  }).tools;
  const names = tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "deploy_node",
    "get_log_levels",
    "get_logs",
    "get_node",
    "list_clusters",
    "list_nodes",
    "node_status",
    "service_control",
    "set_log_levels",
    "validate_config",
    "verify_node",
  ]);
  for (const tool of tools) {
    assert.ok(tool.description.length > 10, `${tool.name} needs a description`);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(typeof tool.inputSchema.properties, "object");
  }
  const deployTool = tools.find((tool) => tool.name === "deploy_node");
  assert.match(deployTool?.description ?? "", /dry_run defaults to false/);
});

test("tools/call list_clusters, list_nodes, get_node redacts secrets", async () => {
  const server = new McpServer();

  const clusters = JSON.parse(contentOf(await call(server, "list_clusters")).text) as Array<{
    id: string;
    description: string;
    nodeCount: number;
  }>;
  assert.ok(Array.isArray(clusters));
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]?.id, "alpha");
  assert.equal(clusters[0]?.nodeCount, 3);

  const nodes = JSON.parse(contentOf(await call(server, "list_nodes")).text) as Array<{
    selector: string;
    cluster: string;
    id: string;
  }>;
  assert.equal(nodes.length, 3);
  assert.deepEqual(nodes.map((node) => node.selector).sort(), [
    "alpha/local-a",
    "alpha/ro-node",
    "alpha/ssh-pass",
  ]);

  const filtered = JSON.parse(contentOf(await call(server, "list_nodes", { cluster: "alpha" })).text) as unknown[];
  assert.equal(filtered.length, 3);

  const nodeResponse = await call(server, "get_node", { selector: "ssh-pass" });
  const nodeContent = contentOf(nodeResponse);
  assert.equal(nodeContent.text.includes(SECRET_VALUE), false, "secret value must not leak");
  const node = JSON.parse(nodeContent.text) as {
    selector: string;
    id: string;
    cluster: string;
    secrets: { authResolved: boolean; sudoResolved: boolean };
    connection: { type: string; authMethod?: string; passwordEnv?: string };
  };
  assert.equal(node.selector, "alpha/ssh-pass");
  assert.equal(node.id, "ssh-pass");
  assert.equal(node.cluster, "alpha");
  assert.equal(node.secrets.authResolved, true);
  assert.equal(node.connection.type, "ssh");
  assert.equal(node.connection.authMethod, "password");
  assert.equal(node.connection.passwordEnv, "TEST_SSH_PASSWORD");
  assert.equal(nodeContent.text.includes('"authPassword"'), false);
  assert.equal(nodeContent.text.includes('"sudoPassword"'), false);

  const missingSelector = await call(server, "get_node", {});
  assert.equal(missingSelector.error?.code, -32602);

  const domainError = await call(server, "get_node", { selector: "missing-node" });
  const domainContent = contentOf(domainError);
  assert.equal(domainContent.isError, true);
  assert.match(domainContent.text, /không tồn tại/);
  assert.equal(domainError.error, undefined);
});

test("tools/call validate_config, get_log_levels, set_log_levels dry-run", async () => {
  const server = new McpServer();

  const validation = JSON.parse(contentOf(await call(server, "validate_config")).text) as {
    ok: boolean;
    clusters: number;
    nodes: number;
    errors: unknown[];
  };
  assert.equal(validation.ok, true);
  assert.equal(validation.nodes, 3);
  assert.deepEqual(validation.errors, []);

  const levels = JSON.parse(contentOf(await call(server, "get_log_levels", { selector: "local-a" })).text) as {
    nodeId: string;
    contractEngine: string;
    runtimeConfigurable: boolean;
    keys: string[];
    current: Record<string, string>;
    warnings: string[];
  };
  assert.equal(levels.nodeId, "local-a");
  assert.equal(levels.contractEngine, "log4j2");
  assert.equal(levels.runtimeConfigurable, true);
  assert.ok(Array.isArray(levels.keys) && levels.keys.length > 0);
  assert.equal(typeof levels.current, "object");
  assert.ok(Array.isArray(levels.warnings));

  const applied = JSON.parse(
    contentOf(
      await call(server, "set_log_levels", {
        selector: "local-a",
        preset: "dev",
        set: "APP_LOG_LEVEL=DEBUG",
        dry_run: true,
      }),
    ).text,
  ) as { dryRun: boolean; nodeId: string; after: Record<string, string>; lines: string[] };
  assert.equal(applied.dryRun, true);
  assert.equal(applied.nodeId, "local-a");
  assert.equal(applied.after.APP_LOG_LEVEL, "DEBUG");
  assert.ok(applied.lines.length > 0);

  const invalidPreset = await call(server, "set_log_levels", {
    selector: "local-a",
    preset: "nope",
    dry_run: true,
  });
  const invalidContent = contentOf(invalidPreset);
  assert.equal(invalidContent.isError, true);
  assert.match(invalidContent.text, /preset "nope"/);
});

test("tools/call get_logs journal and tail shape", async () => {
  const server = new McpServer();

  const journal = JSON.parse(contentOf(await call(server, "get_logs", { selector: "local-a", journal: 42 })).text) as {
    text: string;
    journal: number;
  };
  assert.equal(typeof journal.text, "string");
  assert.equal(journal.journal, 42);

  const journalDefault = JSON.parse(
    contentOf(await call(server, "get_logs", { selector: "local-a", journal: true })).text,
  ) as { journal: number };
  assert.equal(journalDefault.journal, 80);

  const tail = JSON.parse(contentOf(await call(server, "get_logs", { selector: "local-a", lines: 10 })).text) as {
    text: string;
    files: string[];
  };
  assert.equal(typeof tail.text, "string");
  assert.ok(Array.isArray(tail.files));

  const badJournal = await call(server, "get_logs", { selector: "local-a", journal: "many" });
  assert.equal(badJournal.error?.code, -32602);
});

test("tools/call service_control and deploy_node respect dry_run and readonly rules", async () => {
  const server = new McpServer();
  const callsBefore = fixture.calls.length;

  const servicePlan = JSON.parse(
    contentOf(
      await call(server, "service_control", { selector: "local-a", action: "restart", dry_run: true }),
    ).text,
  ) as { dryRun: boolean; action: string; nodeId: string; service: string; timeoutSeconds: number };
  assert.equal(servicePlan.dryRun, true);
  assert.equal(servicePlan.action, "restart");
  assert.equal(servicePlan.nodeId, "local-a");
  assert.equal(servicePlan.service, "tomcat10");
  assert.equal(servicePlan.timeoutSeconds, 180);
  assert.equal(fixture.calls.length, callsBefore, "service dry_run must not call transport");

  const readonlyService = contentOf(
    await call(server, "service_control", { selector: "ro-node", action: "restart" }),
  );
  assert.equal(readonlyService.isError, true);
  assert.match(readonlyService.text, /access="ro"|allow-write|allowWrite/);
  assert.equal(fixture.calls.length, callsBefore, "readonly rejection must not call transport");

  const badAction = await call(server, "service_control", { selector: "local-a", action: "reload" });
  assert.equal(badAction.error?.code, -32602);

  const deployPlan = JSON.parse(
    contentOf(await call(server, "deploy_node", { selector: "local-a", dry_run: true })).text,
  ) as { dryRun: boolean; nodeId: string; warPath: string; context: string; lines: string[] };
  assert.equal(deployPlan.dryRun, true);
  assert.equal(deployPlan.nodeId, "local-a");
  assert.ok(deployPlan.warPath.endsWith(path.join("artifacts", "shared.war")));
  assert.equal(deployPlan.context, "ROOT");
  assert.ok(deployPlan.lines.length > 0);
  assert.equal(fixture.calls.length, callsBefore, "deploy dry_run must not call transport");

  const readonlyDeploy = contentOf(await call(server, "deploy_node", { selector: "ro-node" }));
  assert.equal(readonlyDeploy.isError, true);
  assert.match(readonlyDeploy.text, /access="ro"|allow-write|allowWrite/);
  assert.equal(fixture.calls.length, callsBefore, "readonly deploy rejection must not call transport");
});

test("tools/call unknown tool and bad params are protocol errors", async () => {
  const server = new McpServer();
  const unknownTool = asResponse(
    await server.handle({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "nope" } }),
  );
  assert.equal(unknownTool.error?.code, -32602);

  const missingName = asResponse(
    await server.handle({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} }),
  );
  assert.equal(missingName.error?.code, -32602);

  const badArguments = asResponse(
    await server.handle({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_nodes", arguments: "nope" },
    }),
  );
  assert.equal(badArguments.error?.code, -32602);

  const missingParams = asResponse(await server.handle({ jsonrpc: "2.0", id: 4, method: "tools/call" }));
  assert.equal(missingParams.error?.code, -32602);
});

test("mcp stdio entry speaks newline-delimited JSON-RPC and keeps stdout protocol-only", async () => {
  const child = spawn(process.execPath, ["src/mcp.ts"], {
    cwd: repoRoot,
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
      reject(new Error(`timed out waiting for MCP responses; stdout=${stdout} stderr=${stderr}`));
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
    });
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        responses.push(JSON.parse(line) as ResponseLike);
      }
      if (responses.length >= 2) {
        child.stdin.end();
      }
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } })}\n`,
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  });

  assert.equal(responses.length, 2);
  assert.equal(responses[0]?.id, 1);
  assert.equal((responses[0]?.result as { serverInfo?: { name: string } }).serverInfo?.name, "genesistech-deploy-tool");
  const toolsResult = responses[1]?.result as { tools?: Array<{ name: string }> };
  assert.equal(toolsResult.tools?.length, 11);
  assert.equal(stderr.includes("ReferenceError"), false);
  // Restore services for completeness in case future tests share this process.
  setConfigService(previousConfig);
  setTransportService(previousTransport);
  void repoRoot;
});
