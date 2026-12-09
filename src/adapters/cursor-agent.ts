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
  cleanPromptText,
  dirExists,
  extractTextFromContent,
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

interface CursorAgentMetaFile {
  schemaVersion?: number;
  createdAtMs?: number;
  updatedAtMs?: number;
  hasConversation?: boolean;
  cwd?: string;
}

interface StoreMetaJson {
  agentId?: string;
  name?: string;
  createdAt?: number;
  lastUsedModel?: string;
}

function decodeHexJson(hex: string): StoreMetaJson | null {
  try {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
    }
    const text = new TextDecoder().decode(bytes);
    return JSON.parse(text) as StoreMetaJson;
  } catch {
    return null;
  }
}

function isSlashCommandOnly(prompt: string): boolean {
  const t = prompt.trim();
  return t.startsWith("/") && !t.includes(" ") && t.length <= 24;
}

function readStoreDbMeta(dbPath: string): StoreMetaJson | null {
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const row = db
      .query("SELECT value FROM meta WHERE key = '0'")
      .get() as { value: string } | null;
    if (!row?.value) return null;
    return decodeHexJson(row.value);
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function readStoreDbMessages(dbPath: string): SessionMessage[] {
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query("SELECT rowid, data FROM blobs ORDER BY rowid ASC")
      .all() as Array<{ rowid: number; data: Uint8Array | string | null }>;

    const decoder = new TextDecoder("utf-8", { fatal: false });
    const messages: SessionMessage[] = [];
    const seen = new Set<string>();

    for (const row of rows) {
      if (!row.data) continue;
      const raw =
        typeof row.data === "string" ? row.data : decoder.decode(row.data);
      if (!raw.startsWith("{")) continue;
      try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        const role = obj.role;
        if (role !== "user" && role !== "assistant") continue;
        const contentText = extractTextFromContent(obj.content);
        const text =
          role === "user" ? cleanPromptText(contentText) : contentText.trim();
        if (!text) continue;
        // Skip pure harness/environment setup user blobs that had no actual user query
        if (
          role === "user" &&
          contentText.includes("<user_info>") &&
          !contentText.includes("<user_query>") &&
          !contentText.includes("<user_request>")
        ) {
          continue;
        }
        const dedupKey = `${role}:${text.slice(0, 150)}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);
        messages.push({ role, text });
      } catch {
        // non-JSON protobuf blob; skip
      }
    }
    return messages;
  } catch {
    return [];
  } finally {
    db?.close();
  }
}

export class CursorAgentAdapter implements HarnessAdapter {
  readonly id = "cursor-agent" as const;
  readonly displayName = "Cursor Agent CLI";
  readonly shortName = "Agent";
  readonly badgeColor = "\x1b[38;5;45m"; // turquoise

  private readonly dataPath: string;
  private readonly config: SeshConfig;

  constructor(config: SeshConfig, overridePath?: string) {
    this.config = config;
    this.dataPath =
      overridePath ??
      config.extraPaths["cursor-agent"] ??
      joinPath(getHomeDir(), ".cursor", "chats");
  }

  async detect(): Promise<AdapterStatus> {
    const installed = await dirExists(this.dataPath);
    const binary = resolveBinary(
      "cursor-agent",
      ["cursor-agent", "agent"],
      this.config,
    );
    return {
      id: this.id,
      displayName: this.displayName,
      installed,
      dataPath: this.dataPath,
      binary,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const metaFiles = await scanGlob(this.dataPath, "*/*/meta.json");

    const parsed = await mapWithConcurrency(metaFiles, 16, async (metaPath) => {
      try {
        const chatDir = dirnamePath(metaPath);
        const chatId = basenamePath(chatDir);
        const meta = (await Bun.file(metaPath).json()) as CursorAgentMetaFile;

        const promptHistoryPath = joinPath(chatDir, "prompt_history.json");
        const storeDbPath = joinPath(chatDir, "store.db");
        const [hasHistory, hasStoreDb] = await Promise.all([
          pathExists(promptHistoryPath),
          pathExists(storeDbPath),
        ]);

        // Skip empty sessions with no conversation and no artifacts
        if (meta.hasConversation === false && !hasHistory && !hasStoreDb) {
          return null;
        }

        let firstPrompt: string | undefined;
        if (hasHistory) {
          try {
            const prompts = (await Bun.file(promptHistoryPath).json()) as unknown;
            if (Array.isArray(prompts)) {
              // prompt_history.json is often newest-first or chronological; pick first meaningful non-slash prompt
              const meaningful = prompts.filter(
                (p): p is string =>
                  typeof p === "string" &&
                  p.trim().length > 0 &&
                  !isSlashCommandOnly(p),
              );
              if (meaningful.length > 0) {
                // Use the last non-slash prompt if "/exit" is at index 0 (newest-first), else first
                firstPrompt = meaningful[meaningful.length - 1];
              }
            }
          } catch {
            // ignore
          }
        }

        let storeName: string | undefined;
        let storeCreatedAt = 0;
        let model: string | undefined;
        if (hasStoreDb) {
          const storeMeta = readStoreDbMeta(storeDbPath);
          if (storeMeta) {
            if (
              typeof storeMeta.name === "string" &&
              storeMeta.name.trim() &&
              storeMeta.name.trim() !== "New Agent"
            ) {
              storeName = storeMeta.name.trim();
            }
            storeCreatedAt = parseTimestamp(storeMeta.createdAt);
            model = storeMeta.lastUsedModel;
          }
        }

        const stat = await Bun.file(metaPath).stat();
        const createdAt =
          parseTimestamp(meta.createdAtMs) || storeCreatedAt || stat.mtimeMs;
        const updatedAt =
          parseTimestamp(meta.updatedAtMs) || createdAt || stat.mtimeMs;
        const cwd = typeof meta.cwd === "string" ? meta.cwd : undefined;

        const rawTitle = storeName ?? firstPrompt ?? chatId;

        return {
          id: `cursor-agent:${chatId}`,
          nativeId: chatId,
          harness: this.id,
          title: formatTitle(rawTitle),
          cwd,
          projectName: projectNameFromCwd(cwd),
          createdAt,
          updatedAt,
          sourcePath: chatDir,
          preview: firstPrompt ? formatPreview(firstPrompt) : undefined,
          meta: {
            hasStoreDb,
            hasHistory,
            model,
          },
        } satisfies SessionSummary;
      } catch {
        return null;
      }
    });

    return parsed.filter((s) => s !== null);
  }

  async loadMessages(session: SessionSummary): Promise<SessionMessage[]> {
    const storeDbPath = joinPath(session.sourcePath, "store.db");
    if (await pathExists(storeDbPath)) {
      const msgs = readStoreDbMessages(storeDbPath);
      if (msgs.length > 0) return msgs;
    }

    const promptHistoryPath = joinPath(session.sourcePath, "prompt_history.json");
    if (await pathExists(promptHistoryPath)) {
      try {
        const prompts = (await Bun.file(promptHistoryPath).json()) as unknown;
        if (Array.isArray(prompts)) {
          return prompts
            .filter(
              (p): p is string =>
                typeof p === "string" &&
                p.trim().length > 0 &&
                !isSlashCommandOnly(p),
            )
            .reverse()
            .map((text) => ({ role: "user" as const, text: text.trim() }));
        }
      } catch {
        // ignore
      }
    }

    return [];
  }

  async searchContent(
    session: SessionSummary,
    query: string,
    signal?: AbortSignal,
  ): Promise<ContentMatch | null> {
    if (signal?.aborted) return null;
    const tokens = tokenizeQuery(query);
    if (tokens.length === 0) return null;

    const texts: string[] = [];

    const promptHistoryPath = joinPath(session.sourcePath, "prompt_history.json");
    if (await pathExists(promptHistoryPath)) {
      try {
        const prompts = (await Bun.file(promptHistoryPath).json()) as unknown;
        if (Array.isArray(prompts)) {
          for (const p of prompts) {
            if (typeof p === "string" && p.trim()) texts.push(p.trim());
          }
        }
      } catch {
        // ignore
      }
    }

    if (signal?.aborted) return null;

    const storeDbPath = joinPath(session.sourcePath, "store.db");
    if (await pathExists(storeDbPath)) {
      const msgs = readStoreDbMessages(storeDbPath);
      for (const m of msgs) texts.push(m.text);
    }

    return matchTextsAgainstQuery(texts, query);
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const bin =
      resolveBinary("cursor-agent", ["cursor-agent", "agent"], config) ??
      "cursor-agent";
    return {
      kind: "exec",
      command: [bin, "--resume", session.nativeId],
      cwd: session.cwd,
    };
  }
}
