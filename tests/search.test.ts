import { describe, expect, test } from "bun:test";
import {
  cleanPromptText,
  extractMatchSnippet,
  formatRelativeTime,
  matchesCwdFilter,
  matchTextsAgainstQuery,
} from "../src/adapters/utils.ts";
import { DEFAULT_CONFIG } from "../src/config.ts";
import { LiveSearchEngine, scoreSessionMetadata } from "../src/search/live-search.ts";
import { parseKeyChunk } from "../src/tui/keybindings.ts";
import { renderFrame, truncateAnsi } from "../src/tui/render.ts";
import type {
  AdapterStatus,
  ContentMatch,
  HarnessAdapter,
  OpenAction,
  SessionMessage,
  SessionSummary,
} from "../src/types.ts";

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: overrides.id ?? "claude:sess-1",
    nativeId: overrides.nativeId ?? "sess-1",
    harness: overrides.harness ?? "claude",
    title: overrides.title ?? "Default Session",
    cwd: overrides.cwd ?? "/tmp/project",
    projectName: overrides.projectName ?? "project",
    createdAt: overrides.createdAt ?? 1700000000000,
    updatedAt: overrides.updatedAt ?? 1700000000000,
    sourcePath: overrides.sourcePath ?? "/tmp/project/sess-1.jsonl",
    preview: overrides.preview,
  };
}

class MockAdapter implements HarnessAdapter {
  readonly id = "claude" as const;
  readonly displayName = "Claude Code";
  readonly shortName = "Claude";
  readonly badgeColor = "\x1b[38;5;208m";

  constructor(
    private readonly sessions: SessionSummary[],
    private readonly bodies: Record<string, string[]>,
  ) {}

  async detect(): Promise<AdapterStatus> {
    return {
      id: this.id,
      displayName: this.displayName,
      installed: true,
      dataPath: "/tmp/mock",
      sessionCount: this.sessions.length,
    };
  }

  async listSessions(): Promise<SessionSummary[]> {
    return this.sessions;
  }

  async loadMessages(session: SessionSummary): Promise<SessionMessage[]> {
    return (this.bodies[session.id] ?? []).map((text) => ({
      role: "user",
      text,
    }));
  }

  async searchContent(
    session: SessionSummary,
    query: string,
    signal?: AbortSignal,
  ): Promise<ContentMatch | null> {
    if (signal?.aborted) return null;
    return matchTextsAgainstQuery(this.bodies[session.id] ?? [], query);
  }

  getOpenCommand(session: SessionSummary): OpenAction {
    return { kind: "exec", command: ["claude", "--resume", session.nativeId], cwd: session.cwd };
  }
}

describe("Search Scoring, Filtering & Snippets", () => {
  test("ranks title match > project match > preview match", () => {
    const now = 1796544000000;
    const titleHit = makeSession({
      id: "claude:1",
      title: "Kubernetes ingress TLS debugging",
      projectName: "infra",
      updatedAt: now - 3600_000,
    });
    const projectHit = makeSession({
      id: "claude:2",
      title: "Fix health check",
      projectName: "kubernetes-ops",
      updatedAt: now - 3600_000,
    });
    const previewHit = makeSession({
      id: "claude:3",
      title: "General question",
      projectName: "notes",
      preview: "How do I debug kubernetes pods?",
      updatedAt: now - 3600_000,
    });

    const sTitle = scoreSessionMetadata(titleHit, "kubernetes", now);
    const sProject = scoreSessionMetadata(projectHit, "kubernetes", now);
    const sPreview = scoreSessionMetadata(previewHit, "kubernetes", now);

    expect(sTitle).not.toBeNull();
    expect(sProject).not.toBeNull();
    expect(sPreview).not.toBeNull();
    expect(sTitle?.score).toBeGreaterThan(sProject?.score ?? 0);
    expect(sProject?.score).toBeGreaterThan(sPreview?.score ?? 0);
  });

  test("enforces multi-token AND semantics", () => {
    const session = makeSession({
      title: "Prometheus alerting rules",
      preview: "Configure Alertmanager routes",
    });
    expect(scoreSessionMetadata(session, "prometheus alertmanager")).not.toBeNull();
    expect(scoreSessionMetadata(session, "prometheus nonexistent")).toBeNull();
  });

  test("matchesCwdFilter matches exact & subdirectories without leaking parent dirs", () => {
    expect(matchesCwdFilter("/Users/dev/code/sesh", "/Users/dev/code/sesh")).toBe(true);
    expect(matchesCwdFilter("/Users/dev/code/sesh/packages/cli", "/Users/dev/code/sesh")).toBe(true);
    expect(matchesCwdFilter("/Users/dev", "/Users/dev/code/sesh")).toBe(false);
    expect(matchesCwdFilter("/Users/dev/code/sesh-other", "/Users/dev/code/sesh")).toBe(false);
    expect(matchesCwdFilter(undefined, "/Users/dev/code/sesh")).toBe(false);
  });

  test("extractMatchSnippet centers around matched term with ellipses", () => {
    const longText = `${"a".repeat(120)} targetKeyword ${"b".repeat(120)}`;
    const snippet = extractMatchSnippet(longText, "targetKeyword", 25);
    expect(snippet).toContain("targetKeyword");
    expect(snippet.startsWith("…")).toBe(true);
    expect(snippet.endsWith("…")).toBe(true);
  });

  test("cleanPromptText unwraps <user_query> and strips system tags", () => {
    const wrapped = `<timestamp>Today</timestamp>\n<user_query>\nFix the memory leak in worker.ts\n</user_query>`;
    expect(cleanPromptText(wrapped)).toBe("Fix the memory leak in worker.ts");
  });

  test("formatRelativeTime formats seconds, minutes, hours, days, weeks", () => {
    const now = 1796544000000;
    expect(formatRelativeTime(now - 10_000, now)).toBe("just now");
    expect(formatRelativeTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(formatRelativeTime(now - 3 * 3600_000, now)).toBe("3h ago");
    expect(formatRelativeTime(now - 4 * 86400_000, now)).toBe("4d ago");
    expect(formatRelativeTime(now - 21 * 86400_000, now)).toBe("3w ago");
  });

  test("LiveSearchEngine merges Tier 1 metadata + Tier 2 deep body matches and supports abort", async () => {
    const s1 = makeSession({ id: "claude:meta", title: "SQLite FTS5 design", updatedAt: 2000 });
    const s2 = makeSession({ id: "claude:body", title: "Backend refactor", updatedAt: 3000 });
    const adapter = new MockAdapter([s1, s2], {
      "claude:meta": ["We evaluated SQLite FTS5 indexing."],
      "claude:body": ["Deep inside the logs we mentioned FTS5 trigram tokenizer."],
    });

    const engine = new LiveSearchEngine([adapter]);
    const sessions = await engine.loadSessions();

    const metaOnly = engine.searchMetadata(sessions, "fts5");
    expect(metaOnly.map((r) => r.session.id)).toEqual(["claude:meta"]);

    let progressCalls = 0;
    const deep = await engine.searchDeep(sessions, "fts5", {}, {
      onProgress: () => {
        progressCalls++;
      },
    });
    expect(progressCalls).toBeGreaterThan(0);
    expect(deep.map((r) => r.session.id)).toEqual(["claude:meta", "claude:body"]);
    expect(deep[1]?.snippet).toContain("trigram tokenizer");

    // Aborted signal returns cleanly without crashing
    const ac = new AbortController();
    ac.abort();
    const aborted = await engine.searchDeep(sessions, "fts5", {}, { signal: ac.signal });
    expect(aborted.length).toBeGreaterThanOrEqual(1);
  });
});

describe("TUI Keybindings & Renderer", () => {
  test("parseKeyChunk decodes arrows, shortcuts, and typed characters", () => {
    const enc = new TextEncoder();
    expect(parseKeyChunk(enc.encode("\x1b[A"))).toEqual([{ type: "up" }]);
    expect(parseKeyChunk(enc.encode("\x1b[B"))).toEqual([{ type: "down" }]);
    expect(parseKeyChunk(enc.encode("\x1b[Z"))).toEqual([{ type: "shift-tab" }]);
    expect(parseKeyChunk(enc.encode("\t"))).toEqual([{ type: "tab" }]);
    expect(parseKeyChunk(enc.encode("\x07"))).toEqual([{ type: "toggle-cwd" }]);
    expect(parseKeyChunk(enc.encode("\x19"))).toEqual([{ type: "copy" }]);
    expect(parseKeyChunk(enc.encode("\r"))).toEqual([{ type: "enter" }]);
    expect(parseKeyChunk(enc.encode("\x1b"))).toEqual([{ type: "quit" }]);
    expect(parseKeyChunk(enc.encode("abc"))).toEqual([
      { type: "char", value: "a" },
      { type: "char", value: "b" },
      { type: "char", value: "c" },
    ]);
  });

  test("truncateAnsi and renderFrame produce bounded terminal output", () => {
    const colored = "\x1b[32mHello world from sesh CLI\x1b[0m";
    const truncated = truncateAnsi(colored, 10);
    expect(Bun.stringWidth(truncated)).toBeLessThanOrEqual(10);

    const s1 = makeSession({ id: "claude:1", title: "Build sesh TUI" });
    const adapter = new MockAdapter([s1], {});
    const frame = renderFrame({
      width: 100,
      height: 24,
      query: "sesh",
      activeHarness: "all",
      cwdOnly: false,
      cwdPath: "/tmp/project",
      adapters: [adapter],
      allSessionCount: 1,
      results: [{ session: s1, score: 100, matchedFields: ["title"] }],
      selectedIndex: 0,
      listScrollOffset: 0,
      previewMessages: [{ role: "user", text: "Build sesh TUI cleanly." }],
      previewLoading: false,
      previewScrollOffset: 0,
      scanning: false,
      scanScanned: 0,
      scanTotal: 0,
      loadingInitial: false,
      config: DEFAULT_CONFIG,
    });

    expect(frame.output).toContain("Build ");
    expect(frame.output).toContain("USER");
    expect(frame.visibleItems).toBeGreaterThan(0);
  });
});
