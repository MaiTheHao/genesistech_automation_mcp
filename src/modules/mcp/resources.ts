import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getConfigService } from "../config/index.ts";
import { ResourceNotFoundError } from "./protocol.ts";
import { scrubSecrets, toNodeSummary } from "./dto.ts";

export interface McpResourceDefinition {
  uri: string;
  name: string;
  title: string;
  mimeType: string;
}

export interface McpResourceTemplateDefinition {
  uriTemplate: string;
  name: string;
  title: string;
  mimeType: string;
}

export interface McpResourceContents {
  contents: Array<{ uri: string; mimeType: string; text: string }>;
}

const RESOURCES: McpResourceDefinition[] = [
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
];

const RESOURCE_TEMPLATES: McpResourceTemplateDefinition[] = [
  {
    uriTemplate: "genesistech://node/{cluster}/{id}",
    name: "node",
    title: "Node Config",
    mimeType: "application/json",
  },
];

export function listResources(): McpResourceDefinition[] {
  return structuredClone(RESOURCES);
}

export function listResourceTemplates(): McpResourceTemplateDefinition[] {
  return structuredClone(RESOURCE_TEMPLATES);
}

function readSchema(relativeName: string): string {
  const moduleRelative = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../..",
    "contracts",
    relativeName,
  );
  const candidates = [
    path.resolve(getConfigService().root, "contracts", relativeName),
    moduleRelative,
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, "utf8");
    }
  }
  throw new ResourceNotFoundError(`Schema resource not found: ${relativeName}`);
}

function readInventory(): string {
  const config = getConfigService();
  const clusters = config.listClusters();
  const nodes = config.listNodes().map((node) => config.describeNode(node));
  const compactClusters = clusters.map((cluster) => ({
    id: cluster.id,
    ...(cluster.description !== undefined ? { description: cluster.description } : {}),
    nodeCount: nodes.filter((node) => node.cluster === cluster.id).length,
  }));
  return JSON.stringify({
    clusters: compactClusters,
    nodes: nodes.map((node) => toNodeSummary(node)),
  });
}

function readNode(uri: string): string {
  const prefix = "genesistech://node/";
  const rest = uri.slice(prefix.length);
  const parts = rest.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ResourceNotFoundError(`Unknown resource: ${uri}`);
  }
  let cluster: string;
  let id: string;
  try {
    cluster = decodeURIComponent(parts[0]);
    id = decodeURIComponent(parts[1]);
  } catch {
    throw new ResourceNotFoundError(`Unknown resource: ${uri}`);
  }
  const config = getConfigService();
  try {
    const node = config.resolveNode(`${cluster}/${id}`);
    return scrubSecrets(JSON.stringify(config.describeNode(node)));
  } catch {
    throw new ResourceNotFoundError(`Unknown resource: ${uri}`);
  }
}

export function readResource(uri: string): McpResourceContents {
  let text: string;
  switch (uri) {
    case "genesistech://inventory":
      text = readInventory();
      break;
    case "genesistech://schemas/cluster":
      text = readSchema("cluster.schema.json");
      break;
    case "genesistech://schemas/node":
      text = readSchema("node.schema.json");
      break;
    default:
      if (uri.startsWith("genesistech://node/")) {
        text = readNode(uri);
      } else {
        throw new ResourceNotFoundError(`Unknown resource: ${uri}`);
      }
  }
  return {
    contents: [{ uri, mimeType: "application/json", text }],
  };
}
