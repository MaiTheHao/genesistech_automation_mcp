import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getConfigService, loadEnv } from "../config/index.ts";
import type { ResolvedNode } from "../config/index.ts";

export interface BuildOptions {
  withTests?: boolean;
}

export interface BuildResult {
  built: boolean;
  warPath: string;
  lines: string[];
}

function appendOutput(lines: string[], text: string | undefined): void {
  if (!text) return;
  const rows = text.split(/\r?\n/);
  while (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
  for (const row of rows) lines.push(row);
}

function findBinary(name: string, extra: string[]): string {
  for (const candidate of extra) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  const found = spawnSync("which", [name], { encoding: "utf8" });
  const line = (found.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
  if (line) return line;
  throw new Error(`Không tìm thấy ${name}. Đặt biến môi trường hoặc thêm vào PATH.`);
}

function resolveMvn(env: Record<string, string>): string {
  const candidates: string[] = [];
  for (const name of ["MVN", "MAVEN_HOME", "M2_HOME"]) {
    const value = env[name];
    if (!value) continue;
    if (name === "MVN" && fs.existsSync(value) && fs.statSync(value).isFile()) {
      candidates.push(value);
    }
    candidates.push(path.join(value, "bin", "mvn"));
  }
  const home = process.env.HOME || os.homedir();
  const sdkDir = path.join(home, ".sdkman/candidates/maven");
  candidates.push(path.join(sdkDir, "current/bin/mvn"));
  if (fs.existsSync(sdkDir)) {
    const versions = fs
      .readdirSync(sdkDir)
      .sort()
      .reverse()
      .map((version) => path.join(sdkDir, version, "bin/mvn"));
    candidates.push(...versions);
  }
  return findBinary("mvn", candidates);
}

function javaMajor(javaBin: string): number | undefined {
  const out = spawnSync(javaBin, ["-XshowSettings:properties", "-version"], { encoding: "utf8" });
  const text = `${out.stdout ?? ""}\n${out.stderr ?? ""}`;
  const match = /java\.specification\.version\s*=\s*(\S+)/.exec(text);
  return match ? Number(match[1]!.split(".")[0]) : undefined;
}

function requiredJavaMajor(node: ResolvedNode, projectDir: string): number {
  if (node.deploy.build?.requiredJavaMajor) return node.deploy.build.requiredJavaMajor;
  try {
    const pom = fs.readFileSync(path.join(projectDir, "pom.xml"), "utf8");
    const match =
      /<(?:java\.version|maven\.compiler\.release|maven\.compiler\.source|maven\.compiler\.target)>(\d+)<\//.exec(
        pom,
      );
    if (match) return Number(match[1]);
  } catch {
    // fallback below
  }
  return 21;
}

function resolveJavaHome(
  node: ResolvedNode,
  projectDir: string,
  withTests: boolean,
  env: Record<string, string>,
): string {
  const config = getConfigService();
  const wanted = requiredJavaMajor(node, projectDir);
  const homes: string[] = [];
  const add = (value: string | undefined): void => {
    if (!value) return;
    const home = config.resolvePath(value);
    if (fs.existsSync(path.join(home, "bin", "java")) && !homes.includes(home)) homes.push(home);
  };
  add(env.JAVA_HOME);
  const homeDir = process.env.HOME || os.homedir();
  const sdkHome = path.join(homeDir, ".sdkman/candidates/java");
  if (fs.existsSync(sdkHome)) {
    const versions = fs
      .readdirSync(sdkHome)
      .filter((name) => /^\d/.test(name))
      .sort(
        (a, b) =>
          Number(b.match(/\d+/g)?.join("") ?? 0) - Number(a.match(/\d+/g)?.join("") ?? 0),
      );
    for (const version of versions) add(path.join(sdkHome, version));
  }
  try {
    const rc = fs.readFileSync(path.join(config.root, ".sdkmanrc"), "utf8");
    const match = /^java=(.+)$/m.exec(rc);
    if (match) add(path.join(sdkHome, match[1]!.trim()));
  } catch {
    // ignore missing .sdkmanrc
  }
  const whichJava = spawnSync("which", ["java"], { encoding: "utf8" }).stdout?.trim();
  if (whichJava) {
    try {
      const real = fs.realpathSync(whichJava);
      add(path.dirname(path.dirname(real)));
    } catch {
      // ignore unresolvable java symlink
    }
  }
  const checked: string[] = [];
  for (const home of homes) {
    const major = javaMajor(path.join(home, "bin", "java"));
    checked.push(`${home} (java ${major ?? "?"})`);
    if (major === undefined) continue;
    if (withTests ? major === wanted : major >= wanted) return home;
  }
  throw new Error(
    `Cần JDK ${withTests ? `đúng ${wanted}` : `>= ${wanted}`} nhưng không tìm thấy. Đã kiểm tra:\n` +
      checked.map((line) => `        - ${line}`).join("\n"),
  );
}

function failureDetail(stdout: string, stderr: string, maxLines = 40): string {
  const detail = `${stdout}\n${stderr}`.trim();
  if (!detail) return "";
  return detail.split(/\r?\n/).slice(-maxLines).join("\n");
}

export class BuildService {
  build(node: ResolvedNode, options: BuildOptions = {}): BuildResult {
    const build = node.deploy.build;
    const warPath = node.warPath;
    if (!build || build.type !== "maven") {
      return { built: false, warPath, lines: [] };
    }
    if (!build.projectDir) {
      throw new Error(
        `node "${node.id}": deploy.build.type="maven" cần deploy.build.projectDir`,
      );
    }
    const config = getConfigService();
    const projectDir = config.resolvePath(build.projectDir);
    if (!fs.existsSync(projectDir)) {
      throw new Error(`node "${node.id}": projectDir không tồn tại: ${projectDir}`);
    }
    const withTests = Boolean(options.withTests);
    const env = loadEnv(config.root);
    const javaHome = resolveJavaHome(node, projectDir, withTests, env);
    const mvn = resolveMvn(env);
    const args = withTests
      ? build.verifyArgs ?? ["-B", "clean", "verify"]
      : build.skipTestsArgs ?? ["-B", "clean", "package", "-DskipTests"];
    const lines: string[] = [
      `build      : ${node.id} (${build.type})`,
      `projectDir : ${projectDir}`,
      `java       : ${javaHome}`,
      `mvn        : ${mvn} ${args.join(" ")}`,
    ];
    const result = spawnSync(mvn, args, {
      cwd: projectDir,
      env: { ...process.env, ...env, JAVA_HOME: javaHome },
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
    appendOutput(lines, result.stdout ?? undefined);
    appendOutput(lines, result.stderr ?? undefined);
    if (result.error) lines.push(result.error.message);
    const status = result.status ?? 1;
    if (status !== 0) {
      const detail = failureDetail(String(result.stdout ?? ""), String(result.stderr ?? ""));
      throw new Error(
        `mvn thất bại trên node "${node.id}" (exit ${status})${detail ? `\n${detail}` : ""}`,
      );
    }
    if (!fs.existsSync(warPath)) {
      throw new Error(`Build xong nhưng thiếu WAR: ${warPath}`);
    }
    lines.push(`war        : ${warPath}`);
    return { built: true, warPath, lines };
  }
}

export const buildService = new BuildService();
