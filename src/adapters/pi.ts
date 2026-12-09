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

function extractPiMessage(
  obj: Record<string, unknown>,
): SessionMessage | null {
  if (obj.type !== "message") return null;
  const msg = obj.message as Record<string, unknown> | undefined;
  if (!msg || typeof msg !== "object") return null;
  const role = msg.role;
  if (role !== "user" && role !== "assistant") return null;
  const raw = extractTextFromContent(msg.content);
  const text = role === "user" ? cleanPromptText(raw) : raw.trim();
  if (!text) return null;
  const ts = parseTimestamp(msg.timestamp ?? obj.timestamp) || undefined;
  return { role, text, timestamp: ts };
}

function extractPiSearchText(obj: Record<string, unknown>): string | null {
  if (obj.type === "session_info" && typeof obj.name === "string") {
    return obj.name;
  }
  return extractPiMessage(obj)?.text ?? null;
}

export class PiAdapter implements HarnessAdapter {
  readonly id = "pi" as const;
  readonly displayName = "pi";
  readonly shortName = "pi";
  readonly badgeColor = "\x1b[38;5;213m"; // pink/magenta

  private readonly dataPath: string;
  private readonly config: SeshConfig;

  constructor(config: SeshConfig, overridePath?: string) {
    this.config = config;
    this.dataPath =
      overridePath ??
      config.extraPaths.pi ??
      joinPath(getHomeDir(), ".pi", "agent", "sessions");
  }

  async detect(): Promise<AdapterStatus> {
    const installed = await dirExists(this.dataPath);
    const binary = resolveBinary("pi", ["pi"], this.config);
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

    const parsed = await mapWithConcurrency(files, 16, async (filePath) => {
      try {
        const stat = await Bun.file(filePath).stat();
        if (stat.size === 0) return null;

        const [head, tail] = await Promise.all([
          readFileHead(filePath, 49152),
          stat.size > 49152 ? readFileTail(filePath, 16384) : Promise.resolve(""),
        ]);

        const entries = [...parseJsonLines(head), ...parseJsonLines(tail)];
        if (entries.length === 0) return null;

        const stem = basenamePath(filePath).replace(/\.jsonl$/, "");
        const idFromFile = stem.includes("_")
          ? stem.slice(stem.indexOf("_") + 1)
          : stem;

        let sessionId = idFromFile;
        let cwd: string | undefined;
        let createdAt = 0;
        let sessionName: string | undefined;
        let firstUserText: string | undefined;

        for (const obj of entries) {
          if (obj.type === "session") {
            if (typeof obj.id === "string" && obj.id) sessionId = obj.id;
            if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
            const ts = parseTimestamp(obj.timestamp);
            if (ts > 0) createdAt = ts;
          } else if (obj.type === "session_info" && typeof obj.name === "string" && obj.name.trim()) {
            sessionName = obj.name.trim();
          } else if (!firstUserText) {
            const msg = extractPiMessage(obj);
            if (msg && msg.role === "user") {
              firstUserText = msg.text;
            }
          }
        }

        if (!cwd) {
          const encodedDir = basenamePath(dirnamePath(filePath));
          cwd = await decodeEncodedCwd(encodedDir);
        }

        const updatedAt = stat.mtimeMs;
        if (!createdAt) createdAt = stat.birthtimeMs || updatedAt;

        return {
          id: `pi:${sessionId}`,
          nativeId: sessionId,
          harness: this.id,
          title: formatTitle(sessionName ?? firstUserText ?? sessionId),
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
        const msg = extractPiMessage(obj);
        if (msg) messages.push(msg);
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
      extractPiSearchText,
      signal,
    );
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const bin = resolveBinary("pi", ["pi"], config) ?? "pi";
    return {
      kind: "exec",
      command: [bin, "--session", session.sourcePath],
      cwd: session.cwd,
    };
  }
}
