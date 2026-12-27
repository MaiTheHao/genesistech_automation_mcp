import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "../src/cli/args.ts";
import { usage, renderStatus } from "../src/cli/render.ts";
import { ConfigService } from "../src/modules/config/index.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runCli(args: string[]): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["src/cli.ts", ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: result.status ?? -1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("parseArgs: deploy flags and inline values", () => {
  const parsed = parseArgs([
    "deploy",
    "alpha/app",
    "--cluster",
    "alpha",
    "--artifact=artifacts/x.war",
    "--context",
    "app",
    "--with-config",
    "--no-build",
    "--with-tests",
    "--timeout",
    "120",
    "--dry-run",
    "--allow-write",
    "--json",
  ]);
  assert.equal(parsed.command, "deploy");
  assert.equal(parsed.selector, "alpha/app");
  assert.equal(parsed.help, false);
  assert.equal(parsed.options.cluster, "alpha");
  assert.equal(parsed.options.artifact, "artifacts/x.war");
  assert.equal(parsed.options.context, "app");
  assert.equal(parsed.options.withConfig, true);
  assert.equal(parsed.options.noBuild, true);
  assert.equal(parsed.options.withTests, true);
  assert.equal(parsed.options.timeout, 120);
  assert.equal(parsed.options.dryRun, true);
  assert.equal(parsed.options.allowWrite, true);
  assert.equal(parsed.options.json, true);
});

test("parseArgs: list, clusters, node-info, validate, verify, status selectors", () => {
  const list = parseArgs(["list", "--cluster", "alpha", "--json"]);
  assert.equal(list.command, "list");
  assert.equal(list.selector, undefined);
  assert.equal(list.options.cluster, "alpha");
  assert.equal(list.options.json, true);

  const clusters = parseArgs(["clusters", "--json"]);
  assert.equal(clusters.command, "clusters");
  assert.equal(clusters.options.json, true);

  const nodeInfoAll = parseArgs(["node-info"]);
  assert.equal(nodeInfoAll.command, "node-info");
  assert.equal(nodeInfoAll.selector, undefined);

  const nodeInfoOne = parseArgs(["node-info", "alpha/app", "--cluster=alpha"]);
  assert.equal(nodeInfoOne.selector, "alpha/app");
  assert.equal(nodeInfoOne.options.cluster, "alpha");

  const validate = parseArgs(["validate", "--json"]);
  assert.equal(validate.command, "validate");
  assert.equal(validate.options.json, true);

  const verify = parseArgs(["verify", "--cluster", "beta", "--json"]);
  assert.equal(verify.selector, undefined);
  assert.equal(verify.options.cluster, "beta");
  assert.equal(verify.options.json, true);

  const verifyOne = parseArgs(["verify", "alpha/app"]);
  assert.equal(verifyOne.selector, "alpha/app");

  const status = parseArgs(["status", "app", "--cluster", "alpha"]);
  assert.equal(status.command, "status");
  assert.equal(status.selector, "app");
  assert.equal(status.options.cluster, "alpha");
});

test("parseArgs: service commands and dry-run flags", () => {
  const start = parseArgs(["start", "app", "--timeout", "30", "--dry-run", "--allow-write"]);
  assert.equal(start.command, "start");
  assert.equal(start.selector, "app");
  assert.equal(start.options.timeout, 30);
  assert.equal(start.options.dryRun, true);
  assert.equal(start.options.allowWrite, true);

  const stop = parseArgs(["stop", "alpha/app"]);
  assert.equal(stop.command, "stop");
  assert.equal(stop.selector, "alpha/app");

  const restart = parseArgs(["restart", "app", "--timeout=45"]);
  assert.equal(restart.command, "restart");
  assert.equal(restart.options.timeout, 45);
});

test("parseArgs: logs flags including optional journal count", () => {
  const logs = parseArgs([
    "logs",
    "app",
    "--lines",
    "50",
    "--grep",
    "ERROR",
    "--follow",
    "--file",
    "a.log,b.log",
  ]);
  assert.equal(logs.command, "logs");
  assert.equal(logs.selector, "app");
  assert.equal(logs.options.lines, 50);
  assert.equal(logs.options.grep, "ERROR");
  assert.equal(logs.options.follow, true);
  assert.equal(logs.options.file, "a.log,b.log");

  const journalDefault = parseArgs(["logs", "app", "--journal"]);
  assert.equal(journalDefault.options.journal, 80);

  const journalCount = parseArgs(["logs", "app", "--journal", "25"]);
  assert.equal(journalCount.options.journal, 25);

  const journalInline = parseArgs(["logs", "app", "--journal=7"]);
  assert.equal(journalInline.options.journal, 7);

  const journalBeforeSelector = parseArgs(["logs", "--journal", "12", "app"]);
  assert.equal(journalBeforeSelector.options.journal, 12);
  assert.equal(journalBeforeSelector.selector, "app");

  const fetch = parseArgs(["logs", "app", "--fetch", "out/logs", "--lines=30"]);
  assert.equal(fetch.options.fetch, "out/logs");
  assert.equal(fetch.options.lines, 30);

  const fileAndCluster = parseArgs(["logs", "app", "--cluster", "alpha", "--file", "application.log"]);
  assert.equal(fileAndCluster.options.cluster, "alpha");
  assert.equal(fileAndCluster.options.file, "application.log");
});

test("parseArgs: log-levels with repeatable --set and alias command", () => {
  const show = parseArgs(["log-levels", "app", "--show"]);
  assert.equal(show.command, "log-levels");
  assert.equal(show.options.show, true);

  const apply = parseArgs([
    "loglevels",
    "app",
    "--preset",
    "dev",
    "--set",
    "APP_LOG_LEVEL=DEBUG",
    "--set=ROOT_LOG_LEVEL=INFO",
    "--no-restart",
    "--dry-run",
    "--allow-write",
  ]);
  assert.equal(apply.command, "loglevels");
  assert.equal(apply.options.preset, "dev");
  assert.deepEqual(apply.options.set, ["APP_LOG_LEVEL=DEBUG", "ROOT_LOG_LEVEL=INFO"]);
  assert.equal(apply.options.noRestart, true);
  assert.equal(apply.options.dryRun, true);
  assert.equal(apply.options.allowWrite, true);
});

test("parseArgs: help and error cases", () => {
  assert.equal(parseArgs(["--help"]).help, true);
  assert.equal(parseArgs(["list", "-h"]).help, true);
  assert.equal(parseArgs(["deploy", "--help", "app"]).help, true);

  assert.throws(() => parseArgs(["--bogus"]), /Option không hỗ trợ: --bogus/);
  assert.throws(() => parseArgs(["--cluster"]), /Thiếu giá trị cho --cluster/);
  assert.throws(() => parseArgs(["list", "--cluster", "--json"]), /Thiếu giá trị cho --cluster/);
  assert.throws(() => parseArgs(["deploy", "app", "--timeout", "abc"]), /số nguyên >= 0/);
  assert.throws(() => parseArgs(["logs", "app", "--lines", "-1"]), /số nguyên >= 0/);
  assert.throws(() => parseArgs(["logs", "app", "--journal=abc"]), /số nguyên >= 0/);
  assert.throws(() => parseArgs(["list", "app", "extra"]), /Tham số thừa/);
});

test("usage text is generic with placeholders and no node data", () => {
  const text = usage();
  assert.match(text, /<cluster>/);
  assert.match(text, /<node>/);
  assert.match(text, /<cluster>\/<node>/);
  assert.match(text, /--cluster <cluster>/);
  assert.match(text, /log-levels/);
  assert.match(text, /node-info/);
  assert.match(text, /validate/);
  assert.equal(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/.test(text), false, "usage must not contain IPs");
  const config = new ConfigService();
  for (const node of config.describeNodes()) {
    assert.equal(text.includes(node.id), false, `usage must not hardcode node id ${node.id}`);
    if (node.connection.host) assert.equal(text.includes(node.connection.host), false);
    if (node.connection.user) assert.equal(text.includes(node.connection.user), false);
  }
});

test("CLI spawned: --help is generic and exit 0", () => {
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /<cluster>/);
  assert.match(help.stdout, /<node>/);
  assert.equal(help.stderr, "");
  const config = new ConfigService();
  for (const node of config.describeNodes()) {
    assert.equal(help.stdout.includes(node.id), false);
    if (node.connection.host) assert.equal(help.stdout.includes(node.connection.host), false);
  }
});

test("CLI spawned: node-info always JSON, redacted, single and all", (t) => {
  const config = new ConfigService();
  if (config.listNodes().length === 0) {
    t.skip("config/nodes is private/gitignored — no local config present");
    return;
  }
  const expected = config.describeNodes();
  const all = runCli(["node-info"]);
  assert.equal(all.status, 0, all.stderr);
  assert.equal(all.stderr, "");
  const parsed = JSON.parse(all.stdout) as { nodes: Array<Record<string, unknown>> };
  assert.ok(Array.isArray(parsed.nodes));
  assert.equal(parsed.nodes.length, expected.length);
  for (const node of parsed.nodes) {
    assert.equal(typeof node.selector, "string");
    assert.equal(typeof node.cluster, "string");
    assert.equal(typeof node.id, "string");
    const secrets = node.secrets as Record<string, unknown>;
    assert.equal(typeof secrets.authResolved, "boolean");
    assert.equal(typeof secrets.sudoResolved, "boolean");
    const text = JSON.stringify(node);
    assert.equal(text.includes('"authPassword"'), false);
    assert.equal(text.includes('"sudoPassword"'), false);
    assert.equal(/"password"\s*:/.test(text), false, "inline password value must not leak");
    assert.equal(/"passphrase"\s*:/.test(text), false, "inline passphrase must not leak");
    assert.equal('password' in node, false);
    const connection = node.connection as Record<string, unknown>;
    assert.equal('password' in connection, false);
    assert.equal('sudoPassword' in connection, false);
    const tomcat = node.tomcat as Record<string, unknown>;
    assert.equal('sudoPassword' in tomcat, false);
  }
  const first = parsed.nodes[0];
  assert.ok(first);
  const single = runCli(["node-info", String(first.selector)]);
  assert.equal(single.status, 0, single.stderr);
  const node = JSON.parse(single.stdout) as Record<string, unknown>;
  assert.equal(node.selector, first.selector);
  assert.equal(node.id, first.id);
  assert.equal(node.cluster, first.cluster);
});

test("CLI spawned: list/clusters/show/validate JSON shapes", (t) => {
  const config = new ConfigService();
  if (config.listNodes().length === 0) {
    t.skip("config/clusters & config/nodes are private/gitignored — no local config present");
    return;
  }
  const expectedNodes = config.describeNodes();

  const list = runCli(["list", "--json"]);
  assert.equal(list.status, 0, list.stderr);
  const listJson = JSON.parse(list.stdout) as {
    clusters: Array<{ id: string; description: string; nodeCount: number }>;
    nodes: Array<{ selector: string; cluster: string }>;
  };
  assert.ok(Array.isArray(listJson.clusters));
  assert.equal(listJson.nodes.length, expectedNodes.length);
  for (const cluster of listJson.clusters) {
    assert.equal(typeof cluster.id, "string");
    assert.equal(typeof cluster.description, "string");
    assert.equal(typeof cluster.nodeCount, "number");
    assert.ok(cluster.nodeCount >= 1);
  }

  const firstCluster = listJson.clusters[0];
  assert.ok(firstCluster);
  const scoped = runCli(["list", "--cluster", firstCluster.id, "--json"]);
  assert.equal(scoped.status, 0, scoped.stderr);
  const scopedJson = JSON.parse(scoped.stdout) as {
    clusters: Array<{ id: string }>;
    nodes: Array<{ cluster: string }>;
  };
  assert.equal(scopedJson.clusters.length, 1);
  assert.equal(scopedJson.clusters[0]?.id, firstCluster.id);
  assert.ok(scopedJson.nodes.length > 0);
  assert.ok(scopedJson.nodes.every((node) => node.cluster === firstCluster.id));

  const clusters = runCli(["clusters", "--json"]);
  assert.equal(clusters.status, 0, clusters.stderr);
  const clustersJson = JSON.parse(clusters.stdout) as Array<{ id: string; nodeCount: number }>;
  assert.ok(Array.isArray(clustersJson));
  assert.deepEqual(
    clustersJson.map((cluster) => cluster.id).sort(),
    config.listClusters().map((cluster) => cluster.id).sort(),
  );

  const firstNode = expectedNodes[0];
  assert.ok(firstNode);
  const showHuman = runCli(["show", firstNode.selector]);
  assert.equal(showHuman.status, 0, showHuman.stderr);
  assert.match(showHuman.stdout, /Node /);
  assert.match(showHuman.stdout, /access/);

  const showJson = runCli(["show", firstNode.selector, "--json"]);
  assert.equal(showJson.status, 0, showJson.stderr);
  const shown = JSON.parse(showJson.stdout) as { id: string; selector: string; access: string };
  assert.equal(shown.id, firstNode.id);
  assert.equal(shown.selector, firstNode.selector);
  assert.equal(shown.access, firstNode.access);

  const validate = runCli(["validate", "--json"]);
  assert.equal(validate.status, 0, validate.stderr);
  const validation = JSON.parse(validate.stdout) as { ok: boolean; clusters: number; nodes: number; errors: unknown[] };
  assert.equal(validation.ok, true);
  assert.ok(validation.clusters >= 1);
  assert.equal(validation.nodes, expectedNodes.length);
  assert.deepEqual(validation.errors, []);
});

test("CLI spawned: errors go to stderr with fail marker and exit 1", () => {
  const unknown = runCli(["no-such-command"]);
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /\n  fail  Command không hỗ trợ: no-such-command/);
  assert.equal(unknown.stdout, "");

  const missingSelector = runCli(["show"]);
  assert.equal(missingSelector.status, 1);
  assert.match(missingSelector.stderr, /\n  fail  Thiếu <selector>/);

  const badOption = runCli(["list", "--bogus"]);
  assert.equal(badOption.status, 1);
  assert.match(badOption.stderr, /\n  fail  Option không hỗ trợ: --bogus/);

  const noCommand = runCli([]);
  assert.equal(noCommand.status, 1);
  assert.match(noCommand.stdout, /Usage:/);
});

test("parseArgs parses new commands and flags (smrsiot, smrc, smrc-db, smrc-admin, app-config, reconfigure-gateway, logs filters)", () => {
  const p1 = parseArgs([
    "smrc-db",
    "lab/main",
    "--action",
    "query",
    "--sql",
    "SELECT 1",
    "--limit",
    "20",
  ]);
  assert.equal(p1.command, "smrc-db");
  assert.equal(p1.selector, "lab/main");
  assert.equal(p1.options.action, "query");
  assert.equal(p1.options.sql, "SELECT 1");
  assert.equal(p1.options.limit, 20);

  const p2 = parseArgs([
    "reconfigure-gateway",
    "lab/gw1",
    "--smrc-node",
    "lab/main",
    "--files",
    "setup.json,config.properties",
    "--dry-run",
    "--allow-write",
  ]);
  assert.equal(p2.command, "reconfigure-gateway");
  assert.equal(p2.options.smrcNode, "lab/main");
  assert.deepEqual(p2.options.files, ["setup.json", "config.properties"]);
  assert.equal(p2.options.dryRun, true);
  assert.equal(p2.options.allowWrite, true);

  const p3 = parseArgs([
    "logs",
    "lab/main",
    "--since",
    "2026-12-26 10:00:00",
    "--context-lines",
    "3",
    "--ignore-case",
    "--trace-id",
    "tr-1",
    "--ip",
    "10.0.0.1",
  ]);
  assert.equal(p3.options.since, "2026-12-26 10:00:00");
  assert.equal(p3.options.contextLines, 3);
  assert.equal(p3.options.ignoreCase, true);
  assert.equal(p3.options.traceId, "tr-1");
  assert.equal(p3.options.ip, "10.0.0.1");
});

test("renderStatus renders 3-layer ssh/service/probes with reasons", () => {
  const text = renderStatus(
    {
      selector: "lab/gw1",
      cluster: "lab",
      id: "gw1",
      configPath: "",
      role: "gateway",
      access: "rw",
      connection: { type: "ssh", host: "192.0.2.1", user: "u", sudoMode: "password" },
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
      apps: [],
      deploy: { war: "", warPath: "", context: "ROOT", build: { type: "none" }, config: [], backupDir: "" },
      logging: { engine: "logback", runtimeConfigurable: false },
      probes: [],
      secrets: { authResolved: true, sudoResolved: true },
    },
    {
      ok: false,
      active: "active",
      ssh: { ok: true, latencyMs: 12 },
      service: { ok: true, active: "active" },
      probes: [{ path: "/", code: 0, accepted: false, reason: "curl: (7) Failed to connect" }],
    },
  );
  assert.match(text, /ssh reachable \(12ms\)/);
  assert.match(text, /service tomcat10 active/);
  assert.match(text, /Failed to connect/);
});
