import {
  basenamePath,
  getHomeDir,
  joinPath,
  resolveBinary,
} from "../config.ts";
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
  parseJsonLines,
  parseTimestamp,
  projectNameFromCwd,
  readFileHead,
  scanGlob,
  searchJsonlFile,
} from "./utils.ts";

function isCodexBoilerplate(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  return (
    t.startsWith("# AGENTS.md") ||
    t.startsWith("<environment_context>") ||
    t.startsWith("<permissions instructions>") ||
    t.startsWith("<INSTRUCTIONS>") ||
    t.startsWith("<collaboration_mode>") ||
    t.startsWith("<command-name>") ||
    t.startsWith("<local-command-") ||
    t.startsWith("Context handoff (") ||
    t.startsWith("[Historical ") ||
    t.startsWith("<app-context>") ||
    t.startsWith("You are an AI coding assistant")
  );
}

function extractCodexUuidFromFilename(filePath: string): string {
  const name = basenamePath(filePath).replace(/\.jsonl$/, "");
  // rollout-2026-12-04T12-14-41-01a23fcc-3de5-7fb1-a9bc-48aee2a8d59d
  const uuidMatch = name.match(
    /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
  );
  return uuidMatch?.[1] ?? name;
}

function extractCodexEntryMessage(
  obj: Record<string, unknown>,
): { role: "user" | "assistant"; text: string; timestamp?: number } | null {
  const type = obj.type;
  const payload = obj.payload as Record<string, unknown> | undefined;
  if (!payload || typeof payload !== "object") return null;
  const ts = parseTimestamp(obj.timestamp) || undefined;

  if (type === "event_msg") {
    const pType = payload.type;
    if (pType === "user_message" && typeof payload.message === "string") {
      const text = cleanPromptText(payload.message);
      if (text && !isCodexBoilerplate(text)) {
        return { role: "user", text, timestamp: ts };
      }
    }
    if (pType === "agent_message" && typeof payload.message === "string") {
      const text = payload.message.trim();
      if (text) return { role: "assistant", text, timestamp: ts };
    }
    return null;
  }

  if (type === "response_item") {
    const role = payload.role;
    if (role !== "user" && role !== "assistant") return null;
    const rawText = extractTextFromContent(payload.content);
    const text = role === "user" ? cleanPromptText(rawText) : rawText.trim();
    if (!text) return null;
    if (isCodexBoilerplate(text)) return null;
    return { role, text, timestamp: ts };
  }

  return null;
}

export class CodexAdapter implements HarnessAdapter {
  readonly id = "codex" as const;
  readonly displayName = "Codex";
  readonly shortName = "Codex";
  readonly badgeColor = "\x1b[38;5;78m"; // green

  private readonly dataPath: string;
  private readonly config: SeshConfig;

  constructor(config: SeshConfig, overridePath?: string) {
    this.config = config;
    this.dataPath =
      overridePath ??
      config.extraPaths.codex ??
      joinPath(getHomeDir(), ".codex", "sessions");
  }

  async detect(): Promise<AdapterStatus> {
    const installed = await dirExists(this.dataPath);
    const binary = resolveBinary("codex", ["codex", "lcodex"], this.config);
    return {
      id: this.id,
      displayName: this.displayName,
      installed,
      dataPath: this.dataPath,
      binary,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const files = await scanGlob(this.dataPath, "**/*.jsonl");

    const parsed = await mapWithConcurrency(files, 16, async (filePath) => {
      try {
        const stat = await Bun.file(filePath).stat();
        if (stat.size === 0) return null;

        let head = await readFileHead(filePath, 98304);
        let entries = parseJsonLines(head);
        if (entries.length === 0) return null;

        let sessionId = extractCodexUuidFromFilename(filePath);
        let cwd: string | undefined;
        let createdAt = 0;
        let firstUserText: string | undefined;

        const scanEntries = (list: Record<string, unknown>[]) => {
          for (const obj of list) {
            const type = obj.type;
            const payload = obj.payload as Record<string, unknown> | undefined;

            if (
              type === "session_meta" &&
              payload &&
              typeof payload === "object"
            ) {
              if (typeof payload.id === "string" && payload.id) {
                sessionId = payload.id;
              } else if (
                typeof payload.session_id === "string" &&
                payload.session_id
              ) {
                sessionId = payload.session_id;
              }
              if (!cwd && typeof payload.cwd === "string" && payload.cwd) {
                cwd = payload.cwd;
              }
              const metaTs = parseTimestamp(payload.timestamp ?? obj.timestamp);
              if (metaTs > 0 && (createdAt === 0 || metaTs < createdAt)) {
                createdAt = metaTs;
              }
            } else if (
              type === "turn_context" &&
              !cwd &&
              payload &&
              typeof payload.cwd === "string"
            ) {
              cwd = payload.cwd;
            }

            if (!firstUserText) {
              const msg = extractCodexEntryMessage(obj);
              if (msg && msg.role === "user") {
                firstUserText = msg.text;
              }
            }
          }
        };

        scanEntries(entries);

        // Some rollouts have large AGENTS.md / context handoffs before the first real user prompt
        if (!firstUserText && stat.size > 98304) {
          head = await readFileHead(filePath, 262144);
          entries = parseJsonLines(head);
          scanEntries(entries);
        }

        const updatedAt = stat.mtimeMs;
        if (!createdAt) createdAt = stat.birthtimeMs || updatedAt;

        return {
          id: `codex:${sessionId}`,
          nativeId: sessionId,
          harness: this.id,
          title: formatTitle(firstUserText ?? sessionId),
          cwd,
          projectName: projectNameFromCwd(cwd),
          createdAt,
          updatedAt,
          sourcePath: filePath,
          preview: firstUserText ? formatPreview(firstUserText) : undefined,
        } satisfies SessionSummary;
      } catch {
        return null;
      }
    });

    return parsed.filter((s) => s !== null);
  }

  async loadMessages(session: SessionSummary): Promise<SessionMessage[]> {
    try {
      const raw = await Bun.file(session.sourcePath).text();
      const messages: SessionMessage[] = [];
      let prevKey = "";
      for (const obj of parseJsonLines(raw)) {
        const msg = extractCodexEntryMessage(obj);
        if (!msg) continue;
        // Deduplicate when both event_msg and response_item record the same user/assistant turn
        const key = `${msg.role}:${msg.text.slice(0, 120)}`;
        if (key === prevKey) continue;
        prevKey = key;
        messages.push(msg);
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
    return searchJsonlFile(
      session.sourcePath,
      query,
      (obj) => extractCodexEntryMessage(obj)?.text ?? null,
      signal,
    );
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const bin = resolveBinary("codex", ["codex", "lcodex"], config) ?? "codex";
    return {
      kind: "exec",
      command: [bin, "resume", session.nativeId],
      cwd: session.cwd,
    };
  }
}
