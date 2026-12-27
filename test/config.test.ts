import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigService, createConfigService } from "../src/modules/config/index.ts";

function write(root: string, rel: string, content: unknown): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content, null, 2));
}

function baseCluster(id: string, defaults: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "genesistech.cluster/v1",
    id,
    description: `cluster ${id}`,
    defaults: {
      access: "rw",
      connection: { port: 22 },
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
      ...defaults,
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
    ...extra,
  };
}

function sshPasswordNode(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "genesistech.node/v2",
    id,
    role: "gateway",
    connection: {
      type: "ssh",
      host: "192.0.2.10",
      user: "deploy",
      auth: { method: "password", passwordEnv: "TEST_SSH_PASSWORD" },
    },
    deploy: { war: "artifacts/shared.war", context: "app", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
    ...extra,
  };
}

function sshKeyNode(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "genesistech.node/v2",
    id,
    role: "gateway",
    connection: {
      type: "ssh",
      host: "192.0.2.11",
      user: "deploy",
      auth: { method: "key", privateKeyPath: "~/.ssh/id_ed25519" },
    },
    deploy: { war: "artifacts/shared.war", context: "app", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
    ...extra,
  };
}

function makeFixture(env: Record<string, string> = {}): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-config-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/clusters/beta.json", baseCluster("beta"));
  write(root, "config/nodes/alpha/local-node.json", localNode("local-node"));
  write(root, "config/nodes/alpha/shared.json", localNode("shared"));
  write(root, "config/nodes/beta/shared.json", sshPasswordNode("shared"));
  write(root, "config/nodes/beta/ssh-pass.json", sshPasswordNode("ssh-pass"));
  write(root, "config/nodes/beta/ssh-key.json", sshKeyNode("ssh-key"));
  return { root, config: new ConfigService({ root, env }) };
}

test("real repo config validates and resolves all nodes", (t) => {
  const config = new ConfigService();
  const result = config.validate();
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  if (result.nodes === 0) {
    t.skip("config/clusters & config/nodes are private/gitignored — no local config present");
    return;
  }
  assert.ok(result.clusters >= 1);
  const nodes = config.listNodes();
  assert.ok(nodes.length >= 1);
  for (const node of nodes) {
    assert.equal(node.apiVersion, "genesistech.node/v2");
    assert.ok(fs.existsSync(node.warPath), `missing war ${node.warPath}`);
    const pub = config.describeNode(node);
    assert.equal(JSON.stringify(pub).includes("passwordValue"), false);
    assert.equal(pub.selector, `${node.cluster}/${node.id}`);
  }
});

test("access defaults to rw when omitted in cluster and node", () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-access-"));
  write(root, "config/clusters/alpha.json", {
    apiVersion: "genesistech.cluster/v1",
    id: "alpha",
    defaults: baseCluster("alpha").defaults,
  });
  const node = localNode("node-a") as Record<string, unknown>;
  delete node.access;
  write(root, "config/nodes/alpha/node-a.json", node);
  const config = new ConfigService({ root, env: {} });
  assert.equal(config.resolveNode("node-a").access, "rw");
});

test("cluster defaults deep-merge under nodes; arrays replace", () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local-node");
  assert.equal(node.cluster, "alpha");
  assert.equal(node.tomcat.service, "tomcat10");
  assert.equal(node.tomcat.httpPort, 8080);
  assert.equal(node.tomcat.user, "tomcat");
  assert.equal(node.access, "rw");
  assert.equal(node.deploy.backupDir, "/var/backups/genesistech-deploy");
  assert.deepEqual(node.logging.files, ["catalina.out"]);
  assert.equal(node.warPath, path.resolve(config.root, "artifacts/shared.war"));
});

test("selector resolution supports cluster prefix, --cluster, and duplicate ids", () => {
  const { config } = makeFixture();
  assert.equal(config.resolveNode("local-node").selectors.qualified, "alpha/local-node");
  assert.equal(config.resolveNode("alpha/local-node").id, "local-node");
  assert.throws(() => config.resolveNode("shared"), /nhiều kết quả/);
  assert.equal(config.resolveNode("shared", { cluster: "beta" }).cluster, "beta");
  assert.equal(config.resolveNode("beta/shared").cluster, "beta");
  assert.equal(config.resolveNode("shared", { cluster: "alpha" }).cluster, "alpha");
  assert.throws(() => config.resolveNode("missing"), /không tồn tại/);
  assert.throws(() => config.resolveNode("beta/shared", { cluster: "alpha" }), /mâu thuẫn/);
});

test("secrets resolve from env, stay redacted in public view, missing secret does not break describe", () => {
  const { config } = makeFixture({ TEST_SSH_PASSWORD: "top-secret-value" });
  const sshPass = config.resolveNode("ssh-pass");
  assert.equal(sshPass.secrets.authPassword, "top-secret-value");
  assert.equal(sshPass.secretsInfo.authResolved, true);
  assert.equal(sshPass.secretsInfo.authEnv, "TEST_SSH_PASSWORD");
  const pubText = JSON.stringify(config.describeNode(sshPass));
  assert.equal(pubText.includes("top-secret-value"), false);
  assert.equal(pubText.includes("TEST_SSH_PASSWORD"), true);
  assert.equal(config.describeNode(sshPass).connection.authMethod, "password");

  const keyNode = config.resolveNode("ssh-key");
  assert.equal(keyNode.secretsInfo.authResolved, true);
  assert.ok(keyNode.secretsInfo.privateKeyPath?.endsWith(".ssh/id_ed25519"));
  assert.equal(config.describeNode(keyNode).connection.authMethod, "key");

  const noEnv = createConfigService({ root: config.root, env: {} });
  const missing = noEnv.resolveNode("ssh-pass");
  assert.equal(missing.secretsInfo.authResolved, false);
  assert.equal(missing.secrets.authPassword, undefined);
  assert.equal(noEnv.describeNode(missing).secrets.authResolved, false);
});

test("validation reports missing fields, unknown keys, missing cluster and orphan node dirs", () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-invalid-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/nodes/alpha/no-war.json", (() => {
    const node = localNode("no-war") as Record<string, unknown>;
    delete (node.deploy as Record<string, unknown>).war;
    return node;
  })());
  write(root, "config/nodes/alpha/unknown-key.json", localNode("unknown-key", { bogus: true }));
  write(root, "config/nodes/orphan/lone.json", localNode("lone"));
  write(root, "config/nodes/stray.json", localNode("stray"));
  write(root, "config/nodes/alpha/bad-ssh-key.json", sshKeyNode("bad-ssh-key", {
    tomcat: {
      service: "tomcat10",
      catalinaHome: "/a",
      catalinaBase: "/b",
      webapps: "/c",
      configDir: "/d",
      logsDir: "/e",
      httpPort: 8080,
      sudoMode: "password",
    },
  }));
  const config = new ConfigService({ root, env: {} });
  const result = config.validate();
  assert.equal(result.ok, false);
  const messages = result.errors.map((issue) => `${issue.file}: ${issue.message}`).join("\n");
  assert.match(messages, /no-war\.json.*war/);
  assert.match(messages, /unknown-key\.json.*bogus/);
  assert.match(messages, /cluster "orphan"/);
  assert.match(messages, /stray\.json.*<cluster>/);
  assert.match(messages, /bad-ssh-key\.json.*sudoPasswordEnv/);
  assert.throws(() => config.listNodes(), /Config lỗi/);
});

test("validate supports cluster filter and unknown cluster error", () => {
  const { config } = makeFixture();
  const beta = config.validate("beta");
  assert.equal(beta.ok, true);
  assert.equal(beta.clusters, 1);
  const unknown = config.validate("nope");
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.map((e) => e.message).join("\n"), /cluster "nope" không tồn tại/);
});

test("tracked config/examples templates validate when copied to config dirs", () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-examples-"));
  const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  fs.mkdirSync(path.join(root, "config/clusters"), { recursive: true });
  fs.mkdirSync(path.join(root, "config/nodes"), { recursive: true });
  fs.cpSync(path.join(repo, "config/examples/clusters/example-cluster.json"), path.join(root, "config/clusters/example-cluster.json"));
  fs.cpSync(path.join(repo, "config/examples/nodes/example-cluster"), path.join(root, "config/nodes/example-cluster"), { recursive: true });
  const config = new ConfigService({ root, env: {} });
  const result = config.validate();
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.clusters, 1);
  assert.equal(result.nodes, 3);
  const local = config.resolveNode("example-local");
  assert.equal(local.connection.type, "local");
  const key = config.resolveNode("example-key-node");
  assert.equal(key.connection.type, "ssh");
  assert.equal(key.connection.auth.method, "key");
  const sshPass = config.resolveNode("example-node");
  assert.equal(sshPass.connection.type, "ssh");
  assert.equal(sshPass.connection.auth.method, "password");
});

test("maven build requires projectDir and config sources resolve to absolute paths", () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-build-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/nodes/alpha/mvn.json", localNode("mvn", {
    deploy: {
      war: "artifacts/app.war",
      build: { type: "maven", projectDir: "source/app", requiredJavaMajor: 21 },
      config: [{ source: "config/nodes/alpha/files/config.properties", target: "/etc/app/config.properties" }],
    },
  }));
  const config = new ConfigService({ root, env: {} });
  const node = config.resolveNode("mvn");
  assert.equal(node.deploy.build.type, "maven");
  assert.equal(node.deploy.build.projectDir, "source/app");
  assert.equal(node.deploy.config[0]?.owner, "tomcat");
  const pub = config.describeNode(node);
  assert.equal(pub.deploy.config[0]?.sourcePath, path.resolve(root, "config/nodes/alpha/files/config.properties"));

  write(root, "config/nodes/alpha/bad-mvn.json", localNode("bad-mvn", {
    deploy: { war: "artifacts/app.war", build: { type: "maven" } },
  }));
  const bad = new ConfigService({ root, env: {} }).validate();
  assert.equal(bad.ok, false);
  assert.match(bad.errors.map((e) => e.message).join("\n"), /projectDir/);
});

test("apps[].war and apps[].configDir are optional per-app overrides", () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-apps-"));
  write(root, "config/clusters/example-cluster.json", baseCluster("example-cluster"));
  write(root, "config/nodes/example-cluster/example-node.json", localNode("example-node", {
    apps: [
      {
        name: "smrsiot",
        context: "smrsiot",
        war: "artifacts/smrsiot.war",
        configDir: "/etc/smrsiot",
      },
      {
        name: "smrc",
        context: "smrc",
      },
    ],
  }));
  const config = new ConfigService({ root, env: {} });
  const result = config.validate();
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const resolved = config.resolveNode("example-node");
  assert.equal(resolved.apps[0]?.war, "artifacts/smrsiot.war");
  assert.equal(resolved.apps[0]?.configDir, "/etc/smrsiot");
  assert.equal(resolved.apps[1]?.war, undefined);
  assert.equal(resolved.apps[1]?.configDir, undefined);
  const pub = config.describeNode(resolved);
  assert.deepEqual(pub.apps[0], {
    name: "smrsiot",
    context: "smrsiot",
    war: "artifacts/smrsiot.war",
    configDir: "/etc/smrsiot",
  });
  assert.deepEqual(pub.apps[1], { name: "smrc", context: "smrc" });
});

test("tomcat optional contextXmlPath and contextConfigDir validate", () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-tomcat-paths-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/nodes/alpha/custom-tomcat.json", localNode("custom-tomcat", {
    tomcat: {
      contextXmlPath: "/etc/tomcat10/custom-context.xml",
      contextConfigDir: "/etc/tomcat10/Catalina/custom",
    },
  }));
  const config = new ConfigService({ root, env: {} });
  const result = config.validate();
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  const resolved = config.resolveNode("custom-tomcat");
  assert.equal(resolved.tomcat.contextXmlPath, "/etc/tomcat10/custom-context.xml");
  assert.equal(resolved.tomcat.contextConfigDir, "/etc/tomcat10/Catalina/custom");
});

test("smrc fallback env config validates and rejects unknown keys", () => {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-smrc-cfg-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/nodes/alpha/smrc-ok.json", localNode("smrc-ok", {
    smrc: {
      dbHostEnv: "SMRC_DB_HOST",
      dbUserEnv: "SMRC_DB_USER",
      dbPasswordEnv: "SMRC_DB_PASS",
      apiBasePath: "/api/v1",
      apiTokenEnv: "SMRC_API_TOKEN",
    },
  }));
  const config = new ConfigService({ root, env: {} });
  const okRes = config.validate();
  assert.equal(okRes.ok, true, JSON.stringify(okRes.errors));
  const resolved = config.resolveNode("smrc-ok");
  assert.equal(resolved.smrc?.dbPasswordEnv, "SMRC_DB_PASS");
  assert.equal(resolved.smrc?.apiBasePath, "/api/v1");

  write(root, "config/nodes/alpha/smrc-bad.json", localNode("smrc-bad", {
    smrc: {
      dbPassword: "plaintext-not-allowed",
    },
  }));
  const badRes = new ConfigService({ root, env: {} }).validate();
  assert.equal(badRes.ok, false);
  assert.match(badRes.errors.map((e) => e.message).join("\n"), /dbPassword/);
});
