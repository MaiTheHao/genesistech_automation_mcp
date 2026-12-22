import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ConfigService } from "../src/modules/config/index.ts";
import {
  TransportService,
  getTransportService,
  setTransportService,
  buildLocalInvocation,
  buildSshArgv,
  buildScpArgv,
  buildRemoteInvocation,
  createLocalTransport,
  createSshTransport,
  shQuote,
} from "../src/modules/transport/index.ts";
import type { NodeTransport } from "../src/modules/transport/index.ts";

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

function tomcatWithSudoMode(mode: "password" | "nopasswd"): Record<string, unknown> {
  return {
    service: "tomcat10",
    catalinaHome: "/usr/share/tomcat10",
    catalinaBase: "/var/lib/tomcat10",
    webapps: "/var/lib/tomcat10/webapps",
    configDir: "/etc/tomcat10",
    logsDir: "/var/log/tomcat10",
    httpPort: 8080,
    user: "tomcat",
    group: "tomcat",
    sudoMode: mode,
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
      port: 2222,
      user: "deploy",
      connectTimeoutSeconds: 7,
      auth: { method: "password", passwordEnv: "TEST_SSH_PASSWORD" },
    },
    deploy: { war: "artifacts/shared.war", context: "app", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
    ...extra,
  };
}

function sshKeyNode(
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    apiVersion: "genesistech.node/v2",
    id,
    role: "gateway",
    connection: {
      type: "ssh",
      host: "192.0.2.11",
      port: 22,
      user: "deploy",
      auth: { method: "key", privateKeyPath: "keys/id_test" },
    },
    deploy: { war: "artifacts/shared.war", context: "app", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
    ...extra,
  };
}

function sshAgentNode(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    apiVersion: "genesistech.node/v2",
    id,
    role: "gateway",
    connection: {
      type: "ssh",
      host: "192.0.2.12",
      port: 22,
      user: "deploy",
      auth: { method: "key" },
    },
    deploy: { war: "artifacts/shared.war", context: "app", build: { type: "none" } },
    logging: { engine: "logback", runtimeConfigurable: false },
    ...extra,
  };
}

function makeFixture(env: Record<string, string> = {}): { root: string; config: ConfigService } {
  const root = fs.mkdtempSync(path.join("/tmp/opencode", "genesistech-transport-"));
  write(root, "config/clusters/alpha.json", baseCluster("alpha"));
  write(root, "config/nodes/alpha/local.json", localNode("local"));
  write(root, "config/nodes/alpha/local-pw.json", localNode("local-pw", {
    connection: { type: "local", sudoPasswordEnv: "TEST_SUDO_PASSWORD" },
    tomcat: tomcatWithSudoMode("password"),
  }));
  write(root, "config/nodes/alpha/ssh-pass.json", sshPasswordNode("ssh-pass"));
  write(root, "config/nodes/alpha/ssh-pass-sudo.json", sshPasswordNode("ssh-pass-sudo", {
    tomcat: tomcatWithSudoMode("password"),
  }));
  write(root, "config/nodes/alpha/ssh-key.json", sshKeyNode("ssh-key"));
  write(root, "config/nodes/alpha/ssh-key-sudo.json", sshKeyNode("ssh-key-sudo", {
    connection: {
      type: "ssh",
      host: "192.0.2.11",
      port: 22,
      user: "deploy",
      auth: { method: "key", privateKeyPath: "keys/id_test" },
      sudoPasswordEnv: "TEST_SUDO_PASSWORD",
    },
    tomcat: tomcatWithSudoMode("password"),
  }));
  write(root, "config/nodes/alpha/ssh-agent.json", sshAgentNode("ssh-agent"));
  return { root, config: new ConfigService({ root, env }) };
}

test("local transport executes commands, captures output, handles input/errors", () => {
  const { config } = makeFixture();
  const node = config.resolveNode("local");
  const transport = getTransportService().forNode(node);
  assert.equal(transport.nodeId, "local");
  assert.equal(transport.connectionType, "local");

  const ok = transport.run("echo hello");
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim(), "hello");

  const mixed = transport.run("echo out; echo err >&2");
  assert.equal(mixed.stdout.trim(), "out");
  assert.match(mixed.stderr, /err/);

  const unchecked = transport.run("echo out; echo oops >&2; exit 3", { check: false });
  assert.equal(unchecked.status, 3);
  assert.equal(unchecked.stdout.trim(), "out");
  assert.match(unchecked.stderr, /oops/);

  assert.throws(() => transport.run("exit 3"), /exit 3/);

  const quiet = transport.run("echo hidden", { capture: false });
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, "");

  const piped = transport.run("cat", { input: "abc\n" });
  assert.equal(piped.stdout, "abc\n");
});

test("local transport runBuffer, uploadFile and sudo invocation composition", () => {
  const { root, config } = makeFixture({ TEST_SUDO_PASSWORD: "s3cr3t-sudo" });
  const node = config.resolveNode("local");
  const transport = createLocalTransport(node);

  assert.equal(transport.runBuffer("printf 'bin-data'").toString("utf8"), "bin-data");
  assert.throws(() => transport.runBuffer("exit 2"), /buffer command thất bại.*exit 2/);

  const source = path.join(root, "src/war.bin");
  fs.mkdirSync(path.dirname(source), { recursive: true });
  fs.writeFileSync(source, "WARBYTES");
  const target = path.join(root, "uploaded/nested/war.bin");
  transport.uploadFile(source, target);
  assert.equal(fs.readFileSync(target, "utf8"), "WARBYTES");
  assert.throws(() => transport.uploadFile(path.join(root, "missing.bin"), target), /Không có file local/);

  assert.deepEqual(buildLocalInvocation(node, "echo ok").argv, ["bash", "-c", "echo ok"]);
  assert.equal(
    buildLocalInvocation(node, "echo ok", true).argv[2],
    "sudo -n bash -c 'echo ok'",
  );

  const pwNode = config.resolveNode("local-pw");
  const pwInvocation = buildLocalInvocation(pwNode, "echo ok", true);
  assert.equal(pwInvocation.argv[0], "bash");
  assert.equal(pwInvocation.argv[1], "-c");
  assert.ok(
    pwInvocation.argv[2]!.includes(
      "printf '%s\\n' 's3cr3t-sudo' | sudo -S -p '' bash -c 'echo ok'",
    ),
    pwInvocation.argv[2],
  );
  assert.equal(pwInvocation.stdin, undefined);

  const noSecret = makeFixture().config.resolveNode("local-pw");
  assert.throws(
    () => buildLocalInvocation(noSecret, "echo ok", true),
    /thiếu sudo password.*TEST_SUDO_PASSWORD/,
  );
  assert.throws(
    () => createLocalTransport(noSecret).run("echo ok", { sudo: true }),
    /thiếu sudo password.*TEST_SUDO_PASSWORD/,
  );
  // non-sudo never needs the sudo secret
  assert.equal(createLocalTransport(noSecret).run("echo fine").stdout.trim(), "fine");
});

test("ssh password argv uses sshpass and password auth options", () => {
  const { root, config } = makeFixture({ TEST_SSH_PASSWORD: "pw-test-123" });
  const node = config.resolveNode("ssh-pass");
  const argv = buildSshArgv(node, "echo OK");
  assert.equal(argv[0], "sshpass");
  assert.equal(argv[1], "-p");
  assert.equal(argv[2], "pw-test-123");
  assert.equal(argv[3], "ssh");
  const joined = argv.join(" ");
  assert.ok(joined.includes("PreferredAuthentications=password"));
  assert.ok(joined.includes("PubkeyAuthentication=no"));
  assert.ok(joined.includes("StrictHostKeyChecking=accept-new"));
  assert.ok(joined.includes("ConnectTimeout=7"));
  assert.equal(argv[argv.length - 1], "echo OK");
  assert.ok(argv.includes("2222"));
  assert.ok(argv.includes("deploy@192.0.2.10"));
  assert.equal(argv.includes("BatchMode=yes"), false);

  const scpArgv = buildScpArgv(node, "/tmp/a.war", "/tmp/remote.war");
  assert.deepEqual(scpArgv.slice(0, 4), ["sshpass", "-p", "pw-test-123", "scp"]);
  assert.ok(scpArgv.includes("PreferredAuthentications=password"));
  assert.ok(scpArgv.includes("PubkeyAuthentication=no"));
  assert.ok(scpArgv.includes("-P"));
  assert.ok(scpArgv.includes("2222"));
  assert.equal(scpArgv[scpArgv.length - 2], "/tmp/a.war");
  assert.equal(scpArgv[scpArgv.length - 1], "deploy@192.0.2.10:/tmp/remote.war");
  assert.ok(scpArgv[3] === "scp");

  // upload failure for missing local source happens before any scp spawn
  assert.throws(
    () => createSshTransport(node).uploadFile(path.join(root, "nope.war"), "/tmp/x.war"),
    /Không có file local/,
  );

  const noSecret = makeFixture().config.resolveNode("ssh-pass");
  assert.throws(() => buildSshArgv(noSecret, "echo OK"), /thiếu SSH password.*TEST_SSH_PASSWORD/);
  assert.throws(() => createSshTransport(noSecret).run("echo OK"), /thiếu SSH password/);
});

test("ssh key auth argv supports explicit key path and default agent", () => {
  const { root, config } = makeFixture();
  const keyNode = config.resolveNode("ssh-key");
  const keyArgv = buildSshArgv(keyNode, "echo hi");
  assert.equal(keyArgv[0], "ssh");
  assert.equal(keyArgv.includes("sshpass"), false);
  assert.ok(keyArgv.includes("-i"));
  assert.equal(keyArgv[keyArgv.indexOf("-i") + 1], path.join(root, "keys/id_test"));
  const joined = keyArgv.join(" ");
  assert.ok(joined.includes("IdentitiesOnly=yes"));
  assert.ok(joined.includes("PreferredAuthentications=publickey"));
  assert.ok(joined.includes("BatchMode=yes"));
  assert.equal(joined.includes("PreferredAuthentications=password"), false);

  const keyScp = buildScpArgv(keyNode, "/tmp/a.war", "/tmp/remote.war");
  assert.equal(keyScp[0], "scp");
  assert.ok(keyScp.includes("-i"));
  assert.equal(keyScp[keyScp.indexOf("-i") + 1], path.join(root, "keys/id_test"));
  assert.ok(keyScp.includes("IdentitiesOnly=yes"));
  assert.ok(keyScp.includes("BatchMode=yes"));

  const agentNode = config.resolveNode("ssh-agent");
  const agentArgv = buildSshArgv(agentNode, "echo hi");
  assert.equal(agentArgv[0], "ssh");
  assert.equal(agentArgv.includes("sshpass"), false);
  assert.equal(agentArgv.includes("-i"), false);
  const agentJoined = agentArgv.join(" ");
  assert.ok(agentJoined.includes("PreferredAuthentications=publickey"));
  assert.equal(agentJoined.includes("BatchMode=yes"), false);
  assert.equal(agentJoined.includes("PreferredAuthentications=password"), false);
});

test("ssh remote command wraps bash -c and sudo with/without password", () => {
  const { config } = makeFixture({
    TEST_SSH_PASSWORD: "pw-test-123",
    TEST_SUDO_PASSWORD: "sudo-secret",
  });

  const nopasswdNode = config.resolveNode("ssh-pass");
  const plain = buildRemoteInvocation(nopasswdNode, "whoami", false);
  assert.equal(plain.stdin, undefined);
  assert.equal(plain.argv[plain.argv.length - 1], "bash -c 'whoami'");
  assert.equal(plain.argv[0], "sshpass");

  const sudoNoPass = buildRemoteInvocation(nopasswdNode, "whoami", true);
  assert.equal(sudoNoPass.stdin, undefined);
  assert.equal(sudoNoPass.argv[sudoNoPass.argv.length - 1], "sudo -n bash -c 'whoami'");

  const sudoPassNode = config.resolveNode("ssh-pass-sudo");
  const sudoPass = buildRemoteInvocation(sudoPassNode, "whoami", true);
  assert.equal(sudoPass.argv[sudoPass.argv.length - 1], "sudo -S -p '' bash -c 'whoami'");
  assert.equal(sudoPass.stdin, "pw-test-123\n");

  const keySudoNode = config.resolveNode("ssh-key-sudo");
  const keySudo = buildRemoteInvocation(keySudoNode, "whoami", true);
  assert.equal(keySudo.argv[0], "ssh");
  assert.equal(keySudo.stdin, "sudo-secret\n");
  assert.equal(keySudo.argv[keySudo.argv.length - 1], "sudo -S -p '' bash -c 'whoami'");

  // missing sudo secret on key node fails clearly without spawning
  const noSudoEnv = makeFixture({
    TEST_SSH_PASSWORD: "pw-test-123",
  }).config.resolveNode("ssh-key-sudo");
  assert.throws(
    () => buildRemoteInvocation(noSudoEnv, "whoami", true),
    /thiếu sudo password.*TEST_SUDO_PASSWORD/,
  );
});

test("TransportService default factory, setFactory/reset and global get/set", () => {
  const { config } = makeFixture();
  const localNodeResolved = config.resolveNode("local");
  const sshNodeResolved = config.resolveNode("ssh-pass");

  const service = new TransportService();
  assert.equal(service.forNode(localNodeResolved).connectionType, "local");
  assert.equal(service.forNode(sshNodeResolved).connectionType, "ssh");

  const fake: NodeTransport = {
    nodeId: "fake",
    connectionType: "local",
    run: () => ({ status: 0, stdout: "fake\n", stderr: "" }),
    runBuffer: () => Buffer.alloc(0),
    uploadFile: () => {},
    spawnStream: () => {
      throw new Error("unused");
    },
  };
  service.setFactory(() => fake);
  assert.equal(service.forNode(localNodeResolved), fake);
  service.reset();
  assert.notEqual(service.forNode(localNodeResolved), fake);
  assert.equal(service.forNode(localNodeResolved).connectionType, "local");

  const original = getTransportService();
  try {
    const replacement = new TransportService({ factory: () => fake });
    setTransportService(replacement);
    assert.equal(getTransportService(), replacement);
    assert.equal(getTransportService().forNode(localNodeResolved), fake);
  } finally {
    setTransportService(original);
  }

  assert.equal(shQuote("a'b"), "'a'\\''b'");
});
