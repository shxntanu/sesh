import { createAdapters } from "./adapters/index.ts";
import { runDoctor } from "./cli/doctor.ts";
import { runList } from "./cli/list.ts";
import { runOpen } from "./cli/open.ts";
import { runSearch } from "./cli/search.ts";
import { loadConfig } from "./config.ts";
import { createSearchEngine } from "./search/index.ts";
import { runTui } from "./tui/app.ts";
import { ALL_HARNESS_IDS, type HarnessId } from "./types.ts";

// The release script embeds the release version in standalone binaries.
const VERSION = Bun.env.SESH_VERSION ?? "0.1.0";

function printHelp(): void {
  console.log(`sesh v${VERSION} — Unified Agentic Session Search & Launcher CLI

Usage:
  sesh [query] [options]                  Launch interactive TUI (optionally pre-filled)
  sesh search <query> [options]           Full-text search across all harnesses
  sesh list [options]                     List recent sessions across all harnesses
  sesh open <id>                          Open/resume a session by full ID or unique prefix
  sesh doctor [--json]                    Diagnose detected harnesses, paths & binaries

Options:
  --tool, -t <id>    Filter by harness (${ALL_HARNESS_IDS.join(", ")})
  --cwd, -c          Filter to current working directory
  --limit, -n <num>  Max results to display (for list/search)
  --json             Output machine-readable JSON
  --help, -h         Show this help message
  --version, -v      Show version

TUI Keybindings:
  Type               Live filter & deep full-text search
  ↑ / ↓, ^P / ^N     Navigate sessions
  Tab / Shift+Tab    Cycle harness filter
  Ctrl+G             Toggle current directory filter
  Ctrl+D / Ctrl+U    Scroll preview pane (or PgDn / PgUp)
  Enter              Open/resume selected session
  Ctrl+Y             Copy resume command to clipboard
  Esc / Ctrl+C       Quit`);
}

function parseHarnessId(raw: string): HarnessId | undefined {
  const normalized = raw.trim().toLowerCase();
  const aliases: Record<string, HarnessId> = {
    claude: "claude",
    "claude-code": "claude",
    codex: "codex",
    lcodex: "codex",
    cursor: "cursor-app",
    "cursor-app": "cursor-app",
    agent: "cursor-agent",
    "cursor-agent": "cursor-agent",
    grok: "grok",
    "grok-build": "grok",
    pi: "pi",
    omp: "omp",
    "oh-my-pi": "omp",
    t3: "t3-code",
    "t3-code": "t3-code",
  };
  return aliases[normalized];
}

interface ParsedArgs {
  positionals: string[];
  tool?: HarnessId;
  cwdOnly: boolean;
  limit?: number;
  json: boolean;
  help: boolean;
  version: boolean;
  error?: string;
}

export function parseCliArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  let tool: HarnessId | undefined;
  let cwdOnly = false;
  let limit: number | undefined;
  let json = false;
  let help = false;
  let version = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--version" || arg === "-v") {
      version = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--cwd" || arg === "-c") {
      cwdOnly = true;
    } else if (arg === "--tool" || arg === "-t") {
      const val = argv[++i];
      if (!val) {
        return {
          positionals,
          cwdOnly,
          json,
          help,
          version,
          error: `Missing value for ${arg}`,
        };
      }
      const parsed = parseHarnessId(val);
      if (!parsed) {
        return {
          positionals,
          cwdOnly,
          json,
          help,
          version,
          error: `Unknown harness "${val}". Valid options: ${ALL_HARNESS_IDS.join(", ")}`,
        };
      }
      tool = parsed;
    } else if (arg.startsWith("--tool=")) {
      const val = arg.slice("--tool=".length);
      const parsed = parseHarnessId(val);
      if (!parsed) {
        return {
          positionals,
          cwdOnly,
          json,
          help,
          version,
          error: `Unknown harness "${val}". Valid options: ${ALL_HARNESS_IDS.join(", ")}`,
        };
      }
      tool = parsed;
    } else if (arg === "--limit" || arg === "-n") {
      const val = argv[++i];
      const num = Number.parseInt(val ?? "", 10);
      if (!Number.isFinite(num) || num <= 0) {
        return {
          positionals,
          cwdOnly,
          json,
          help,
          version,
          error: `Invalid limit "${val ?? ""}"`,
        };
      }
      limit = num;
    } else if (arg.startsWith("--limit=")) {
      const val = arg.slice("--limit=".length);
      const num = Number.parseInt(val, 10);
      if (!Number.isFinite(num) || num <= 0) {
        return {
          positionals,
          cwdOnly,
          json,
          help,
          version,
          error: `Invalid limit "${val}"`,
        };
      }
      limit = num;
    } else if (arg.startsWith("-")) {
      return {
        positionals,
        cwdOnly,
        json,
        help,
        version,
        error: `Unknown flag: ${arg}`,
      };
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, tool, cwdOnly, limit, json, help, version };
}

export async function runCli(argv: string[]): Promise<void> {
  const parsed = parseCliArgs(argv);

  if (parsed.error) {
    console.error(`\x1b[31mError:\x1b[0m ${parsed.error}`);
    process.exit(1);
  }

  if (parsed.help) {
    printHelp();
    return;
  }

  if (parsed.version) {
    console.log(VERSION);
    return;
  }

  const config = await loadConfig();
  const adapters = createAdapters(config);
  const engine = createSearchEngine(adapters);

  const subcommand = parsed.positionals[0];

  if (subcommand === "doctor") {
    await runDoctor(adapters, { json: parsed.json });
    return;
  }

  if (subcommand === "list" || subcommand === "ls") {
    await runList(engine, adapters, {
      tool: parsed.tool,
      cwdOnly: parsed.cwdOnly,
      limit: parsed.limit,
      json: parsed.json,
    });
    return;
  }

  if (subcommand === "search" || subcommand === "find") {
    const query = parsed.positionals.slice(1).join(" ").trim();
    if (!query) {
      console.error("\x1b[31mError:\x1b[0m `sesh search` requires a query.");
      process.exit(1);
    }
    await runSearch(query, engine, adapters, {
      tool: parsed.tool,
      cwdOnly: parsed.cwdOnly,
      limit: parsed.limit,
      json: parsed.json,
    });
    return;
  }

  if (subcommand === "open" || subcommand === "resume") {
    const idQuery = parsed.positionals[1];
    if (!idQuery) {
      console.error("\x1b[31mError:\x1b[0m `sesh open` requires a session ID or prefix.");
      process.exit(1);
    }
    const code = await runOpen(idQuery, engine, adapters, config);
    if (code !== 0) process.exit(code);
    return;
  }

  // Default: launch interactive TUI (optionally pre-filled with query)
  const initialQuery = parsed.positionals.join(" ");
  const code = await runTui(engine, adapters, config, {
    initialQuery,
    initialTool: parsed.tool,
    initialCwdOnly: parsed.cwdOnly,
  });
  if (code !== 0) process.exit(code);
}
