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

function extractOmpMessage(
  obj: Record<string, unknown>,
): SessionMessage | null {
  const ts = parseTimestamp(obj.timestamp) || undefined;

  if (obj.type === "message") {
    const msg = obj.message as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== "object") return null;
    const role = msg.role;
    if (role !== "user" && role !== "assistant") return null;
    const raw = extractTextFromContent(msg.content);
    const text = role === "user" ? cleanPromptText(raw) : raw.trim();
    if (!text) return null;
    return { role, text, timestamp: parseTimestamp(msg.timestamp) || ts };
  }

  if (obj.type === "custom_message" && obj.attribution === "user") {
    const details = obj.details as Record<string, unknown> | undefined;
    const promptText =
      details && typeof details.prompt === "string" && details.prompt.trim()
        ? details.prompt.trim()
        : extractTextFromContent(obj.content);
    const text = cleanPromptText(promptText);
    if (!text) return null;
    return { role: "user", text, timestamp: ts };
  }

  return null;
}

function extractOmpSearchText(obj: Record<string, unknown>): string | null {
  if (
    (obj.type === "title" || obj.type === "title_change") &&
    typeof obj.title === "string"
  ) {
    return obj.title;
  }
  return extractOmpMessage(obj)?.text ?? null;
}

export class OmpAdapter implements HarnessAdapter {
  readonly id = "omp" as const;
  readonly displayName = "oh-my-pi";
  readonly shortName = "omp";
  readonly badgeColor = "\x1b[38;5;141m"; // purple

  private readonly dataPath: string;
  private readonly config: SeshConfig;

  constructor(config: SeshConfig, overridePath?: string) {
    this.config = config;
    this.dataPath =
      overridePath ??
      config.extraPaths.omp ??
      joinPath(getHomeDir(), ".omp", "agent", "sessions");
  }

  async detect(): Promise<AdapterStatus> {
    const installed = await dirExists(this.dataPath);
    const binary = resolveBinary("omp", ["omp"], this.config);
    return {
      id: this.id,
      displayName: this.displayName,
      installed,
      dataPath: this.dataPath,
      binary,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    // Only direct *.jsonl inside each encoded-cwd folder (ignores .lock.os and sibling log dirs)
    const files = await scanGlob(this.dataPath, "*/*.jsonl");

    const parsed = await mapWithConcurrency(files, 16, async (filePath) => {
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

        const stem = basenamePath(filePath).replace(/\.jsonl$/, "");
        const idFromFile = stem.includes("_")
          ? stem.slice(stem.indexOf("_") + 1)
          : stem;

        let sessionId = idFromFile;
        let cwd: string | undefined;
        let createdAt = 0;
        let explicitTitle: string | undefined;
        let firstUserText: string | undefined;

        for (const obj of entries) {
          if (obj.type === "session") {
            if (typeof obj.id === "string" && obj.id) sessionId = obj.id;
            if (typeof obj.cwd === "string" && obj.cwd) cwd = obj.cwd;
            const ts = parseTimestamp(obj.timestamp);
            if (ts > 0) createdAt = ts;
          } else if (
            (obj.type === "title" || obj.type === "title_change") &&
            typeof obj.title === "string" &&
            obj.title.trim()
          ) {
            explicitTitle = obj.title.trim();
          } else if (!firstUserText) {
            const msg = extractOmpMessage(obj);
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
          id: `omp:${sessionId}`,
          nativeId: sessionId,
          harness: this.id,
          title: formatTitle(explicitTitle ?? firstUserText ?? sessionId),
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
        const msg = extractOmpMessage(obj);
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
      extractOmpSearchText,
      signal,
    );
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const bin = resolveBinary("omp", ["omp"], config) ?? "omp";
    return {
      kind: "exec",
      command: [bin, "--session", session.sourcePath],
      cwd: session.cwd,
    };
  }
}
