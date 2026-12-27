import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadEnv } from "./env.ts";
import {
  listClusterFilePaths,
  listNodeClusterDirs,
  listNodeFilePaths,
  listStrayNodeFiles,
  nodeIdFromFile,
  readJson,
} from "./catalog.ts";
import { deepMerge, isRecord } from "./merge.ts";
import { defaultWorkspaceRoot } from "./paths.ts";
import { validateClusterRaw, validateMergedNode, validateNodeBase } from "./validator.ts";
import { DomainError } from "../shared/errors.ts";
import type {
  ClusterConfig,
  ConfigServiceOptions,
  ConfigValidationResult,
  NodeConfig,
  NodeSecretsInfo,
  PublicConnection,
  PublicNode,
  ResolvedNode,
  ValidationIssue,
} from "./types.ts";

interface Collected {
  clusters: ClusterConfig[];
  nodes: ResolvedNode[];
  errors: ValidationIssue[];
}

function expandHome(raw: string): string {
  if (raw === "~") return os.homedir();
  if (raw.startsWith("~/")) return path.join(os.homedir(), raw.slice(2));
  return raw;
}

/** A local node inside a cluster whose defaults describe SSH must not inherit ssh-only fields. */
function sanitizeMergedConnection(merged: unknown): unknown {
  if (!isRecord(merged)) return merged;
  const conn = merged.connection;
  if (!isRecord(conn) || conn.type !== "local") return merged;
  const local: Record<string, unknown> = { type: "local" };
  if (typeof conn.sudoPasswordEnv === "string") local.sudoPasswordEnv = conn.sudoPasswordEnv;
  if (typeof conn.sudoPassword === "string") local.sudoPassword = conn.sudoPassword;
  return { ...merged, connection: local };
}

export class ConfigService {
  readonly root: string;
  readonly configDir: string;
  readonly clustersDir: string;
  readonly nodesDir: string;
  private readonly env: Record<string, string>;

  constructor(options: ConfigServiceOptions = {}) {
    this.root = path.resolve(options.root ?? defaultWorkspaceRoot());
    this.configDir = path.join(this.root, "config");
    this.clustersDir = path.join(this.configDir, "clusters");
    this.nodesDir = path.join(this.configDir, "nodes");
    this.env = options.env ? { ...options.env } : loadEnv(this.root);
  }

  envValue(name: string | undefined): string | undefined {
    if (!name) return undefined;
    const value = this.env[name];
    return value !== undefined && value !== "" ? value : undefined;
  }

  resolvePath(raw: string): string {
    const expanded = expandHome(raw.trim());
    return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(this.root, expanded);
  }

  private relative(file: string): string {
    const rel = path.relative(this.root, file);
    return rel.startsWith("..") ? file : rel;
  }

  private resolveNodeConfig(config: NodeConfig, cluster: ClusterConfig, configPath: string): ResolvedNode {
    const conn = config.connection;
    let authPassword: string | undefined;
    let authEnv: string | undefined;
    let privateKeyPath: string | undefined;
    let authResolved = true;
    if (conn.type === "ssh") {
      if (conn.auth.method === "password") {
        authEnv = conn.auth.passwordEnv;
        authPassword = authEnv ? this.env[authEnv] : undefined;
        if (!authPassword && conn.auth.password) authPassword = conn.auth.password;
        authResolved = Boolean(authPassword);
      } else if (conn.auth.privateKeyPath) {
        privateKeyPath = this.resolvePath(conn.auth.privateKeyPath);
      }
    }

    let sudoPassword: string | undefined;
    const sudoEnv = conn.sudoPasswordEnv;
    if (sudoEnv) sudoPassword = this.env[sudoEnv];
    if (!sudoPassword && conn.sudoPassword) sudoPassword = conn.sudoPassword;
    if (!sudoPassword && conn.type === "ssh" && conn.auth.method === "password") {
      sudoPassword = authPassword;
    }
    const sudoResolved = config.tomcat.sudoMode === "nopasswd" ? true : Boolean(sudoPassword);

    const secretsInfo: NodeSecretsInfo = { authResolved, sudoResolved };
    if (authEnv) secretsInfo.authEnv = authEnv;
    if (sudoEnv) secretsInfo.sudoEnv = sudoEnv;
    if (privateKeyPath) secretsInfo.privateKeyPath = privateKeyPath;

    return {
      ...config,
      cluster: cluster.id,
      configPath,
      warPath: this.resolvePath(config.deploy.war),
      selectors: { id: config.id, qualified: `${cluster.id}/${config.id}` },
      secrets: {
        ...(authPassword ? { authPassword } : {}),
        ...(sudoPassword ? { sudoPassword } : {}),
      },
      secretsInfo,
    };
  }

  private collect(clusterFilter?: string): Collected {
    const clusters: ClusterConfig[] = [];
    const nodes: ResolvedNode[] = [];
    const errors: ValidationIssue[] = [];
    const clusterMap = new Map<string, ClusterConfig>();

    if (!fs.existsSync(this.clustersDir)) {
      errors.push({ file: this.relative(this.clustersDir), message: "thiếu thư mục config/clusters" });
    }
    if (!fs.existsSync(this.nodesDir)) {
      errors.push({ file: this.relative(this.nodesDir), message: "thiếu thư mục config/nodes" });
    }

    for (const file of listClusterFilePaths(this.clustersDir)) {
      const rel = this.relative(file);
      const json = readJson(file);
      if (json.error !== undefined) {
        errors.push({ file: rel, message: `JSON parse lỗi: ${json.error}` });
        continue;
      }
      const expectedId = nodeIdFromFile(file);
      const validated = validateClusterRaw(json.raw, rel, expectedId);
      if (validated.errors.length > 0 || !validated.value) {
        for (const message of validated.errors) errors.push({ file: rel, message });
        continue;
      }
      clusters.push(validated.value);
      clusterMap.set(validated.value.id, validated.value);
    }

    if (clusterFilter !== undefined && !clusterMap.has(clusterFilter)) {
      errors.push({
        file: this.relative(this.clustersDir),
        message: `cluster "${clusterFilter}" không tồn tại (có: ${[...clusterMap.keys()].sort().join(", ") || "none"})`,
      });
    }

    for (const dirName of listNodeClusterDirs(this.nodesDir)) {
      if (clusterFilter !== undefined && dirName !== clusterFilter) continue;
      const cluster = clusterMap.get(dirName);
      if (!cluster) {
        errors.push({
          file: this.relative(path.join(this.nodesDir, dirName)),
          message: `thiếu config/clusters/${dirName}.json cho cluster "${dirName}"`,
        });
        continue;
      }
      for (const file of listNodeFilePaths(this.nodesDir, dirName)) {
        const rel = this.relative(file);
        const json = readJson(file);
        if (json.error !== undefined) {
          errors.push({ file: rel, message: `JSON parse lỗi: ${json.error}` });
          continue;
        }
        const expectedId = nodeIdFromFile(file);
        const baseErrors = validateNodeBase(json.raw);
        if (isRecord(json.raw) && typeof json.raw.id === "string" && json.raw.id !== expectedId) {
          baseErrors.push(`id "${json.raw.id}" phải trùng tên file "${expectedId}"`);
        }
        if (baseErrors.length > 0 || json.raw === undefined) {
          for (const message of baseErrors) errors.push({ file: rel, message });
          continue;
        }
        const merged = sanitizeMergedConnection(deepMerge(cluster.defaults ?? {}, json.raw));
        const validated = validateMergedNode(merged, rel);
        if (validated.errors.length > 0 || !validated.value) {
          for (const message of validated.errors) errors.push({ file: rel, message });
          continue;
        }
        if (validated.value.id !== expectedId) {
          errors.push({ file: rel, message: `id "${validated.value.id}" phải trùng tên file "${expectedId}"` });
          continue;
        }
        nodes.push(this.resolveNodeConfig(validated.value, cluster, file));
      }
    }

    for (const file of listStrayNodeFiles(this.nodesDir)) {
      errors.push({
        file: this.relative(file),
        message: "node phải nằm trong config/nodes/<cluster>/<node>.json",
      });
    }

    return { clusters, nodes, errors };
  }

  private formatErrors(errors: ValidationIssue[]): string {
    return errors.map((issue) => `${issue.file}: ${issue.message}`).join("\n");
  }

  listClusters(): ClusterConfig[] {
    const clusters: ClusterConfig[] = [];
    const errors: ValidationIssue[] = [];
    for (const file of listClusterFilePaths(this.clustersDir)) {
      const rel = this.relative(file);
      const json = readJson(file);
      if (json.error !== undefined) {
        errors.push({ file: rel, message: `JSON parse lỗi: ${json.error}` });
        continue;
      }
      const validated = validateClusterRaw(json.raw, rel, nodeIdFromFile(file));
      if (validated.errors.length > 0 || !validated.value) {
        for (const message of validated.errors) errors.push({ file: rel, message });
        continue;
      }
      clusters.push(validated.value);
    }
    if (errors.length > 0) {
      throw new DomainError("CONFIG_INVALID", `Config lỗi:\n${this.formatErrors(errors)}`, {
        details: { errors },
      });
    }
    return clusters;
  }

  listNodes(cluster?: string): ResolvedNode[] {
    const collected = this.collect(cluster);
    if (collected.errors.length > 0) {
      throw new DomainError("CONFIG_INVALID", `Config lỗi:\n${this.formatErrors(collected.errors)}`, {
        details: { errors: collected.errors },
      });
    }
    return collected.nodes;
  }

  resolveNode(selector: string, options: { cluster?: string } = {}): ResolvedNode {
    const raw = selector.trim();
    if (!raw) {
      throw new DomainError("INVALID_ARGUMENT", "Thiếu node selector (dạng <node> hoặc <cluster>/<node>)");
    }
    let requestedCluster = options.cluster?.trim() || undefined;
    let nodeId = raw;
    const slash = raw.indexOf("/");
    if (slash > 0) {
      const clusterPart = raw.slice(0, slash);
      nodeId = raw.slice(slash + 1);
      if (requestedCluster && requestedCluster !== clusterPart) {
        throw new DomainError(
          "INVALID_ARGUMENT",
          `selector "${raw}" mâu thuẫn với cluster "${requestedCluster}"`,
        );
      }
      requestedCluster = clusterPart;
    }
    const nodes = this.listNodes(requestedCluster);
    const matches = nodes.filter((node) => node.id === nodeId);
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      const candidates = matches.map((node) => node.selectors.qualified);
      throw new DomainError(
        "AMBIGUOUS_SELECTOR",
        `node "${nodeId}" có nhiều kết quả: ${candidates.join(", ")}. Dùng <cluster>/<node> hoặc cluster.`,
        {
          hint: "Use <cluster>/<node> or pass cluster.",
          details: { candidates },
        },
      );
    }
    const available = nodes.map((node) => node.selectors.qualified);
    throw new DomainError(
      "UNKNOWN_NODE",
      `node "${raw}" không tồn tại (cluster=${requestedCluster ?? "any"}; có: ${available.join(", ") || "none"})`,
      { details: { available } },
    );
  }

  validate(cluster?: string): ConfigValidationResult {
    const collected = this.collect(cluster);
    return {
      ok: collected.errors.length === 0,
      errors: collected.errors,
      clusters: cluster ? collected.clusters.filter((item) => item.id === cluster).length : collected.clusters.length,
      nodes: collected.nodes.length,
    };
  }

  describeNode(node: ResolvedNode): PublicNode {
    const connection: PublicConnection = {
      type: node.connection.type,
      sudoMode: node.tomcat.sudoMode,
    };
    if (node.connection.type === "ssh") {
      connection.host = node.connection.host;
      connection.port = node.connection.port;
      connection.user = node.connection.user;
      connection.authMethod = node.connection.auth.method;
      if (node.connection.auth.method === "password") {
        if (node.connection.auth.passwordEnv) connection.passwordEnv = node.connection.auth.passwordEnv;
      } else if (node.secretsInfo.privateKeyPath ?? node.connection.auth.privateKeyPath) {
        connection.privateKeyPath = node.secretsInfo.privateKeyPath ?? node.connection.auth.privateKeyPath;
      }
      if (node.connection.connectTimeoutSeconds !== undefined) {
        connection.connectTimeoutSeconds = node.connection.connectTimeoutSeconds;
      }
    }
    if (node.connection.sudoPasswordEnv) connection.sudoPasswordEnv = node.connection.sudoPasswordEnv;

    const configFiles = node.deploy.config.map((entry) => ({
      ...entry,
      sourcePath: this.resolvePath(entry.source),
    }));
    return {
      cluster: node.cluster,
      id: node.id,
      selector: node.selectors.qualified,
      configPath: node.configPath,
      role: node.role,
      ...(node.description ? { description: node.description } : {}),
      access: node.access,
      connection,
      tomcat: { ...node.tomcat },
      apps: node.apps.map((app) => ({ ...app })),
      deploy: {
        ...node.deploy,
        warPath: node.warPath,
        config: configFiles,
      },
      logging: { ...node.logging },
      probes: node.probes.map((probe) => ({ ...probe, accept: [...probe.accept] })),
      ...(node.metadata ? { metadata: node.metadata } : {}),
      secrets: { ...node.secretsInfo },
    };
  }

  describeNodes(cluster?: string): PublicNode[] {
    return this.listNodes(cluster).map((node) => this.describeNode(node));
  }
}

let current = new ConfigService();

export function createConfigService(options?: ConfigServiceOptions): ConfigService {
  return new ConfigService(options);
}

export function getConfigService(): ConfigService {
  return current;
}

export function setConfigService(service: ConfigService): void {
  current = service;
}

export function resetConfigService(): ConfigService {
  current = new ConfigService();
  return current;
}
