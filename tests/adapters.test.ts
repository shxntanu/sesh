import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code.ts";
import { CodexAdapter } from "../src/adapters/codex.ts";
import { CursorAgentAdapter } from "../src/adapters/cursor-agent.ts";
import { CursorAppAdapter } from "../src/adapters/cursor-app.ts";
import { GrokAdapter } from "../src/adapters/grok.ts";
import { OmpAdapter } from "../src/adapters/omp.ts";
import { PiAdapter } from "../src/adapters/pi.ts";
import { T3CodeAdapter } from "../src/adapters/t3-code.ts";
import { resolveSessionByIdOrPrefix } from "../src/cli/open.ts";
import { DEFAULT_CONFIG, joinPath } from "../src/config.ts";
import type { SeshConfig, SessionSummary } from "../src/types.ts";

const FIXTURES_DIR = joinPath(import.meta.dir, "fixtures");
const TMP_SQLITE_DIR = `/tmp/sesh-test-${Date.now()}`;

const cursorAppDbPath = joinPath(TMP_SQLITE_DIR, "cursor-state.vscdb");
const cursorWsDir = joinPath(TMP_SQLITE_DIR, "workspaceStorage");
const t3DbPath = joinPath(TMP_SQLITE_DIR, "t3-statev2.sqlite");

function toHex(str: string): string {
  return Array.from(new TextEncoder().encode(str))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

beforeAll(async () => {
  // Build Cursor App SQLite fixture + workspace.json
  await Bun.write(
    joinPath(cursorWsDir, "ws-alpha", "workspace.json"),
    JSON.stringify({ folder: "file:///tmp/alpha-project" }),
  );

  const cursorDb = new Database(cursorAppDbPath, { create: true });
  cursorDb.run(`
    CREATE TABLE composerHeaders (
      composerId TEXT PRIMARY KEY,
      workspaceId TEXT,
      createdAt INTEGER,
      lastUpdatedAt INTEGER,
      isArchived INTEGER,
      isSubagent INTEGER,
      value TEXT
    )
  `);
  cursorDb.run(`CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value BLOB)`);

  cursorDb.run(
    `INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "comp-001",
      "ws-alpha",
      1794900000000,
      1794910000000,
      0,
      0,
      JSON.stringify({ name: "Fix OAuth PKCE callback", createdAt: 1794900000000 }),
    ],
  );
  // Subagent should be skipped
  cursorDb.run(
    `INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["comp-sub", "ws-alpha", 1794900000000, 1794910000000, 0, 1, JSON.stringify({ name: "Subagent" })],
  );
  // Empty blank tab should be skipped
  cursorDb.run(
    `INSERT INTO composerHeaders VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["comp-blank", "ws-alpha", 1794900000000, 1794910000000, 0, 0, JSON.stringify({ type: "head" })],
  );

  cursorDb.run(`INSERT INTO cursorDiskKV VALUES (?, ?)`, [
    "bubbleId:comp-001:b1",
    JSON.stringify({ type: 1, text: "Why does PKCE state verification fail on Safari?", createdAt: "2026-11-17T10:00:00.000Z" }),
  ]);
  cursorDb.run(`INSERT INTO cursorDiskKV VALUES (?, ?)`, [
    "bubbleId:comp-001:b2",
    JSON.stringify({ type: 2, text: "Check SameSite=Lax on the OAuth verifier cookie.", createdAt: "2026-11-17T10:00:05.000Z" }),
  ]);
  cursorDb.close();

  // Build T3 Code v2 SQLite fixture
  const t3Db = new Database(t3DbPath, { create: true });
  t3Db.run(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT,
      workspace_root TEXT
    )
  `);
  t3Db.run(`
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      default_provider TEXT,
      created_at TEXT,
      updated_at TEXT,
      archived_at TEXT,
      deleted_at TEXT
    )
  `);
  t3Db.run(`
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT,
      role TEXT,
      created_at TEXT,
      payload_json TEXT,
      search_text TEXT
    )
  `);

  t3Db.run(`INSERT INTO projection_projects VALUES (?, ?, ?)`, [
    "proj-1",
    "sesh",
    "/tmp/sesh-repo",
  ]);
  t3Db.run(
    `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      "t3-thread-001",
      "proj-1",
      "Unified Session Search CLI",
      "cursor",
      "2026-12-06T08:00:00.000Z",
      "2026-12-06T08:30:00.000Z",
      null,
      null,
    ],
  );
  // Deleted and subagent threads should be ignored
  t3Db.run(
    `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ["t3-deleted", "proj-1", "Deleted Thread", "cursor", "2026-12-06T08:00:00.000Z", "2026-12-06T08:30:00.000Z", null, "2026-12-06T09:00:00.000Z"],
  );
  t3Db.run(
    `INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ["thread:subagent:xyz", "proj-1", "Subagent Thread", "cursor", "2026-12-06T08:00:00.000Z", "2026-12-06T08:30:00.000Z", null, null],
  );

  t3Db.run(
    `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)`,
    [
      "msg-1",
      "t3-thread-001",
      "user",
      "2026-12-06T08:00:01.000Z",
      JSON.stringify({ text: "Build a fast Bun SQLite FTS5 ready search engine." }),
      "",
    ],
  );
  t3Db.run(
    `INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, ?)`,
    [
      "msg-2",
      "t3-thread-001",
      "assistant",
      "2026-12-06T08:00:10.000Z",
      JSON.stringify({ text: "Implemented SearchEngine interface with LiveSearchEngine." }),
      "",
    ],
  );
  t3Db.close();

  // Also create store.db inside cursor-agent fixture
  const caDbPath = joinPath(TMP_SQLITE_DIR, "cursor-agent", "hash123", "ca-sess-001", "store.db");
  await Bun.write(
    joinPath(TMP_SQLITE_DIR, "cursor-agent", "hash123", "ca-sess-001", "meta.json"),
    await Bun.file(joinPath(FIXTURES_DIR, "cursor-agent", "hash123", "ca-sess-001", "meta.json")).text(),
  );
  await Bun.write(
    joinPath(TMP_SQLITE_DIR, "cursor-agent", "hash123", "ca-sess-001", "prompt_history.json"),
    await Bun.file(joinPath(FIXTURES_DIR, "cursor-agent", "hash123", "ca-sess-001", "prompt_history.json")).text(),
  );
  const caDb = new Database(caDbPath, { create: true });
  caDb.run(`CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)`);
  caDb.run(`CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)`);
  caDb.run(`INSERT INTO meta VALUES ('0', ?)`, [
    toHex(JSON.stringify({ agentId: "ca-sess-001", name: "Herdr Confirmation Prompt", createdAt: 1796102877946 })),
  ]);
  caDb.run(`INSERT INTO blobs VALUES ('b1', ?)`, [
    JSON.stringify({ role: "user", content: "<user_query>Add confirmation dialog when closing a workspace tab</user_query>" }),
  ]);
  caDb.run(`INSERT INTO blobs VALUES ('b2', ?)`, [
    JSON.stringify({ role: "assistant", content: "Updated keymap handler for Cmd+Shift+W confirmation modal." }),
  ]);
  caDb.close();
});

afterAll(async () => {
  await Bun.$`rm -rf ${TMP_SQLITE_DIR}`.quiet();
});

function requireValue<T>(val: T | null | undefined, label: string): T {
  if (val === null || val === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return val;
}

describe("Harness Adapters", () => {
  test("ClaudeCodeAdapter parses JSONL, loads messages, searches content, and builds resume cmd", async () => {
    const adapter = new ClaudeCodeAdapter(DEFAULT_CONFIG, joinPath(FIXTURES_DIR, "claude"));
    const status = await adapter.detect();
    expect(status.installed).toBe(true);

    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "claude session");
    expect(s.id).toBe("claude:claude-test-001");
    expect(s.title).toBe("Redis pooling setup");
    expect(s.cwd).toBe("/tmp/demo-app");
    expect(s.projectName).toBe("demo-app");

    const msgs = await adapter.loadMessages(s);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.role).toBe("user");
    expect(msgs[1]?.text).toContain("Bun.redis");

    const hit = await adapter.searchContent(s, "maxRetries");
    expect(hit).not.toBeNull();
    expect(hit?.snippet).toContain("maxRetries");

    const open = adapter.getOpenCommand(s, {
      ...DEFAULT_CONFIG,
      binaries: { claude: "/usr/local/bin/claude" },
    });
    expect(open).toEqual({
      kind: "exec",
      command: ["/usr/local/bin/claude", "--resume", "claude-test-001"],
      cwd: "/tmp/demo-app",
    });
  });

  test("CodexAdapter skips AGENTS.md boilerplate and respects binary override (e.g. lcodex)", async () => {
    const config: SeshConfig = {
      ...DEFAULT_CONFIG,
      binaries: { codex: "lcodex" },
    };
    const adapter = new CodexAdapter(config, joinPath(FIXTURES_DIR, "codex"));
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "codex session");
    expect(s.nativeId).toBe("01a23fcc-3de5-7fb1-a9bc-48aee2a8d59d");
    expect(s.title).toContain("Refactor the gRPC health check");
    expect(s.cwd).toBe("/tmp/backend-svc");

    const msgs = await adapter.loadMessages(s);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.text).not.toContain("AGENTS.md");

    const hit = await adapter.searchContent(s, "latency histograms");
    expect(hit).not.toBeNull();
    expect(hit?.snippet).toContain("latency histograms");

    const open = adapter.getOpenCommand(s, config);
    expect(open.kind).toBe("exec");
    if (open.kind === "exec") {
      expect(open.command[0]).toContain("lcodex");
      expect(open.command.slice(1)).toEqual([
        "resume",
        "01a23fcc-3de5-7fb1-a9bc-48aee2a8d59d",
      ]);
      expect(open.cwd).toBe("/tmp/backend-svc");
    }
  });

  test("PiAdapter parses session_info title and builds --session command", async () => {
    const adapter = new PiAdapter(DEFAULT_CONFIG, joinPath(FIXTURES_DIR, "pi"));
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "pi session");
    expect(s.id).toBe("pi:pi-sess-001");
    expect(s.title).toBe("HTTP trigger for YAML dump");
    expect(s.cwd).toBe("/tmp/sim-engine");

    const hit = await adapter.searchContent(s, "dump-yaml");
    expect(hit).not.toBeNull();

    const open = adapter.getOpenCommand(s, {
      ...DEFAULT_CONFIG,
      binaries: { pi: "/opt/bin/pi" },
    });
    expect(open).toEqual({
      kind: "exec",
      command: ["/opt/bin/pi", "--session", s.sourcePath],
      cwd: "/tmp/sim-engine",
    });
  });

  test("OmpAdapter strips nerd font icon from auto title and builds --session command", async () => {
    const adapter = new OmpAdapter(DEFAULT_CONFIG, joinPath(FIXTURES_DIR, "omp"));
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "omp session");
    expect(s.id).toBe("omp:omp-sess-001");
    expect(s.title).toBe("MAC: Review client randomization PRs");
    expect(s.cwd).toBe("/tmp/wifi-sim");

    const hit = await adapter.searchContent(s, "reassociation");
    expect(hit).not.toBeNull();

    const open = adapter.getOpenCommand(s, {
      ...DEFAULT_CONFIG,
      binaries: { omp: "/opt/bin/omp" },
    });
    expect(open).toEqual({
      kind: "exec",
      command: ["/opt/bin/omp", "--session", s.sourcePath],
      cwd: "/tmp/wifi-sim",
    });
  });

  test("GrokAdapter strips <user_query>/<timestamp> tags and searches transcript", async () => {
    const adapter = new GrokAdapter(DEFAULT_CONFIG, joinPath(FIXTURES_DIR, "grok"));
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "grok session");
    expect(s.id).toBe("grok:grok-sess-001");
    expect(s.title).toBe("Add Kubernetes liveness probe to the Go gateway.");

    const msgs = await adapter.loadMessages(s);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]?.text).toContain("/healthz");

    const hit = await adapter.searchContent(s, "livenessProbe");
    expect(hit).not.toBeNull();
  });

  test("CursorAppAdapter reads SQLite composerHeaders + bubbles and resolves workspace.json", async () => {
    const adapter = new CursorAppAdapter(DEFAULT_CONFIG, cursorAppDbPath, cursorWsDir);
    const sessions = await adapter.listSessions();
    // Subagent and blank composer should both be filtered out
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "cursor-app session");
    expect(s.id).toBe("cursor-app:comp-001");
    expect(s.title).toBe("Fix OAuth PKCE callback");
    expect(s.cwd).toBe("/tmp/alpha-project");
    expect(s.projectName).toBe("alpha-project");

    const msgs = await adapter.loadMessages(s);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.role).toBe("user");
    expect(msgs[1]?.text).toContain("SameSite=Lax");

    const hit = await adapter.searchContent(s, "SameSite");
    expect(hit).not.toBeNull();
    expect(hit?.snippet).toContain("SameSite=Lax");

    const open = adapter.getOpenCommand(s, {
      ...DEFAULT_CONFIG,
      binaries: { "cursor-app": "/usr/local/bin/cursor" },
    });
    expect(open.kind).toBe("spawn-detached");
    expect(open.command).toEqual(["/usr/local/bin/cursor", "/tmp/alpha-project"]);
  });

  test("CursorAgentAdapter reads meta.json, prompt_history.json, and store.db", async () => {
    const adapter = new CursorAgentAdapter(
      DEFAULT_CONFIG,
      joinPath(TMP_SQLITE_DIR, "cursor-agent"),
    );
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "cursor-agent session");
    expect(s.id).toBe("cursor-agent:ca-sess-001");
    expect(s.title).toBe("Herdr Confirmation Prompt");
    expect(s.cwd).toBe("/tmp/herdr-config");

    const msgs = await adapter.loadMessages(s);
    expect(msgs).toHaveLength(2);
    expect(msgs[1]?.text).toContain("Cmd+Shift+W");

    const hit = await adapter.searchContent(s, "confirmation modal");
    expect(hit).not.toBeNull();

    const open = adapter.getOpenCommand(s, {
      ...DEFAULT_CONFIG,
      binaries: { "cursor-agent": "/usr/local/bin/cursor-agent" },
    });
    expect(open).toEqual({
      kind: "exec",
      command: ["/usr/local/bin/cursor-agent", "--resume", "ca-sess-001"],
      cwd: "/tmp/herdr-config",
    });
  });

  test("T3CodeAdapter reads statev2 SQLite threads/messages and filters deleted & subagents", async () => {
    const adapter = new T3CodeAdapter(DEFAULT_CONFIG, t3DbPath, "/nonexistent/state.sqlite");
    const sessions = await adapter.listSessions();
    expect(sessions).toHaveLength(1);
    const s = requireValue(sessions[0], "t3-code session");
    expect(s.id).toBe("t3-code:t3-thread-001");
    expect(s.title).toBe("Unified Session Search CLI");
    expect(s.cwd).toBe("/tmp/sesh-repo");
    expect(s.projectName).toBe("sesh");

    const msgs = await adapter.loadMessages(s);
    expect(msgs).toHaveLength(2);
    expect(msgs[0]?.text).toContain("FTS5");

    const hit = await adapter.searchContent(s, "LiveSearchEngine");
    expect(hit).not.toBeNull();
  });

  test("resolveSessionByIdOrPrefix supports exact, unique prefix, and detects ambiguity", () => {
    const sessions: SessionSummary[] = [
      {
        id: "claude:abc12345",
        nativeId: "abc12345",
        harness: "claude",
        title: "First",
        createdAt: 1,
        updatedAt: 1,
        sourcePath: "/tmp/1",
      },
      {
        id: "codex:abc99999",
        nativeId: "abc99999",
        harness: "codex",
        title: "Second",
        createdAt: 1,
        updatedAt: 1,
        sourcePath: "/tmp/2",
      },
    ];

    expect(resolveSessionByIdOrPrefix(sessions, "claude:abc12345").match?.id).toBe(
      "claude:abc12345",
    );
    expect(resolveSessionByIdOrPrefix(sessions, "claude:abc").match?.id).toBe(
      "claude:abc12345",
    );
    expect(resolveSessionByIdOrPrefix(sessions, "abc99").match?.id).toBe(
      "codex:abc99999",
    );
    expect(resolveSessionByIdOrPrefix(sessions, "abc").ambiguous).toHaveLength(2);
    expect(resolveSessionByIdOrPrefix(sessions, "zzz").match).toBeUndefined();
  });
});
