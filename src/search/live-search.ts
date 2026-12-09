import { discoverAllSessions, getAdapterMap } from "../adapters/index.ts";
import {
  extractMatchSnippet,
  matchesCwdFilter,
  tokenizeQuery,
} from "../adapters/utils.ts";
import type {
  HarnessAdapter,
  HarnessId,
  SearchEngine,
  SearchFilter,
  SearchResult,
  SessionSummary,
} from "../types.ts";

/**
 * Gentle recency boost in range [0, 15] based on session age.
 */
export function computeRecencyBoost(
  updatedAt: number,
  now = Date.now(),
): number {
  if (!updatedAt || updatedAt <= 0) return 0;
  const ageHours = Math.max(0, (now - updatedAt) / (1000 * 60 * 60));
  // 15 points right now, ~10 at 1 day, ~6 at 1 week, ~3 at 1 month, >0 forever
  return 15 / (1 + Math.log1p(ageHours / 12));
}

function fieldMatchScore(
  fieldText: string | undefined,
  fullQuery: string,
  tokens: string[],
  exactWeight: number,
  tokenWeight: number,
): { score: number; matchedTokens: string[] } {
  if (!fieldText) return { score: 0, matchedTokens: [] };
  const lower = fieldText.toLowerCase();
  let score = 0;
  const matchedTokens: string[] = [];

  if (fullQuery.length > 0 && lower.includes(fullQuery)) {
    score += exactWeight;
    if (lower.startsWith(fullQuery)) score += exactWeight * 0.2;
  }

  for (const tok of tokens) {
    if (lower.includes(tok)) {
      matchedTokens.push(tok);
      score += tokenWeight;
    }
  }

  return { score, matchedTokens };
}

/**
 * Tier 1 metadata scorer for a single session.
 * Returns null if not all query tokens appear across metadata fields.
 */
export function scoreSessionMetadata(
  session: SessionSummary,
  query: string,
  now = Date.now(),
): SearchResult | null {
  const fullQuery = query.toLowerCase().trim();
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) {
    return {
      session,
      score: computeRecencyBoost(session.updatedAt, now),
      matchedFields: [],
    };
  }

  const titleRes = fieldMatchScore(session.title, fullQuery, tokens, 100, 35);
  const projectRes = fieldMatchScore(
    session.projectName,
    fullQuery,
    tokens,
    65,
    25,
  );
  const cwdRes = fieldMatchScore(session.cwd, fullQuery, tokens, 40, 15);
  const previewRes = fieldMatchScore(
    session.preview,
    fullQuery,
    tokens,
    45,
    18,
  );
  const idRes = fieldMatchScore(
    `${session.id} ${session.nativeId}`,
    fullQuery,
    tokens,
    80,
    20,
  );

  const covered = new Set<string>([
    ...titleRes.matchedTokens,
    ...projectRes.matchedTokens,
    ...cwdRes.matchedTokens,
    ...previewRes.matchedTokens,
    ...idRes.matchedTokens,
  ]);

  if (covered.size < tokens.length) {
    return null;
  }

  const matchedFields: SearchResult["matchedFields"] = [];
  if (titleRes.score > 0) matchedFields.push("title");
  if (projectRes.score > 0) matchedFields.push("project");
  if (cwdRes.score > 0) matchedFields.push("cwd");
  if (previewRes.score > 0) matchedFields.push("preview");
  if (idRes.score > 0) matchedFields.push("id");

  const score =
    titleRes.score +
    projectRes.score +
    cwdRes.score +
    previewRes.score +
    idRes.score +
    computeRecencyBoost(session.updatedAt, now);

  let snippet: string | undefined;
  if (previewRes.score > 0 && session.preview) {
    snippet = extractMatchSnippet(session.preview, query, 60);
  } else if (titleRes.score > 0) {
    snippet = session.title;
  }

  return {
    session,
    score,
    matchedFields,
    snippet,
  };
}

export function applySessionFilter(
  sessions: SessionSummary[],
  filter?: SearchFilter,
): SessionSummary[] {
  if (!filter) return sessions;
  return sessions.filter((s) => {
    if (filter.harness && s.harness !== filter.harness) return false;
    if (filter.cwd && !matchesCwdFilter(s.cwd, filter.cwd)) return false;
    return true;
  });
}

export class LiveSearchEngine implements SearchEngine {
  private readonly adapters: HarnessAdapter[];
  private readonly adapterMap: Map<HarnessId, HarnessAdapter>;

  constructor(adapters: HarnessAdapter[]) {
    this.adapters = adapters;
    this.adapterMap = getAdapterMap(adapters);
  }

  async loadSessions(): Promise<SessionSummary[]> {
    return discoverAllSessions(this.adapters);
  }

  searchMetadata(
    sessions: SessionSummary[],
    query: string,
    filter?: SearchFilter,
  ): SearchResult[] {
    const filtered = applySessionFilter(sessions, filter);
    const trimmed = query.trim();
    const now = Date.now();

    if (!trimmed) {
      const results: SearchResult[] = filtered.map((session) => ({
        session,
        score: session.updatedAt,
        matchedFields: [],
      }));
      results.sort((a, b) => b.session.updatedAt - a.session.updatedAt);
      return filter?.limit ? results.slice(0, filter.limit) : results;
    }

    const results: SearchResult[] = [];
    for (const session of filtered) {
      const hit = scoreSessionMetadata(session, trimmed, now);
      if (hit) results.push(hit);
    }

    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.session.updatedAt - a.session.updatedAt;
    });

    return filter?.limit ? results.slice(0, filter.limit) : results;
  }

  async searchDeep(
    sessions: SessionSummary[],
    query: string,
    filter: SearchFilter,
    options?: {
      signal?: AbortSignal;
      onProgress?: (
        results: SearchResult[],
        scanned: number,
        total: number,
      ) => void;
    },
  ): Promise<SearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed) {
      return this.searchMetadata(sessions, "", filter);
    }

    const signal = options?.signal;
    const filtered = applySessionFilter(sessions, filter);
    const now = Date.now();

    // Seed with Tier 1 metadata hits
    const resultMap = new Map<string, SearchResult>();
    for (const s of filtered) {
      const metaHit = scoreSessionMetadata(s, trimmed, now);
      if (metaHit) {
        resultMap.set(s.id, metaHit);
      }
    }

    const buildSorted = (): SearchResult[] => {
      const arr = Array.from(resultMap.values());
      arr.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.session.updatedAt - a.session.updatedAt;
      });
      return filter.limit ? arr.slice(0, filter.limit) : arr;
    };

    const total = filtered.length;
    if (options?.onProgress) {
      options.onProgress(buildSorted(), 0, total);
    }

    let nextIdx = 0;
    let scanned = 0;
    let lastEmit = 0;
    const concurrency = 12;

    const emitIfDue = (force = false) => {
      if (!options?.onProgress || signal?.aborted) return;
      const t = Date.now();
      if (force || t - lastEmit >= 75) {
        lastEmit = t;
        options.onProgress(buildSorted(), scanned, total);
      }
    };

    const worker = async () => {
      while (nextIdx < total) {
        if (signal?.aborted) return;
        const session = filtered[nextIdx++];
        if (!session) continue;
        const adapter = this.adapterMap.get(session.harness);
        if (adapter) {
          try {
            const match = await adapter.searchContent(session, trimmed, signal);
            if (signal?.aborted) return;
            if (match) {
              const existing = resultMap.get(session.id);
              if (existing) {
                const fields = existing.matchedFields.includes("content")
                  ? existing.matchedFields
                  : [...existing.matchedFields, "content" as const];
                resultMap.set(session.id, {
                  ...existing,
                  score: existing.score + match.score,
                  matchedFields: fields,
                  snippet: match.snippet || existing.snippet,
                  matchCount: match.matchCount,
                });
              } else {
                resultMap.set(session.id, {
                  session,
                  score:
                    match.score + computeRecencyBoost(session.updatedAt, now),
                  matchedFields: ["content"],
                  snippet: match.snippet,
                  matchCount: match.matchCount,
                });
              }
            }
          } catch {
            // Skip unreadable session
          }
        }
        scanned++;
        emitIfDue(false);
      }
    };

    const workers = Array.from(
      { length: Math.min(concurrency, Math.max(1, total)) },
      () => worker(),
    );
    await Promise.all(workers);

    if (signal?.aborted) {
      return buildSorted();
    }

    const finalResults = buildSorted();
    emitIfDue(true);
    return finalResults;
  }
}
