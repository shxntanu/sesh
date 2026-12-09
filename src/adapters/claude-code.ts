import {
  basenamePath,
  dirnamePath,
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
  decodeEncodedCwd,
  dirExists,
  extractTextFromContent,
  formatPreview,
  formatTitle,
  mapWithConcurrency,
  parseJsonLines,
  parseTimestamp,
  projectNameFromCwd,
  readFileHead,
  readFileTail,
  scanGlob,
  searchJsonlFile,
} from "./utils.ts";

function extractClaudeEntryText(obj: Record<string, unknown>): string | null {
  const type = obj.type;
  if (type === "user" || type === "assistant") {
    if (obj.isMeta === true) return null;
    const msg = obj.message as Record<string, unknown> | undefined;
    if (!msg) return null;
    const text = cleanPromptText(extractTextFromContent(msg.content));
    return text || null;
  }
  if (type === "summary" && typeof obj.summary === "string") {
    return obj.summary;
  }
  if (type === "custom-title" && typeof obj.customTitle === "string") {
    return obj.customTitle;
  }
  if (type === "ai-title" && typeof obj.aiTitle === "string") {
    return obj.aiTitle;
  }
  return null;
}

export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly id = "claude" as const;
  readonly displayName = "Claude Code";
  readonly shortName = "Claude";
  readonly badgeColor = "\x1b[38;5;208m"; // warm orange

  private readonly dataPath: string;
  private readonly config: SeshConfig;

  constructor(config: SeshConfig, overridePath?: string) {
    this.config = config;
    this.dataPath =
      overridePath ??
      config.extraPaths.claude ??
      joinPath(getHomeDir(), ".claude", "projects");
  }

  async detect(): Promise<AdapterStatus> {
    const installed = await dirExists(this.dataPath);
    const binary = resolveBinary("claude", ["claude"], this.config);
    return {
      id: this.id,
      displayName: this.displayName,
      installed,
      dataPath: this.dataPath,
      binary,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    const files = await scanGlob(this.dataPath, "*/*.jsonl");
    const mainFiles = files.filter((f) => {
      const name = basenamePath(f);
      return !name.startsWith("agent-");
    });

    const parsed = await mapWithConcurrency(mainFiles, 16, async (filePath) => {
      try {
        const stat = await Bun.file(filePath).stat();
        if (stat.size === 0) return null;

        const [head, tail] = await Promise.all([
          readFileHead(filePath, 49152),
          stat.size > 49152
            ? readFileTail(filePath, 16384)
            : Promise.resolve(""),
        ]);

        const entries = [...parseJsonLines(head), ...parseJsonLines(tail)];
        if (entries.length === 0) return null;

        let sessionId = basenamePath(filePath).replace(/\.jsonl$/, "");
        let cwd: string | undefined;
        let createdAt = 0;
        let customTitle: string | undefined;
        let aiTitle: string | undefined;
        let summaryTitle: string | undefined;
        let firstUserText: string | undefined;
        let isSidechainOnly = false;
        let sawNonSidechain = false;

        for (const obj of entries) {
          if (typeof obj.sessionId === "string" && obj.sessionId) {
            sessionId = obj.sessionId;
          }
          if (!cwd && typeof obj.cwd === "string" && obj.cwd) {
            cwd = obj.cwd;
          }
          if (obj.isSidechain === true) {
            isSidechainOnly = true;
          } else if (obj.type === "user" || obj.type === "assistant") {
            sawNonSidechain = true;
          }

          const ts = parseTimestamp(obj.timestamp);
          if (ts > 0 && (createdAt === 0 || ts < createdAt)) {
            createdAt = ts;
          }

          const type = obj.type;
          if (
            type === "custom-title" &&
            typeof obj.customTitle === "string" &&
            obj.customTitle.trim()
          ) {
            customTitle = obj.customTitle.trim();
          } else if (type === "ai-title") {
            const t =
              typeof obj.aiTitle === "string"
                ? obj.aiTitle
                : typeof obj.title === "string"
                  ? obj.title
                  : undefined;
            if (t?.trim()) aiTitle = t.trim();
          } else if (
            type === "summary" &&
            typeof obj.summary === "string" &&
            obj.summary.trim()
          ) {
            summaryTitle = obj.summary.trim();
          } else if (type === "user" && !firstUserText && obj.isMeta !== true) {
            const msg = obj.message as Record<string, unknown> | undefined;
            if (msg) {
              const text = cleanPromptText(extractTextFromContent(msg.content));
              if (text && !text.startsWith("<command-name>")) {
                firstUserText = text;
              }
            }
          }
        }

        if (isSidechainOnly && !sawNonSidechain) return null;

        if (!cwd) {
          const encodedDir = basenamePath(dirnamePath(filePath));
          cwd = await decodeEncodedCwd(encodedDir);
        }

        const updatedAt = stat.mtimeMs;
        if (!createdAt) createdAt = stat.birthtimeMs || updatedAt;

        const rawTitle =
          customTitle ?? aiTitle ?? summaryTitle ?? firstUserText ?? sessionId;

        return {
          id: `claude:${sessionId}`,
          nativeId: sessionId,
          harness: this.id,
          title: formatTitle(rawTitle),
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
      for (const obj of parseJsonLines(raw)) {
        const type = obj.type;
        if (type !== "user" && type !== "assistant") continue;
        if (obj.isMeta === true) continue;
        const msg = obj.message as Record<string, unknown> | undefined;
        if (!msg) continue;
        const text = cleanPromptText(extractTextFromContent(msg.content));
        if (!text) continue;
        const ts = parseTimestamp(obj.timestamp);
        messages.push({
          role: type === "user" ? "user" : "assistant",
          text,
          timestamp: ts || undefined,
        });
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
      extractClaudeEntryText,
      signal,
    );
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const bin = resolveBinary("claude", ["claude"], config) ?? "claude";
    return {
      kind: "exec",
      command: [bin, "--resume", session.nativeId],
      cwd: session.cwd,
    };
  }
}
