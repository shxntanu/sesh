import { basenamePath, joinPath } from "../config.ts";
import type { ContentMatch } from "../types.ts";

/**
 * Check if a file or directory exists on disk using Bun.file().stat().
 */
export async function pathExists(p: string): Promise<boolean> {
  try {
    await Bun.file(p).stat();
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if a path is an existing directory using Bun.file().stat().
 */
export async function dirExists(p: string): Promise<boolean> {
  try {
    const s = await Bun.file(p).stat();
    return s.isDirectory();
  } catch {
    return false;
  }
}

/**
 * Scan matching files using Bun.Glob under a root directory.
 */
export async function scanGlob(
  cwd: string,
  pattern: string,
  options?: { onlyFiles?: boolean; dot?: boolean },
): Promise<string[]> {
  if (!(await dirExists(cwd))) return [];
  const glob = new Bun.Glob(pattern);
  const out: string[] = [];
  try {
    for await (const rel of glob.scan({
      cwd,
      onlyFiles: options?.onlyFiles ?? true,
      dot: options?.dot ?? false,
    })) {
      out.push(joinPath(cwd, rel));
    }
  } catch {
    // Directory unreadable or vanished during scan
  }
  return out;
}

/**
 * Read the first `maxBytes` of a file asynchronously via Bun.file().slice().
 */
export async function readFileHead(
  filePath: string,
  maxBytes = 65536,
): Promise<string> {
  try {
    const file = Bun.file(filePath);
    const size = file.size;
    if (size === 0) return "";
    return await file.slice(0, Math.min(size, maxBytes)).text();
  } catch {
    return "";
  }
}

/**
 * Read the last `maxBytes` of a file asynchronously via Bun.file().slice().
 */
export async function readFileTail(
  filePath: string,
  maxBytes = 16384,
): Promise<string> {
  try {
    const file = Bun.file(filePath);
    const size = file.size;
    if (size === 0) return "";
    const start = Math.max(0, size - maxBytes);
    return await file.slice(start, size).text();
  } catch {
    return "";
  }
}

/**
 * Split a head/tail chunk into parsed JSON objects, safely skipping partial/invalid lines.
 */
export function parseJsonLines(chunk: string): Record<string, unknown>[] {
  const results: Record<string, unknown>[] = [];
  const lines = chunk.split("\n");
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") {
        results.push(parsed as Record<string, unknown>);
      }
    } catch {
      // Partial line at buffer boundary or malformed JSON; skip
    }
  }
  return results;
}

/**
 * Parse a timestamp (epoch ms, epoch sec, or ISO string) into epoch ms.
 */
export function parseTimestamp(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 0 && value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === "string" && value.length > 0) {
    const asNum = Number(value);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e11 ? asNum * 1000 : asNum;
    }
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * Extract plain text from Anthropic/OpenAI/pi-style message content
 * (string or array of content blocks).
 */
export function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") {
      parts.push(block);
    } else if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      const type = b.type;
      if (
        type === "text" ||
        type === "input_text" ||
        type === "output_text" ||
        type === undefined
      ) {
        if (typeof b.text === "string" && b.text.length > 0) {
          parts.push(b.text);
        }
      }
    }
  }
  return parts.join("\n").trim();
}

/**
 * Strip XML-like wrapper tags used by Cursor Agent / Grok Build / T3 / Codex
 * to recover the human-readable user prompt.
 */
export function cleanPromptText(raw: string): string {
  let text = raw.trim();

  const uqMatch = text.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  if (uqMatch?.[1]) {
    text = uqMatch[1].trim();
  }

  const urMatch = text.match(/<user_request>([\s\S]*?)<\/user_request>/i);
  if (urMatch?.[1]) {
    text = urMatch[1].trim();
  }

  text = text
    .replace(/<timestamp>[\s\S]*?<\/timestamp>/gi, "")
    .replace(/<system_reminder>[\s\S]*?<\/system_reminder>/gi, "")
    .replace(/<user_info>[\s\S]*?<\/user_info>/gi, "")
    .replace(/<git_status>[\s\S]*?<\/git_status>/gi, "")
    .replace(
      /<t3_code_orchestration_instructions>[\s\S]*?<\/t3_code_orchestration_instructions>/gi,
      "",
    )
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
    .replace(/<pull_request_linking>[\s\S]*?<\/pull_request_linking>/gi, "")
    .trim();

  return text;
}

/**
 * Make a clean single-line title from raw text.
 */
export function formatTitle(raw: string, maxLen = 100): string {
  const cleaned = cleanPromptText(raw)
    // Strip leading private-use nerd font icons (e.g. omp auto titles)
    .replace(/^[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\s]+/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "(untitled session)";
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Make a clean single-line preview snippet.
 */
export function formatPreview(raw: string, maxLen = 200): string {
  const cleaned = cleanPromptText(raw).replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Compute projectName from cwd safely.
 */
export function projectNameFromCwd(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  return basenamePath(cwd);
}

/**
 * Decode an encoded directory name such as:
 *   "-Users-shantanu-wable-code-acs-laya"
 *   "Users-shantanu-wable-code-server-workspace"
 *   "--Users-shantanu.wable-code-apsim--"
 * by greedily verifying segments against the real filesystem using Bun.file().stat(),
 * handling directory names containing hyphens or dots.
 */
const decodedCwdCache = new Map<string, string | undefined>();

export async function decodeEncodedCwd(
  encoded: string,
): Promise<string | undefined> {
  if (decodedCwdCache.has(encoded)) {
    return decodedCwdCache.get(encoded);
  }

  const trimmed = encoded.replace(/^-+|-+$/g, "");
  if (!trimmed) return undefined;
  const parts = trimmed.split("-").filter(Boolean);
  if (parts.length === 0) return undefined;

  let current = "/";
  let idx = 0;
  let matchedFs = false;

  while (idx < parts.length) {
    let found = false;
    const maxJoin = Math.min(parts.length - idx, 5);
    for (let span = maxJoin; span >= 1; span--) {
      const candidate = parts.slice(idx, idx + span).join("-");
      const nextPath = joinPath(current, candidate);
      if (await pathExists(nextPath)) {
        current = nextPath;
        idx += span;
        found = true;
        matchedFs = true;
        break;
      }
      if (span >= 2) {
        const dotCandidate = parts.slice(idx, idx + span).join(".");
        const dotPath = joinPath(current, dotCandidate);
        if (await pathExists(dotPath)) {
          current = dotPath;
          idx += span;
          found = true;
          matchedFs = true;
          break;
        }
      }
    }
    if (!found) {
      const seg = parts[idx];
      if (seg) current = joinPath(current, seg);
      idx++;
    }
  }

  const result = matchedFs ? current : `/${parts.join("/")}`;
  decodedCwdCache.set(encoded, result);
  return result;
}

/**
 * Format relative time like "just now", "5m ago", "2h ago", "3d ago", "2w ago".
 */
export function formatRelativeTime(epochMs: number, now = Date.now()): string {
  if (!epochMs || epochMs <= 0) return "unknown";
  const diffSec = Math.max(0, Math.floor((now - epochMs) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 14) return `${diffDay}d ago`;
  const diffWeek = Math.floor(diffDay / 7);
  if (diffWeek < 8) return `${diffWeek}w ago`;
  const diffMonth = Math.floor(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth}mo ago`;
  const diffYear = Math.floor(diffDay / 365);
  return `${diffYear}y ago`;
}

/**
 * Tokenize a query into lowercase search terms.
 */
export function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

/**
 * Extract a clean context snippet around the first occurrence of query/tokens in text.
 */
export function extractMatchSnippet(
  text: string,
  query: string,
  radius = 70,
): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  const qLower = query.toLowerCase().trim();
  let pos = lower.indexOf(qLower);

  if (pos === -1) {
    const tokens = tokenizeQuery(query);
    for (const tok of tokens) {
      const idx = lower.indexOf(tok);
      if (idx !== -1) {
        pos = idx;
        break;
      }
    }
  }

  if (pos === -1) {
    return flat.length > radius * 2 ? `${flat.slice(0, radius * 2)}…` : flat;
  }

  const start = Math.max(0, pos - radius);
  const end = Math.min(flat.length, pos + Math.max(qLower.length, 10) + radius);
  let snippet = flat.slice(start, end).trim();
  if (start > 0) snippet = `…${snippet}`;
  if (end < flat.length) snippet = `${snippet}…`;
  return snippet;
}

/**
 * Score and extract snippet for an array of searchable text chunks against a query.
 * Requires ALL query tokens to appear somewhere across the session's text (AND semantics).
 */
export function matchTextsAgainstQuery(
  texts: string[],
  query: string,
): ContentMatch | null {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return null;
  const fullQuery = query.toLowerCase().trim();

  const tokenFound = new Set<string>();
  let exactMatches = 0;
  let tokenMatches = 0;
  let bestSnippetText = "";
  let bestChunkScore = -1;

  for (const raw of texts) {
    if (!raw) continue;
    const lower = raw.toLowerCase();

    let chunkExact = 0;
    if (fullQuery.length > 0) {
      let idx = lower.indexOf(fullQuery);
      while (idx !== -1) {
        chunkExact++;
        idx = lower.indexOf(fullQuery, idx + fullQuery.length);
      }
    }

    let chunkTokensMatched = 0;
    let chunkTokenHits = 0;
    for (const tok of tokens) {
      const first = lower.indexOf(tok);
      if (first !== -1) {
        tokenFound.add(tok);
        chunkTokensMatched++;
        chunkTokenHits++;
        let next = lower.indexOf(tok, first + tok.length);
        let cap = 1;
        while (next !== -1 && cap < 5) {
          chunkTokenHits++;
          cap++;
          next = lower.indexOf(tok, next + tok.length);
        }
      }
    }

    if (chunkExact > 0 || chunkTokensMatched > 0) {
      exactMatches += chunkExact;
      tokenMatches += chunkTokenHits;
      const chunkScore =
        chunkExact * 20 + chunkTokensMatched * 10 + chunkTokenHits;
      if (chunkScore > bestChunkScore) {
        bestChunkScore = chunkScore;
        bestSnippetText = raw;
      }
    }
  }

  if (tokenFound.size < tokens.length) return null;

  const score =
    (exactMatches > 0 ? 30 + Math.min(exactMatches, 10) * 3 : 0) +
    Math.min(tokenMatches, 25) * 2;

  return {
    snippet: extractMatchSnippet(bestSnippetText, query),
    matchCount: exactMatches > 0 ? exactMatches : tokenMatches,
    score,
  };
}

/**
 * Stream-search a JSONL file using Bun.file() + caller-supplied text extractor.
 * Supports AbortSignal for cancellation.
 */
export async function searchJsonlFile(
  filePath: string,
  query: string,
  extractText: (obj: Record<string, unknown>) => string | null,
  signal?: AbortSignal,
): Promise<ContentMatch | null> {
  if (signal?.aborted) return null;
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return null;

  try {
    const file = Bun.file(filePath);
    const size = file.size;
    if (size === 0) return null;

    if (size <= 8 * 1024 * 1024) {
      const raw = await file.text();
      if (signal?.aborted) return null;
      const rawLower = raw.toLowerCase();
      for (const tok of tokens) {
        if (!rawLower.includes(tok)) return null;
      }
      const texts: string[] = [];
      for (const line of raw.split("\n")) {
        if (signal?.aborted) return null;
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        const lineLower = trimmed.toLowerCase();
        if (!tokens.some((tok) => lineLower.includes(tok))) continue;
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          const extracted = extractText(obj);
          if (extracted) texts.push(extracted);
        } catch {
          // skip
        }
      }
      return matchTextsAgainstQuery(texts, query);
    }

    // Stream large files (>8MB) chunk by chunk via Bun.file().stream()
    const stream = file.stream();
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let carry = "";
    const texts: string[] = [];

    try {
      while (true) {
        if (signal?.aborted) {
          await reader.cancel();
          return null;
        }
        const { done, value } = await reader.read();
        if (done) break;
        carry += decoder.decode(value, { stream: true });
        let nlIdx = carry.indexOf("\n");
        while (nlIdx !== -1) {
          const line = carry.slice(0, nlIdx).trim();
          carry = carry.slice(nlIdx + 1);
          if (line.startsWith("{")) {
            const lineLower = line.toLowerCase();
            if (tokens.some((tok) => lineLower.includes(tok))) {
              try {
                const obj = JSON.parse(line) as Record<string, unknown>;
                const extracted = extractText(obj);
                if (extracted) texts.push(extracted);
              } catch {
                // skip
              }
            }
          }
          nlIdx = carry.indexOf("\n");
        }
      }
      if (carry.trim().startsWith("{")) {
        const lineLower = carry.toLowerCase();
        if (tokens.some((tok) => lineLower.includes(tok))) {
          try {
            const obj = JSON.parse(carry) as Record<string, unknown>;
            const extracted = extractText(obj);
            if (extracted) texts.push(extracted);
          } catch {
            // skip
          }
        }
      }
    } finally {
      reader.releaseLock();
    }

    return matchTextsAgainstQuery(texts, query);
  } catch {
    return null;
  }
}

/**
 * Run async tasks over items with bounded concurrency.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length });
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await fn(item, idx);
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(concurrency, items.length) },
    () => worker(),
  );
  await Promise.all(workers);
  return results;
}

/**
 * Strip ANSI escape sequences using Bun's built-in Bun.stripANSI.
 */
export function stripAnsi(str: string): string {
  return Bun.stripANSI(str);
}

/**
 * Measure terminal display width of a string (ANSI-aware) using Bun.stringWidth.
 */
export function displayWidth(str: string): number {
  return Bun.stringWidth(str);
}

/**
 * Check if `sessionCwd` matches `targetCwd` (equal or subdirectory of `targetCwd`).
 */
export function matchesCwdFilter(
  sessionCwd: string | undefined,
  targetCwd: string,
): boolean {
  if (!sessionCwd) return false;
  const normSession = sessionCwd.replace(/\/+$/, "");
  const normTarget = targetCwd.replace(/\/+$/, "");
  if (normSession === normTarget) return true;
  return normSession.startsWith(`${normTarget}/`);
}
