import { InvalidParamsError } from "./protocol.ts";

export interface McpPromptArgument {
  name: string;
  description: string;
  required?: boolean;
}

export interface McpPromptDefinition {
  name: string;
  description: string;
  arguments: McpPromptArgument[];
}

export interface McpPromptMessage {
  role: "user";
  content: { type: "text"; text: string };
}

export interface McpPromptResult {
  description: string;
  messages: McpPromptMessage[];
}

const PROMPTS: McpPromptDefinition[] = [
  {
    name: "safe-deploy",
    description: "Plan, confirm and execute a safe deployment on a node.",
    arguments: [
      { name: "node", description: "Node selector (<node> or <cluster>/<node>)", required: true },
      { name: "app", description: "App name on a hybrid/multi-app node" },
      { name: "artifact", description: "Local WAR path override" },
      { name: "context", description: "Tomcat context override" },
      { name: "with_config", description: "Upload declared deploy config files (true/false)" },
    ],
  },
  {
    name: "triage-node",
    description: "Triage a node health or log issue read-only.",
    arguments: [
      { name: "node", description: "Node selector (<node> or <cluster>/<node>)", required: true },
    ],
  },
  {
    name: "adjust-log-levels",
    description: "Plan and apply runtime log level changes safely.",
    arguments: [
      { name: "node", description: "Node selector (<node> or <cluster>/<node>)", required: true },
      { name: "preset", description: "Log preset: dev | staging | prod" },
      { name: "set", description: "Comma-separated KEY=VALUE overrides" },
    ],
  },
  {
    name: "diagnose-smrsiot",
    description: "Diagnose SMRSIOT telemetry, devices and hardware buses.",
    arguments: [
      { name: "node", description: "Node selector (<node> or <cluster>/<node>)", required: true },
      { name: "natural_id", description: "Device naturalId to inspect" },
    ],
  },
  {
    name: "reconfigure-gateway",
    description: "Safely reconfigure a gateway (preflight, push, restart, SMRC setup, telemetry verify).",
    arguments: [
      { name: "gateway", description: "Gateway node selector (<node> or <cluster>/<node>)", required: true },
      { name: "smrc_node", description: "SMRC main server node selector", required: true },
    ],
  },
];

export function listPrompts(): McpPromptDefinition[] {
  return structuredClone(PROMPTS);
}

function readArg(args: Record<string, string> | undefined, key: string): string | undefined {
  const raw = args?.[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new InvalidParamsError(`Argument "${key}" must be a non-empty string`);
  }
  return raw.trim();
}

function requireNode(args: Record<string, string> | undefined): string {
  const node = readArg(args, "node");
  if (node === undefined) throw new InvalidParamsError("Missing required argument: node");
  return node;
}

function promptResult(description: string, lines: string[]): McpPromptResult {
  return {
    description,
    messages: [
      {
        role: "user",
        content: { type: "text", text: lines.join("\n") },
      },
    ],
  };
}

export function getPrompt(name: string, args?: Record<string, string>): McpPromptResult {
  switch (name) {
    case "safe-deploy": {
      const node = requireNode(args);
      const app = readArg(args, "app");
      const artifact = readArg(args, "artifact");
      const context = readArg(args, "context");
      const withConfig = readArg(args, "with_config");
      const extras = [
        app !== undefined ? `app="${app}"` : undefined,
        artifact !== undefined ? `artifact="${artifact}"` : undefined,
        context !== undefined ? `context="${context}"` : undefined,
        withConfig !== undefined ? `with_config=${withConfig}` : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(", ");
      const suffix = extras ? `, ${extras}` : "";
      return promptResult("Safe deploy workflow", [
        `- Call \`inventory\` with node="${node}" (format="summary") to confirm selector, access and apps.`,
        `- Plan with \`deploy\` (node="${node}"${suffix}, dry_run=true); pass app when deploying a non-primary app.`,
        "- Review dryRun, warPath, context, configs and backupDir with the user.",
        "- Ask for explicit confirmation before writing; never enable allow_write unless requested.",
        `- Apply with \`deploy\` (node="${node}"${suffix}, dry_run=false) only after confirmation.`,
        `- Verify with \`health\` (node="${node}", mode="status") and \`logs\` (node="${node}", source="app").`,
      ]);
    }
    case "triage-node": {
      const node = requireNode(args);
      return promptResult("Node triage workflow", [
        `- Call \`health\` (node="${node}", mode="status", format="summary") and inspect failing items.`,
        `- If anything fails, call \`health\` (node="${node}", mode="verify", format="full") for full checks.`,
        `- Read \`logs\` (node="${node}", source="app", lines=120, max_chars=8192).`,
        `- If logs are missing or service related, read \`logs\` (node="${node}", source="journal", lines=120).`,
        `- Check \`get_log_levels\` (node="${node}") when troubleshooting verbosity or logging engine mismatch.`,
        "- Report findings and suggested read-only next steps before any mutation.",
      ]);
    }
    case "adjust-log-levels": {
      const node = requireNode(args);
      const preset = readArg(args, "preset");
      const set = readArg(args, "set");
      const extras = [
        preset !== undefined ? `preset="${preset}"` : undefined,
        set !== undefined ? `set=[${set.split(",").map((item) => `"${item.trim()}"`).join(", ")}]` : undefined,
      ]
        .filter((part): part is string => part !== undefined)
        .join(", ");
      const suffix = extras ? `, ${extras}` : "";
      return promptResult("Log level adjustment workflow", [
        `- Call \`inventory\` (node="${node}", format="summary") and confirm logConfigurable=true.`,
        `- Read current levels with \`get_log_levels\` (node="${node}").`,
        `- Plan with \`set_log_levels\` (node="${node}"${suffix}, dry_run=true).`,
        "- Show before/after levels to the user and ask for explicit confirmation.",
        `- Apply with \`set_log_levels\` (node="${node}"${suffix}, dry_run=false); add allow_write=true only if confirmed on an ro node.`,
        `- Verify with \`health\` (node="${node}", mode="status") and \`logs\` (node="${node}").`,
      ]);
    }
    case "diagnose-smrsiot": {
      const node = requireNode(args);
      const naturalId = readArg(args, "natural_id");
      const deviceArg = naturalId !== undefined ? `, natural_id="${naturalId}"` : "";
      return promptResult("SMRSIOT diagnosis workflow", [
        `- Call \`inventory\` (node="${node}", format="full") to confirm the smrsiot app and configDir.`,
        `- Call \`health\` (node="${node}", mode="status", format="summary") for service and probes.`,
        `- Read \`logs\` (node="${node}", preset="smrsiot_telemetry", source="journal", lines=120).`,
        `- Call \`smrsiot\` (node="${node}", action="telemetry") to inspect satellite telemetry.`,
        `- Call \`smrsiot\` (node="${node}", action="devices"${deviceArg}) to inspect configured devices.`,
        `- When hardware is suspect, call \`smrsiot\` (node="${node}", action="diag_w1") or action="diag_i2c".`,
      ]);
    }
    case "reconfigure-gateway": {
      const gateway = readArg(args, "gateway");
      const smrcNode = readArg(args, "smrc_node");
      if (!gateway) throw new InvalidParamsError("Missing required argument: gateway");
      if (!smrcNode) throw new InvalidParamsError("Missing required argument: smrc_node");
      return promptResult("Gateway reconfiguration workflow", [
        `- Call \`smrsiot\` (node="${gateway}", action="preflight", source="local", smrc_node="${smrcNode}") to validate setup.json <-> config.properties <-> DB rooms.`,
        `- Run \`reconfigure_gateway\` (gateway="${gateway}", smrc_node="${smrcNode}", dry_run=true) and review the 6-step plan with the user.`,
        "- Ask for explicit confirmation before executing mutations (enable allow_write=true only when requested on ro nodes).",
        `- Apply \`reconfigure_gateway\` (gateway="${gateway}", smrc_node="${smrcNode}", dry_run=false) and verify telemetry metrics freshness.`,
      ]);
    }
    default:
      throw new InvalidParamsError(`Unknown prompt: ${name}`);
  }
}
