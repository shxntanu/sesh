export type HarnessId =
  | "claude"
  | "codex"
  | "cursor-app"
  | "cursor-agent"
  | "grok"
  | "pi"
  | "omp"
  | "t3-code";

export const ALL_HARNESS_IDS: readonly HarnessId[] = [
  "claude",
  "codex",
  "cursor-app",
  "cursor-agent",
  "grok",
  "pi",
  "omp",
  "t3-code",
] as const;

export interface SessionSummary {
  id: string; // Namespaced ID, e.g. "claude:a3815a7f-..."
  nativeId: string; // Harness-native session/composer/thread ID
  harness: HarnessId;
  title: string; // Session title, summary, or truncated first user prompt
  cwd?: string; // Original working directory
  projectName?: string; // Basename of cwd
  createdAt: number; // Epoch ms
  updatedAt: number; // Epoch ms
  messageCount?: number;
  sourcePath: string; // File or SQLite DB path on disk
  preview?: string; // Short first-message snippet
  meta?: Record<string, unknown>;
}

export interface SessionMessage {
  role: "user" | "assistant" | "system";
  text: string;
  timestamp?: number;
}

export interface ContentMatch {
  snippet: string;
  matchCount: number;
  score: number;
}

export type OpenAction =
  | { kind: "exec"; command: string[]; cwd?: string }
  | { kind: "spawn-detached"; command: string[]; note?: string };

export interface AdapterStatus {
  id: HarnessId;
  displayName: string;
  installed: boolean;
  dataPath: string;
  binary?: string;
  sessionCount?: number;
  error?: string;
}

export interface SeshConfig {
  binaries: Partial<Record<HarnessId, string>>;
  disabled: HarnessId[];
  extraPaths: Partial<Record<HarnessId, string>>;
}

export interface HarnessAdapter {
  id: HarnessId;
  displayName: string;
  shortName: string;
  badgeColor: string; // ANSI SGR foreground color code e.g. "\x1b[38;5;208m"
  detect(): Promise<AdapterStatus>;
  listSessions(): Promise<SessionSummary[]>;
  loadMessages(session: SessionSummary): Promise<SessionMessage[]>;
  searchContent(
    session: SessionSummary,
    query: string,
    signal?: AbortSignal,
  ): Promise<ContentMatch | null>;
  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction;
}

export interface SearchFilter {
  harness?: HarnessId;
  cwd?: string;
  limit?: number;
}

export interface SearchResult {
  session: SessionSummary;
  score: number;
  matchedFields: Array<
    "title" | "project" | "cwd" | "preview" | "content" | "id"
  >;
  snippet?: string;
  matchCount?: number;
}

export interface SearchEngine {
  /** Load/refresh Tier 1 metadata across all enabled adapters. */
  loadSessions(): Promise<SessionSummary[]>;
  /** Synchronous/fast Tier 1 metadata filtering & ranking. */
  searchMetadata(
    sessions: SessionSummary[],
    query: string,
    filter?: SearchFilter,
  ): SearchResult[];
  /** Deep full-text search across session contents (abortable). */
  searchDeep(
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
  ): Promise<SearchResult[]>;
}
