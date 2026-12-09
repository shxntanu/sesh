import { Database } from "bun:sqlite";
import { basenamePath, dirnamePath, getHomeDir, joinPath, resolveBinary } from "../config.ts";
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
  formatPreview,
  formatTitle,
  mapWithConcurrency,
  matchTextsAgainstQuery,
  parseTimestamp,
  pathExists,
  projectNameFromCwd,
  scanGlob,
  tokenizeQuery,
} from "./utils.ts";

interface ComposerHeaderRow {
  composerId: string;
  workspaceId: string | null;
  createdAt: number | null;
  lastUpdatedAt: number | null;
  isArchived: number | null;
  isSubagent: number | null;
  value: string | null;
}

interface KvRow {
  key: string;
  value: string | Uint8Array | null;
}

function decodeKvValue(val: string | Uint8Array | null): string {
  if (val === null || val === undefined) return "";
  if (typeof val === "string") return val;
  return new TextDecoder().decode(val);
}

function decodeFileUri(uri: string): string | undefined {
  if (!uri) return undefined;
  if (uri.startsWith("file://")) {
    try {
      return Bun.fileURLToPath(uri);
    } catch {
      return decodeURIComponent(uri.replace(/^file:\/\//, ""));
    }
  }
  return uri;
}

export class CursorAppAdapter implements HarnessAdapter {
  readonly id = "cursor-app" as const;
  readonly displayName = "Cursor App";
  readonly shortName = "Cursor";
  readonly badgeColor = "\x1b[38;5;39m"; // bright cyan/blue

  private readonly dbPath: string;
  private readonly workspaceStoragePath: string;
  private readonly config: SeshConfig;
  private cachedDb: Database | null = null;

  constructor(
    config: SeshConfig,
    overrideDbPath?: string,
    overrideWorkspaceStoragePath?: string,
  ) {
    this.config = config;
    const cursorUserDir = joinPath(
      getHomeDir(),
      "Library",
      "Application Support",
      "Cursor",
      "User",
    );
    this.dbPath =
      overrideDbPath ??
      config.extraPaths["cursor-app"] ??
      joinPath(cursorUserDir, "globalStorage", "state.vscdb");
    this.workspaceStoragePath =
      overrideWorkspaceStoragePath ??
      joinPath(cursorUserDir, "workspaceStorage");
  }

  private getDb(): Database | null {
    if (this.cachedDb) return this.cachedDb;
    try {
      this.cachedDb = new Database(this.dbPath, { readonly: true });
      return this.cachedDb;
    } catch {
      return null;
    }
  }

  async detect(): Promise<AdapterStatus> {
    const installed = await pathExists(this.dbPath);
    const binary = resolveBinary("cursor-app", ["cursor"], this.config);
    return {
      id: this.id,
      displayName: this.displayName,
      installed,
      dataPath: this.dbPath,
      binary,
    };
  }

  private async loadWorkspaceMap(): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    const files = await scanGlob(this.workspaceStoragePath, "*/workspace.json");
    await mapWithConcurrency(files, 32, async (filePath) => {
      try {
        const wsId = basenamePath(dirnamePath(filePath));
        const data = (await Bun.file(filePath).json()) as {
          folder?: string;
          workspace?: string;
        };
        const uri = data.folder ?? data.workspace;
        if (uri) {
          const decoded = decodeFileUri(uri);
          if (decoded) map.set(wsId, decoded);
        }
      } catch {
        // skip unreadable workspace.json
      }
    });
    return map;
  }

  async listSessions(): Promise<SessionSummary[]> {
    if (!(await pathExists(this.dbPath))) return [];
    const workspaceMap = await this.loadWorkspaceMap();
    const db = this.getDb();
    if (!db) return [];

    try {
      const hasTable = db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'composerHeaders'",
        )
        .get();
      if (!hasTable) return [];

      const hasKvTable = !!db
        .query(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cursorDiskKV'",
        )
        .get();
      const checkHasBubble = hasKvTable
        ? db.query(
            "SELECT 1 FROM cursorDiskKV WHERE key >= ? AND key < ? LIMIT 1",
          )
        : null;

      const rows = db
        .query(
          `SELECT composerId, workspaceId, createdAt, lastUpdatedAt, isArchived, isSubagent, value
           FROM composerHeaders
           WHERE (isSubagent IS NULL OR isSubagent = 0)
           ORDER BY COALESCE(lastUpdatedAt, createdAt, 0) DESC`,
        )
        .all() as ComposerHeaderRow[];

      const sessions: SessionSummary[] = [];
      for (const row of rows) {
        if (!row.composerId) continue;

        let name: string | undefined;
        let subtitle: string | undefined;
        let parsedCreatedAt = 0;
        let parsedUpdatedAt = 0;

        if (row.value) {
          try {
            const parsed = JSON.parse(row.value) as Record<string, unknown>;
            if (typeof parsed.name === "string" && parsed.name.trim()) {
              name = parsed.name.trim();
            }
            if (typeof parsed.subtitle === "string" && parsed.subtitle.trim()) {
              subtitle = parsed.subtitle.trim();
            }
            parsedCreatedAt = parseTimestamp(parsed.createdAt);
            parsedUpdatedAt = parseTimestamp(parsed.lastUpdatedAt);
          } catch {
            // ignore malformed JSON
          }
        }

        // Skip empty draft or blank composer tabs with no title and no conversation bubbles
        if (row.composerId.startsWith("draft-") && !name) continue;
        if (!name && !subtitle && checkHasBubble) {
          const hasBubble = checkHasBubble.get(
            `bubbleId:${row.composerId}:`,
            `bubbleId:${row.composerId};`,
          );
          if (!hasBubble) continue;
        }

        const cwd =
          row.workspaceId && row.workspaceId !== "empty-window"
            ? workspaceMap.get(row.workspaceId)
            : undefined;

        const createdAt = parseTimestamp(row.createdAt) || parsedCreatedAt;
        const updatedAt =
          parseTimestamp(row.lastUpdatedAt) || parsedUpdatedAt || createdAt;

        sessions.push({
          id: `cursor-app:${row.composerId}`,
          nativeId: row.composerId,
          harness: this.id,
          title: formatTitle(name ?? subtitle ?? row.composerId),
          cwd,
          projectName: projectNameFromCwd(cwd),
          createdAt,
          updatedAt,
          sourcePath: this.dbPath,
          preview: subtitle ? formatPreview(subtitle) : undefined,
          meta: {
            workspaceId: row.workspaceId,
            isArchived: row.isArchived === 1,
          },
        });
      }

      return sessions;
    } catch {
      return [];
    }
  }

  async loadMessages(session: SessionSummary): Promise<SessionMessage[]> {
    const db = this.getDb();
    if (!db) return [];

    try {
      const prefixStart = `bubbleId:${session.nativeId}:`;
      const prefixEnd = `bubbleId:${session.nativeId};`;

      // Try to read ordered bubble headers from composerData if available
      const orderMap = new Map<string, number>();
      const composerRow = db
        .query("SELECT value FROM cursorDiskKV WHERE key = ?")
        .get(`composerData:${session.nativeId}`) as {
        value: string | Uint8Array | null;
      } | null;

      if (composerRow?.value) {
        try {
          const parsed = JSON.parse(decodeKvValue(composerRow.value)) as {
            fullConversationHeadersOnly?: Array<{ bubbleId?: string }>;
          };
          if (Array.isArray(parsed.fullConversationHeadersOnly)) {
            parsed.fullConversationHeadersOnly.forEach((h, idx) => {
              if (h?.bubbleId) orderMap.set(h.bubbleId, idx);
            });
          }
        } catch {
          // ignore
        }
      }

      const rows = db
        .query(
          "SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?",
        )
        .all(prefixStart, prefixEnd) as KvRow[];

      const extracted: Array<{
        order: number;
        timestamp: number;
        msg: SessionMessage;
      }> = [];

      for (const row of rows) {
        const raw = decodeKvValue(row.value);
        if (!raw) continue;
        try {
          const obj = JSON.parse(raw) as Record<string, unknown>;
          const bubbleType = obj.type;
          const role: "user" | "assistant" | null =
            bubbleType === 1 ? "user" : bubbleType === 2 ? "assistant" : null;
          if (!role) continue;
          const text = typeof obj.text === "string" ? obj.text.trim() : "";
          if (!text) continue;
          const ts = parseTimestamp(obj.createdAt);
          const bubbleId = row.key.slice(prefixStart.length);
          const order = orderMap.get(bubbleId) ?? Number.MAX_SAFE_INTEGER;
          extracted.push({
            order,
            timestamp: ts,
            msg: {
              role,
              text,
              timestamp: ts || undefined,
            },
          });
        } catch {
          // skip
        }
      }

      extracted.sort((a, b) => {
        if (a.order !== b.order) return a.order - b.order;
        return a.timestamp - b.timestamp;
      });

      return extracted.map((e) => e.msg);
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
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) return null;

    const db = this.getDb();
    if (!db) return null;

    try {
      const prefixStart = `bubbleId:${session.nativeId}:`;
      const prefixEnd = `bubbleId:${session.nativeId};`;

      const rows = db
        .query(
          "SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ?",
        )
        .all(prefixStart, prefixEnd) as KvRow[];

      if (signal?.aborted) return null;

      const texts: string[] = [];
      for (const row of rows) {
        const raw = decodeKvValue(row.value);
        if (!raw) continue;
        const lower = raw.toLowerCase();
        if (!tokens.some((t) => lower.includes(t))) continue;
        try {
          const obj = JSON.parse(raw) as Record<string, unknown>;
          if (typeof obj.text === "string" && obj.text.trim()) {
            texts.push(obj.text.trim());
          }
        } catch {
          // skip
        }
      }

      return matchTextsAgainstQuery(texts, query);
    } catch {
      return null;
    }
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const bin = resolveBinary("cursor-app", ["cursor"], config);
    if (bin && session.cwd) {
      return {
        kind: "spawn-detached",
        command: [bin, session.cwd],
        note: `Cursor App session: "${session.title}" (${session.nativeId})`,
      };
    }
    return {
      kind: "spawn-detached",
      command: ["open", "-a", "Cursor", ...(session.cwd ? [session.cwd] : [])],
      note: `Cursor App session: "${session.title}" (${session.nativeId})`,
    };
  }
}
