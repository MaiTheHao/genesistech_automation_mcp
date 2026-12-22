export interface CliOptions {
  cluster?: string;
  json?: boolean;
  timeout?: number;
  allowWrite?: boolean;
  dryRun?: boolean;
  artifact?: string;
  context?: string;
  withConfig?: boolean;
  build?: boolean;
  noBuild?: boolean;
  withTests?: boolean;
  lines?: number;
  grep?: string;
  follow?: boolean;
  fetch?: string;
  journal?: number;
  file?: string;
  show?: boolean;
  preset?: string;
  set?: string[];
  noRestart?: boolean;
}

export interface ParsedArgs {
  command?: string;
  selector?: string;
  help: boolean;
  options: CliOptions;
}

function parseCount(flag: string, raw: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`--${flag} cần số nguyên >= 0, nhận: ${raw}`);
  }
  return Number(raw);
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const options: CliOptions = {};
  const setValues: string[] = [];
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }

    const eq = token.indexOf("=");
    const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);

    const takeValue = (): string => {
      if (inline !== undefined && inline !== "") return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Thiếu giá trị cho --${name}`);
      }
      i++;
      return next;
    };

    switch (name) {
      case "cluster":
        options.cluster = takeValue();
        break;
      case "json":
        options.json = true;
        break;
      case "timeout":
        options.timeout = parseCount(name, takeValue());
        break;
      case "allow-write":
        options.allowWrite = true;
        break;
      case "dry-run":
        options.dryRun = true;
        break;
      case "artifact":
        options.artifact = takeValue();
        break;
      case "context":
        options.context = takeValue();
        break;
      case "with-config":
        options.withConfig = true;
        break;
      case "build":
        options.build = true;
        break;
      case "no-build":
        options.noBuild = true;
        break;
      case "with-tests":
        options.withTests = true;
        break;
      case "lines":
        options.lines = parseCount(name, takeValue());
        break;
      case "grep":
        options.grep = takeValue();
        break;
      case "follow":
        options.follow = true;
        break;
      case "fetch":
        options.fetch = takeValue();
        break;
      case "journal": {
        if (inline !== undefined) {
          options.journal = parseCount(name, inline);
        } else if (argv[i + 1] !== undefined && /^\d+$/.test(argv[i + 1]!)) {
          options.journal = parseCount(name, argv[i + 1]!);
          i++;
        } else {
          options.journal = 80;
        }
        break;
      }
      case "file":
        options.file = takeValue();
        break;
      case "show":
        options.show = true;
        break;
      case "preset":
        options.preset = takeValue();
        break;
      case "set":
        setValues.push(takeValue());
        break;
      case "no-restart":
        options.noRestart = true;
        break;
      default:
        throw new Error(`Option không hỗ trợ: --${name} (dùng --help)`);
    }
  }

  if (setValues.length > 0) options.set = setValues;
  if (!help && positionals.length > 2) {
    throw new Error(`Tham số thừa: ${positionals.slice(2).join(" ")}`);
  }
  const rawCommand = positionals[0];
  const parsed: ParsedArgs = {
    help,
    options,
  };
  if (rawCommand !== undefined) parsed.command = rawCommand.toLowerCase();
  if (positionals[1] !== undefined) parsed.selector = positionals[1];
  return parsed;
}
