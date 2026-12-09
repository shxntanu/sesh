import { getAdapterMap } from "../adapters/index.ts";
import { formatRelativeTime, tokenizeQuery } from "../adapters/utils.ts";
import type { HarnessAdapter, HarnessId, SearchEngine } from "../types.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const HIGHLIGHT = "\x1b[1;30;43m"; // bold black on yellow

export function highlightQueryMatches(text: string, query: string): string {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return text;
  const escaped = tokens
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const regex = new RegExp(`(${escaped.join("|")})`, "gi");
  return text.replace(regex, `${HIGHLIGHT}$1${RESET}`);
}

export interface SearchOptions {
  tool?: HarnessId;
  cwdOnly?: boolean;
  limit?: number;
  json?: boolean;
}

export async function runSearch(
  query: string,
  engine: SearchEngine,
  adapters: HarnessAdapter[],
  options: SearchOptions = {},
): Promise<void> {
  const start = performance.now();
  const sessions = await engine.loadSessions();
  const filter = {
    harness: options.tool,
    cwd: options.cwdOnly ? process.cwd() : undefined,
    limit: options.limit ?? 20,
  };

  const results = await engine.searchDeep(sessions, query, filter);
  const elapsedMs = Math.round(performance.now() - start);

  if (options.json) {
    console.log(JSON.stringify({ query, elapsedMs, results }, null, 2));
    return;
  }

  if (results.length === 0) {
    console.log(`${DIM}No sessions matched "${query}" (${elapsedMs}ms).${RESET}`);
    return;
  }

  const adapterMap = getAdapterMap(adapters);
  const now = Date.now();

  console.log(
    `${DIM}${results.length} match${results.length === 1 ? "" : "es"} for "${query}" (${elapsedMs}ms)${RESET}\n`,
  );

  for (const res of results) {
    const { session } = res;
    const adapter = adapterMap.get(session.harness);
    const color = adapter?.badgeColor ?? "";
    const badge = `[${(adapter?.shortName ?? session.harness).padEnd(6)}]`;
    const time = formatRelativeTime(session.updatedAt, now).padStart(7);
    const proj = session.projectName ? ` ${DIM}(${session.projectName})${RESET}` : "";
    const title = highlightQueryMatches(session.title, query);

    console.log(`${color}${badge}${RESET} ${DIM}${time}${RESET}  ${BOLD}${title}${RESET}${proj}`);
    console.log(`         ${DIM}${session.id}${session.cwd ? `  ·  ${session.cwd}` : ""}${RESET}`);
    if (res.snippet && res.snippet !== session.title) {
      const hlSnippet = highlightQueryMatches(res.snippet, query);
      const countNote = res.matchCount && res.matchCount > 1 ? ` ${DIM}(${res.matchCount} hits)${RESET}` : "";
      console.log(`         ${DIM}↳${RESET} ${hlSnippet}${countNote}`);
    }
    console.log();
  }
}
