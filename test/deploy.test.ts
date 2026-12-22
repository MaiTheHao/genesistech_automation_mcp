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
  setTransportService,
  getTransportService,
  type RunOptions,
  type RunResult,
  type NodeTransport,
} from "../src/modules/transport/index.ts";
import { runtimeService } from "../src/modules/runtime/index.ts";
import { DeployService, deployService } from "../src/modules/deploy/index.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function makeFixture(): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-deploy-"));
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
        user: "tomcat",
        group: "tomcat",
        sudoMode: "nopasswd",
      },
      deploy: { backupDir: "/var/backups/genesistech-deploy" },
      logging: { files: ["catalina.out"] },
    },
  });
  const configFiles = [
    {
      source: "config/nodes/alpha/files/app/config.properties",
      target: "/etc/app/config.properties",
      owner: "tomcat",
      group: "tomcat",
      mode: "0640",
    },
    {
      source: "config/nodes/alpha/files/app/setup.json",
      target: "/etc/app/setup.json",
      owner: "appuser",
      group: "appgroup",
      mode: "0644",
    },
  ];
  write(root, "config/nodes/alpha/files/app/config.properties", "deviceUser=lab\n");
  write(root, "config/nodes/alpha/files/app/setup.json", "{\"room\":\"R-T1\"}\n");
  write(root, "artifacts/app.war", "war-bytes");
  write(root, "artifacts/local.war", "local-war-bytes");
  write(root, "artifacts/custom.war", "custom-war-bytes");

  const deployNode = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    apiVersion: "genesistech.node/v2",
    id,
    role: "gateway",
    connection: { type: "local" },
    apps: [{ name: "app", context: "app" }],
    deploy: {
      primaryApp: "app",
      war: "artifacts/app.war",
      context: "app",
      build: { type: "none" },
      config: configFiles,
    },
    logging: { engine: "log4j2", runtimeConfigurable: false },
    probes: [{ path: "/health", accept: [200] }],
    ...extra,
  });

  write(root, "config/nodes/alpha/deploy-rw.json", deployNode("deploy-rw"));
  write(root, "config/nodes/alpha/deploy-ro.json", deployNode("deploy-ro", { access: "ro" }));
  write(root, "config/nodes/alpha/deploy-local.json", deployNode("deploy-local", {
    apps: [{ name: "app", context: "ROOT" }],
    deploy: {
      primaryApp: "app",
      war: "artifacts/local.war",
      context: "ROOT",
      build: { type: "none" },
      config: [],
    },
  }));
  return { root, config: new ConfigService({ root, env: {} }) };
}

class FakeTransport implements NodeTransport {
  readonly nodeId = "fake";
  readonly connectionType = "local" as const;
  calls: Array<{ command: string; options: RunOptions }> = [];
  uploads: Array<{ localPath: string; remotePath: string }> = [];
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
    if (command.includes("is-active")) return { status: 0, stdout: "active\n", stderr: "" };
    if (command.includes("curl")) return { status: 0, stdout: "200\n", stderr: "" };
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
    this.calls.push({ command, options: { sudo } });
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

test("deploy dry-run resolves plan and makes zero transport calls", async () => {
  await withFake(async (fake, { root }) => {
    const result = await deployService.deploy("deploy-rw", { dryRun: true, withConfig: true });
    assert.equal(fake.calls.length, 0);
    assert.equal(fake.uploads.length, 0);
    assert.equal(result.dryRun, true);
    assert.equal(result.nodeId, "deploy-rw");
    assert.equal(result.cluster, "alpha");
    assert.equal(result.warPath, path.resolve(root, "artifacts/app.war"));
    assert.equal(result.context, "app");
    assert.equal(result.remoteWar, "/var/lib/tomcat10/webapps/app.war");
    assert.equal(result.configs.length, 2);
    assert.equal(result.configs[0]!.source, path.resolve(root, "config/nodes/alpha/files/app/config.properties"));
    assert.equal(result.configs[0]!.target, "/etc/app/config.properties");
    assert.equal(result.configs[1]!.owner, "appuser");
    assert.ok(result.lines.some((line) => line.includes("Dry run deploy")));
    assert.ok(result.lines.some((line) => line.includes("backup")));
  });
});

test("readonly ro rejects deploy without allowWrite and makes zero calls", async () => {
  await withFake(async (fake) => {
    await assert.rejects(
      () => deployService.deploy("deploy-ro", { withConfig: true }),
      /readonly/,
    );
    assert.equal(fake.calls.length, 0);
    assert.equal(fake.uploads.length, 0);

    const dry = await deployService.deploy("deploy-ro", { dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(fake.calls.length, 0);
  });
});

test("deploy withConfig uploads war + configs, backs up, installs with node owner/group and restarts", async () => {
  await withFake(async (fake, { root }) => {
    const result = await deployService.deploy("deploy-rw", {
      withConfig: true,
      timeoutSeconds: 5,
    });
    assert.equal(result.dryRun, false);
    assert.equal(result.warPath, path.resolve(root, "artifacts/app.war"));
    assert.equal(result.warBytes, fs.statSync(result.warPath).size);
    assert.equal(result.backupDir, "/var/backups/genesistech-deploy");
    assert.ok(result.backupPath?.startsWith("/var/backups/genesistech-deploy/"));
    assert.equal(fake.uploads.length, 3);
    assert.equal(fake.uploads[0]!.localPath, result.warPath);
    assert.match(fake.uploads[0]!.remotePath, /^\/tmp\/genesistech-app-.*\.war$/);
    assert.equal(
      fake.uploads[1]!.localPath,
      path.resolve(root, "config/nodes/alpha/files/app/config.properties"),
    );
    assert.match(fake.uploads[1]!.remotePath, /^\/tmp\/genesistech-config-.*\/0-config\.properties$/);
    assert.equal(fake.uploads[2]!.localPath, path.resolve(root, "config/nodes/alpha/files/app/setup.json"));

    const script = fake.calls.find((call) => call.command.includes("systemctl stop"));
    assert.ok(script, "expected deploy script call");
    assert.equal(script!.options.sudo, true);
    assert.match(script!.command, /BACKUP='\/var\/backups\/genesistech-deploy\/[^']+'/);
    assert.match(script!.command, /cp -a '\/var\/lib\/tomcat10\/webapps\/app\.war' "\$BACKUP\/var\/lib\/tomcat10\/webapps\/app\.war"/);
    assert.match(script!.command, /cp -a '\/etc\/app\/config\.properties' "\$BACKUP\/etc\/app\/config\.properties"/);
    assert.match(script!.command, /SERVICE='tomcat10'/);
    assert.match(script!.command, /systemctl stop "\$SERVICE"/);
    assert.match(script!.command, /rm -rf '\/var\/lib\/tomcat10\/webapps\/app' "\$WAR_DST"/);
    assert.match(script!.command, /install -o 'tomcat' -g 'tomcat' -m 644 '\/tmp\/genesistech-app-[^']+\.war' "\$WAR_DST"/);
    assert.match(script!.command, /install -o 'tomcat' -g 'tomcat' -m '0640'/);
    assert.match(script!.command, /install -o 'appuser' -g 'appgroup' -m '0644'/);
    assert.match(script!.command, /systemctl start "\$SERVICE"/);
    assert.ok(result.probes && result.probes.length === 1);
    assert.equal(result.probes![0]!.accepted, true);
    assert.ok(result.lines.some((line) => line.includes(result.backupPath!)));
  });
});

test("artifact override resolves relative to config root and missing artifact fails before transport", async () => {
  await withFake(async (fake, { root }) => {
    const dry = await deployService.deploy("deploy-rw", {
      dryRun: true,
      artifact: "artifacts/custom.war",
    });
    assert.equal(dry.warPath, path.resolve(root, "artifacts/custom.war"));
    assert.equal(fake.calls.length, 0);

    await assert.rejects(
      () => deployService.deploy("deploy-rw", { artifact: "artifacts/missing.war" }),
      /Không có artifact/,
    );
    assert.equal(fake.calls.length, 0);
    assert.equal(fake.uploads.length, 0);
  });
});

test("local node resolves paths and deploys transparently through transport uploadFile", async () => {
  await withFake(async (fake, { root }) => {
    const node = getConfigService().resolveNode("deploy-local");
    assert.equal(node.connection.type, "local");
    assert.equal(node.warPath, path.resolve(root, "artifacts/local.war"));

    const dry = await deployService.deploy("deploy-local", { dryRun: true });
    assert.equal(dry.context, "ROOT");
    assert.equal(dry.remoteWar, "/var/lib/tomcat10/webapps/ROOT.war");
    assert.equal(dry.warPath, node.warPath);
    assert.equal(fake.calls.length, 0);

    const result = await deployService.deploy("deploy-local", { timeoutSeconds: 5 });
    assert.equal(result.dryRun, false);
    assert.equal(fake.uploads.length, 1);
    assert.equal(fake.uploads[0]!.localPath, node.warPath);
    assert.match(fake.uploads[0]!.remotePath, /^\/tmp\/genesistech-ROOT-.*\.war$/);
    const script = fake.calls.find((call) => call.command.includes("systemctl stop"));
    assert.ok(script);
    assert.match(script!.command, /'\/var\/lib\/tomcat10\/webapps\/ROOT'/);
  });
});

test("rw service stop routes via transport; ro rejects without allowWrite and zero calls", async () => {
  await withFake(async (fake, { config }) => {
    const rw = config.resolveNode("deploy-rw");
    const result = await runtimeService.controlService(rw, "stop");
    assert.equal(result.action, "stop");
    const call = fake.calls.find((item) => item.command.includes("systemctl stop"));
    assert.ok(call);
    assert.equal(call!.options.sudo, true);
    assert.match(call!.command, /systemctl stop 'tomcat10'/);
  });

  await withFake(async (fake, { config }) => {
    const ro = config.resolveNode("deploy-ro");
    await assert.rejects(
      () => runtimeService.controlService(ro, "stop"),
      /readonly|--allow-write/i,
    );
    assert.equal(fake.calls.length, 0);
  });
});

test("DeployService class is exported", () => {
  assert.equal(typeof new DeployService().deploy, "function");
  assert.equal(typeof deployService.deploy, "function");
});
