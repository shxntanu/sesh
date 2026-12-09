import { basenamePath, getHomeDir, joinPath, resolveBinary } from "../config.ts";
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
  projectNameFromCwd,
  readFileHead,
  scanGlob,
  searchJsonlFile,
} from "./utils.ts";

function extractGrokMessage(
  obj: Record<string, unknown>,
): SessionMessage | null {
  const role = obj.role;
  if (role !== "user" && role !== "assistant") return null;
  const msg = obj.message as Record<string, unknown> | undefined;
  const content = msg ? msg.content : obj.content;
  const raw = extractTextFromContent(content);
  const text = role === "user" ? cleanPromptText(raw) : raw.trim();
  if (!text) return null;
  return { role, text };
}

function extractGrokProjectDir(rootPath: string, filePath: string): string | undefined {
  const prefix = rootPath.endsWith("/") ? rootPath : `${rootPath}/`;
  if (!filePath.startsWith(prefix)) return undefined;
  const rel = filePath.slice(prefix.length);
  const firstSeg = rel.split("/")[0];
  return firstSeg || undefined;
}

export class GrokAdapter implements HarnessAdapter {
  readonly id = "grok" as const;
  readonly displayName = "Grok Build";
  readonly shortName = "Grok";
  readonly badgeColor = "\x1b[38;5;220m"; // gold/yellow

  private readonly dataPath: string;
  private readonly config: SeshConfig;

  constructor(config: SeshConfig, overridePath?: string) {
    this.config = config;
    this.dataPath =
      overridePath ??
      config.extraPaths.grok ??
      joinPath(getHomeDir(), ".grok", "agent-host-daemon", "projects");
  }

  async detect(): Promise<AdapterStatus> {
    const installed = await dirExists(this.dataPath);
    const binary = resolveBinary(
      "grok",
      ["grok", "cursor-agent", "cursor"],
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
    const files = await scanGlob(this.dataPath, "*/agent-transcripts/**/*.jsonl");
    // Filter out subagents if nested under subagents/
    const mainFiles = files.filter((f) => !f.includes("/subagents/"));

    const parsed = await mapWithConcurrency(mainFiles, 16, async (filePath) => {
      try {
        const stat = await Bun.file(filePath).stat();
        if (stat.size === 0) return null;

        const head = await readFileHead(filePath, 32768);
        const entries = parseJsonLines(head);
        if (entries.length === 0) return null;

        const sessionId = basenamePath(filePath).replace(/\.jsonl$/, "");
        let firstUserText: string | undefined;

        for (const obj of entries) {
          const msg = extractGrokMessage(obj);
          if (msg && msg.role === "user") {
            firstUserText = msg.text;
            break;
          }
        }

        const encodedProject = extractGrokProjectDir(this.dataPath, filePath);
        const cwd = encodedProject
          ? await decodeEncodedCwd(encodedProject)
          : undefined;

        const updatedAt = stat.mtimeMs;
        const createdAt = stat.birthtimeMs || updatedAt;

        return {
          id: `grok:${sessionId}`,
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
      for (const obj of parseJsonLines(raw)) {
        const msg = extractGrokMessage(obj);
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
      (obj) => extractGrokMessage(obj)?.text ?? null,
      signal,
    );
  }

  getOpenCommand(session: SessionSummary, config: SeshConfig): OpenAction {
    const grokBin = resolveBinary("grok", ["grok"], config);
    if (grokBin) {
      return {
        kind: "exec",
        command: [grokBin, "--resume", session.nativeId],
        cwd: session.cwd,
      };
    }
    const cursorBin = resolveBinary("cursor-app", ["cursor"], config);
    if (cursorBin && session.cwd) {
      return {
        kind: "spawn-detached",
        command: [cursorBin, session.cwd],
        note: `Opened workspace in Cursor for Grok Build transcript ${session.nativeId}`,
      };
    }
    return {
      kind: "spawn-detached",
      command: ["open", "-a", "Cursor", ...(session.cwd ? [session.cwd] : [])],
      note: `Grok Build transcript: ${session.sourcePath}`,
    };
  }
}
