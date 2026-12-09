import { Database } from "bun:sqlite";
import { getHomeDir, joinPath } from "../config.ts";
import type {
  AdapterStatus,
  ContentMatch,
  HarnessAdapter,
  OpenAction,
  SeshConfig,
  SessionMessage,
  SessionSummary,
} from "../types.ts";
import {
  cleanPromptText,
  dirExists,
  formatTitle,
  matchTextsAgainstQuery,
  parseTimestamp,
  pathExists,
  projectNameFromCwd,
  tokenizeQuery,
} from "./utils.ts";

interface ProjectRow {
  project_id: string;
  title: string | null;
  workspace_root: string | null;
}

interface V2ThreadRow {
  thread_id: string;
  project_id: string | null;
  title: string | null;
  default_provider: string | null;
  created_at: string | number | null;
  updated_at: string | number | null;
  archived_at: string | number | null;
}

interface V1ThreadRow {
  thread_id: string;
  project_id: string | null;
  title: string | null;
  worktree_path: string | null;
  created_at: string | number | null;
  updated_at: string | number | null;
  archived_at: string | number | null;
}

interface V2MessageRow {
  role: string;
  created_at: string | number | null;
  payload_json: string | null;
  search_text: string | null;
}

interface V1MessageRow {
  role: string;
  text: string | null;
  created_at: string | number | null;
}

function getExistingTables(db: Database): Set<string> {
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function extractV2MessageText(
  payloadJson: string | null,
  searchText: string | null,
): string {
  if (payloadJson) {
    try {
      const obj = JSON.parse(payloadJson) as Record<string, unknown>;
      if (typeof obj.text === "string" && obj.text.trim()) {
        return obj.text.trim();
      }
    } catch {
      // fall through
    }
  }
  return (searchText ?? "").trim();
}

export class T3CodeAdapter implements HarnessAdapter {
  readonly id = "t3-code" as const;
  readonly displayName = "T3 Code";
  readonly shortName = "T3";
  readonly badgeColor = "\x1b[38;5;111m"; // sky blue

  private readonly primaryDbPath: string;
  private readonly fallbackDbPath: string;
  private readonly config: SeshConfig;
  private resolvedAppName?: string;
  private cachedDbs = new Map<string, Database>();

  constructor(
    config: SeshConfig,
    overridePrimaryPath?: string,
    overrideFallbackPath?: string,
  ) {
    this.config = config;
    const userdataDir = joinPath(getHomeDir(), ".t3", "userdata");
    this.primaryDbPath =
      overridePrimaryPath ??
      config.extraPaths["t3-code"] ??
      joinPath(userdataDir, "statev2.sqlite");
    this.fallbackDbPath =
      overrideFallbackPath ?? joinPath(userdataDir, "state.sqlite");
  }

  private getDb(dbPath: string): Database | null {
    const existing = this.cachedDbs.get(dbPath);
    if (existing) return existing;
    try {
      const db = new Database(dbPath, { readonly: true });
      this.cachedDbs.set(dbPath, db);
      return db;
    } catch {
      return null;
    }
  }

  private async resolveActiveDbPath(): Promise<string | null> {
    if (await pathExists(this.primaryDbPath)) return this.primaryDbPath;
    if (await pathExists(this.fallbackDbPath)) return this.fallbackDbPath;
    return null;
  }

  private async detectInstalledApp(): Promise<string> {
    if (this.resolvedAppName) return this.resolvedAppName;
    const candidates = [
      "T3 Code",
      "T3 Code (Nightly)",
      "T3 Code (Beta)",
    ];
    for (const name of candidates) {
      if (await dirExists(`/Applications/${name}.app`)) {
        this.resolvedAppName = name;
        return name;
      }
    }
    this.resolvedAppName = "T3 Code";
    return this.resolvedAppName;
  }

  async detect(): Promise<AdapterStatus> {
    const dbPath = await this.resolveActiveDbPath();
    const appName = await this.detectInstalledApp();
    const appInstalled = await dirExists(`/Applications/${appName}.app`);
    const customBin = this.config.binaries["t3-code"];
    return {
      id: this.id,
      displayName: this.displayName,
      installed: dbPath !== null,
      dataPath: dbPath ?? this.primaryDbPath,
      binary: customBin ?? (appInstalled ? `/Applications/${appName}.app` : undefined),
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const [dbPath] = await Promise.all([
      this.resolveActiveDbPath(),
      this.detectInstalledApp(),
    ]);
    if (!dbPath) return [];

    const db = this.getDb(dbPath);
    if (!db) return [];

    try {
      const tables = getExistingTables(db);

      const projectMap = new Map<
        string,
        { title?: string; workspaceRoot?: string }
      >();
      if (tables.has("projection_projects")) {
        const projRows = db
          .query(
            "SELECT project_id, title, workspace_root FROM projection_projects",
          )
          .all() as ProjectRow[];
        for (const p of projRows) {
          projectMap.set(p.project_id, {
            title: p.title ?? undefined,
            workspaceRoot: p.workspace_root ?? undefined,
          });
        }
      }

      const sessions: SessionSummary[] = [];
      const seenIds = new Set<string>();

      if (tables.has("orchestration_v2_projection_threads")) {
        const rows = db
          .query(
            `SELECT thread_id, project_id, title, default_provider, created_at, updated_at, archived_at
             FROM orchestration_v2_projection_threads
             WHERE deleted_at IS NULL AND thread_id NOT LIKE 'thread:subagent:%'
             ORDER BY updated_at DESC`,
          )
          .all() as V2ThreadRow[];

        for (const r of rows) {
          if (!r.thread_id || seenIds.has(r.thread_id)) continue;
          seenIds.add(r.thread_id);
          const proj = r.project_id ? projectMap.get(r.project_id) : undefined;
          const cwd = proj?.workspaceRoot;
          const createdAt = parseTimestamp(r.created_at);
          const updatedAt = parseTimestamp(r.updated_at, createdAt);

          sessions.push({
            id: `t3-code:${r.thread_id}`,
            nativeId: r.thread_id,
            harness: this.id,
            title: formatTitle(r.title || r.thread_id),
            cwd,
            projectName: proj?.title || projectNameFromCwd(cwd),
            createdAt,
            updatedAt,
            sourcePath: dbPath,
            meta: {
              schema: "v2",
              provider: r.default_provider,
              archived: r.archived_at !== null,
            },
          });
        }
      }

      if (tables.has("projection_threads")) {
        const rows = db
          .query(
            `SELECT thread_id, project_id, title, worktree_path, created_at, updated_at, archived_at
             FROM projection_threads
             WHERE deleted_at IS NULL AND thread_id NOT LIKE 'thread:subagent:%'
             ORDER BY updated_at DESC`,
          )
          .all() as V1ThreadRow[];

        for (const r of rows) {
          if (!r.thread_id || seenIds.has(r.thread_id)) continue;
          seenIds.add(r.thread_id);
          const proj = r.project_id ? projectMap.get(r.project_id) : undefined;
          const cwd = r.worktree_path || proj?.workspaceRoot;
          const createdAt = parseTimestamp(r.created_at);
          const updatedAt = parseTimestamp(r.updated_at, createdAt);

          sessions.push({
            id: `t3-code:${r.thread_id}`,
            nativeId: r.thread_id,
            harness: this.id,
            title: formatTitle(r.title || r.thread_id),
            cwd,
            projectName: proj?.title || projectNameFromCwd(cwd),
            createdAt,
            updatedAt,
            sourcePath: dbPath,
            meta: {
              schema: "v1",
              archived: r.archived_at !== null,
            },
          });
        }
      }

      return sessions;
    } catch {
      return [];
    }
  }

  async loadMessages(session: SessionSummary): Promise<SessionMessage[]> {
    const db = this.getDb(session.sourcePath);
    if (!db) return [];

    try {
      const tables = getExistingTables(db);
      const schema = session.meta?.schema;
      const messages: SessionMessage[] = [];

      if (
        (schema === "v2" || schema === undefined) &&
        tables.has("orchestration_v2_projection_messages")
      ) {
        const rows = db
          .query(
            `SELECT role, created_at, payload_json, search_text
             FROM orchestration_v2_projection_messages
             WHERE thread_id = ?
             ORDER BY created_at ASC`,
          )
          .all(session.nativeId) as V2MessageRow[];

        for (const r of rows) {
          const role =
            r.role === "user" || r.role === "assistant" || r.role === "system"
              ? r.role
              : "assistant";
          const rawText = extractV2MessageText(r.payload_json, r.search_text);
          const text =
            role === "user" ? cleanPromptText(rawText) : rawText.trim();
          if (!text) continue;
          messages.push({
            role,
            text,
            timestamp: parseTimestamp(r.created_at) || undefined,
          });
        }
        if (messages.length > 0) return messages;
      }

      if (tables.has("projection_thread_messages")) {
        const rows = db
          .query(
            `SELECT role, text, created_at
             FROM projection_thread_messages
             WHERE thread_id = ?
             ORDER BY created_at ASC`,
          )
          .all(session.nativeId) as V1MessageRow[];

        for (const r of rows) {
          const role =
            r.role === "user" || r.role === "assistant" || r.role === "system"
              ? r.role
              : "assistant";
          const rawText = (r.text ?? "").trim();
          const text =
            role === "user" ? cleanPromptText(rawText) : rawText;
          if (!text) continue;
          messages.push({
            role,
            text,
            timestamp: parseTimestamp(r.created_at) || undefined,
          });
        }
      }

      return messages;
    } catch {
      return [];
    }
  }

  async searchContent(
    session: SessionSummary,
    query: string,
    signal?: AbortSignal,
  ): Promise<ContentMatch | null> {
    if (signal?.aborted) return null;
    if (tokenizeQuery(query).length === 0) return null;

    const db = this.getDb(session.sourcePath);
    if (!db) return null;

    try {
      const tables = getExistingTables(db);
      const schema = session.meta?.schema;
      const texts: string[] = [];

      if (
        (schema === "v2" || schema === undefined) &&
        tables.has("orchestration_v2_projection_messages")
      ) {
        const rows = db
          .query(
            `SELECT payload_json, search_text
             FROM orchestration_v2_projection_messages
             WHERE thread_id = ?`,
          )
          .all(session.nativeId) as Array<{
          payload_json: string | null;
          search_text: string | null;
        }>;
        for (const r of rows) {
          const t = extractV2MessageText(r.payload_json, r.search_text);
          if (t) texts.push(t);
        }
      }

      if (texts.length === 0 && tables.has("projection_thread_messages")) {
        const rows = db
          .query(
            `SELECT text FROM projection_thread_messages WHERE thread_id = ?`,
          )
          .all(session.nativeId) as Array<{ text: string | null }>;
        for (const r of rows) {
          if (r.text?.trim()) texts.push(r.text.trim());
        }
      }

      if (signal?.aborted) return null;
      return matchTextsAgainstQuery(texts, query);
    } catch {
      return null;
    }
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const customBin = config.binaries["t3-code"];
    if (customBin) {
      return {
        kind: "spawn-detached",
        command: [customBin],
        note: `T3 Code thread: "${session.title}" (${session.nativeId})`,
      };
    }
    const appName = this.resolvedAppName ?? "T3 Code";
    return {
      kind: "spawn-detached",
      command: ["open", "-a", appName],
      note: `T3 Code thread: "${session.title}" (${session.nativeId})`,
    };
  }
}
