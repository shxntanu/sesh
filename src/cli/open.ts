import { getAdapterMap } from "../adapters/index.ts";
import { openSession } from "../opener/index.ts";
import type { HarnessAdapter, SearchEngine, SeshConfig, SessionSummary } from "../types.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RED = "\x1b[31m";

export function resolveSessionByIdOrPrefix(
  sessions: SessionSummary[],
  query: string,
): { match?: SessionSummary; ambiguous?: SessionSummary[] } {
  const q = query.trim().toLowerCase();
  if (!q) return {};

  // 1. Exact full id or nativeId match
  const exact = sessions.find(
    (s) => s.id.toLowerCase() === q || s.nativeId.toLowerCase() === q,
  );
  if (exact) return { match: exact };

  // 2. Prefix match on full id or nativeId
  const prefixMatches = sessions.filter(
    (s) =>
      s.id.toLowerCase().startsWith(q) ||
      s.nativeId.toLowerCase().startsWith(q),
  );
  if (prefixMatches.length === 1) return { match: prefixMatches[0] };
  if (prefixMatches.length > 1) return { ambiguous: prefixMatches };

  return {};
}

export async function runOpen(
  idQuery: string,
  engine: SearchEngine,
  adapters: HarnessAdapter[],
  config: SeshConfig,
): Promise<number> {
  const sessions = await engine.loadSessions();
  const { match, ambiguous } = resolveSessionByIdOrPrefix(sessions, idQuery);

  if (ambiguous && ambiguous.length > 1) {
    console.error(`${RED}Ambiguous session ID prefix "${idQuery}". Matches:${RESET}`);
    for (const s of ambiguous.slice(0, 10)) {
      console.error(`  ${BOLD}${s.id}${RESET}  ${DIM}${s.title}${RESET}`);
    }
    return 1;
  }

  if (!match) {
    console.error(`${RED}Session not found:${RESET} ${idQuery}`);
    return 1;
  }

  const adapter = getAdapterMap(adapters).get(match.harness);
  if (!adapter) {
    console.error(`${RED}Adapter unavailable for harness:${RESET} ${match.harness}`);
    return 1;
  }

  return openSession(match, adapter, config);
}
