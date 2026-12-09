import { getAdapterMap } from "../adapters/index.ts";
import { formatRelativeTime } from "../adapters/utils.ts";
import type { HarnessAdapter, HarnessId, SearchEngine } from "../types.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";

export interface ListOptions {
  tool?: HarnessId;
  cwdOnly?: boolean;
  limit?: number;
  json?: boolean;
}

export async function runList(
  engine: SearchEngine,
  adapters: HarnessAdapter[],
  options: ListOptions = {},
): Promise<void> {
  const sessions = await engine.loadSessions();
  const filter = {
    harness: options.tool,
    cwd: options.cwdOnly ? process.cwd() : undefined,
    limit: options.limit ?? 30,
  };
  const results = engine.searchMetadata(sessions, "", filter);

  if (options.json) {
    console.log(JSON.stringify(results.map((r) => r.session), null, 2));
    return;
  }

  if (results.length === 0) {
    console.log(`${DIM}No sessions found.${RESET}`);
    return;
  }

  const adapterMap = getAdapterMap(adapters);
  const now = Date.now();

  for (const { session } of results) {
    const adapter = adapterMap.get(session.harness);
    const color = adapter?.badgeColor ?? "";
    const badge = `[${(adapter?.shortName ?? session.harness).padEnd(6)}]`;
    const time = formatRelativeTime(session.updatedAt, now).padStart(7);
    const proj = session.projectName ? ` ${DIM}(${session.projectName})${RESET}` : "";
    const shortId = session.id.length > 26 ? session.id.slice(0, 26) : session.id;

    console.log(
      `${color}${badge}${RESET} ${DIM}${time}${RESET}  ${BOLD}${session.title}${RESET}${proj}`,
    );
    console.log(
      `         ${DIM}${shortId}${session.cwd ? `  ·  ${session.cwd}` : ""}${RESET}`,
    );
  }
}
