import { getAdapterMap } from "../adapters/index.ts";
import {
  copyToClipboard,
  formatOpenCommand,
  openSession,
} from "../opener/index.ts";
import type {
  HarnessAdapter,
  HarnessId,
  SearchEngine,
  SearchResult,
  SeshConfig,
  SessionMessage,
  SessionSummary,
} from "../types.ts";
import { parseKeyChunk } from "./keybindings.ts";
import { renderFrame, type TuiRenderState } from "./render.ts";

export interface TuiOptions {
  initialQuery?: string;
  initialTool?: HarnessId;
  initialCwdOnly?: boolean;
}

export async function runTui(
  engine: SearchEngine,
  adapters: HarnessAdapter[],
  config: SeshConfig,
  options: TuiOptions = {},
): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error(
      "sesh interactive TUI requires a TTY. Use `sesh list` or `sesh search <query>` for non-interactive output.",
    );
    return 1;
  }

  const adapterMap = getAdapterMap(adapters);
  const harnessCycle: Array<HarnessId | "all"> = [
    "all",
    ...adapters.map((a) => a.id),
  ];

  let allSessions: SessionSummary[] = [];
  const previewCache = new Map<string, SessionMessage[]>();

  const state: TuiRenderState = {
    width: process.stdout.columns || 120,
    height: process.stdout.rows || 36,
    query: options.initialQuery ?? "",
    activeHarness: options.initialTool ?? "all",
    cwdOnly: options.initialCwdOnly ?? false,
    cwdPath: process.cwd(),
    adapters,
    allSessionCount: 0,
    results: [],
    selectedIndex: 0,
    listScrollOffset: 0,
    previewMessages: null,
    previewLoading: false,
    previewScrollOffset: 0,
    scanning: false,
    scanScanned: 0,
    scanTotal: 0,
    loadingInitial: true,
    toast: undefined,
    config,
  };

  let maxPreviewScroll = 0;
  let visibleItems = 10;
  let deepSearchAbort: AbortController | null = null;
  let deepSearchTimer: ReturnType<typeof setTimeout> | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let previewRequestSeq = 0;
  let closed = false;

  const draw = () => {
    if (closed) return;
    const frame = renderFrame(state);
    maxPreviewScroll = frame.maxPreviewScroll;
    visibleItems = frame.visibleItems;
    process.stdout.write(frame.output);
  };

  const showToast = (msg: string, durationMs = 2000) => {
    state.toast = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = undefined;
      draw();
    }, durationMs);
    draw();
  };

  const ensureSelectionInBounds = () => {
    if (state.results.length === 0) {
      state.selectedIndex = 0;
      state.listScrollOffset = 0;
      return;
    }
    if (state.selectedIndex >= state.results.length) {
      state.selectedIndex = state.results.length - 1;
    }
    if (state.selectedIndex < 0) {
      state.selectedIndex = 0;
    }
    if (state.selectedIndex < state.listScrollOffset) {
      state.listScrollOffset = state.selectedIndex;
    } else if (state.selectedIndex >= state.listScrollOffset + visibleItems) {
      state.listScrollOffset = Math.max(
        0,
        state.selectedIndex - visibleItems + 1,
      );
    }
  };

  const loadSelectedPreview = () => {
    const selected = state.results[state.selectedIndex];
    state.previewScrollOffset = 0;
    if (!selected) {
      state.previewMessages = null;
      state.previewLoading = false;
      return;
    }

    const cached = previewCache.get(selected.session.id);
    if (cached) {
      state.previewMessages = cached;
      state.previewLoading = false;
      return;
    }

    const adapter = adapterMap.get(selected.session.harness);
    if (!adapter) {
      state.previewMessages = [];
      state.previewLoading = false;
      return;
    }

    state.previewMessages = null;
    state.previewLoading = true;
    const reqId = ++previewRequestSeq;
    const targetId = selected.session.id;

    void adapter.loadMessages(selected.session).then((msgs) => {
      previewCache.set(targetId, msgs);
      if (closed || reqId !== previewRequestSeq) return;
      state.previewMessages = msgs;
      state.previewLoading = false;
      draw();
    });
  };

  const getCurrentFilter = () => ({
    harness: state.activeHarness === "all" ? undefined : state.activeHarness,
    cwd: state.cwdOnly ? state.cwdPath : undefined,
  });

  const triggerSearch = (preserveSelectionId?: string) => {
    if (deepSearchTimer) {
      clearTimeout(deepSearchTimer);
      deepSearchTimer = null;
    }
    if (deepSearchAbort) {
      deepSearchAbort.abort();
      deepSearchAbort = null;
    }

    const filter = getCurrentFilter();
    const prevSelectedId =
      preserveSelectionId ?? state.results[state.selectedIndex]?.session.id;

    // Tier 1 instant metadata filter & rank
    state.results = engine.searchMetadata(allSessions, state.query, filter);

    if (prevSelectedId) {
      const idx = state.results.findIndex(
        (r) => r.session.id === prevSelectedId,
      );
      state.selectedIndex = Math.max(idx, 0);
    } else {
      state.selectedIndex = 0;
    }

    state.scanning = false;
    state.scanScanned = 0;
    state.scanTotal = 0;
    ensureSelectionInBounds();
    loadSelectedPreview();
    draw();

    // Tier 2 debounced async deep full-text scan
    const q = state.query.trim();
    if (q.length >= 2) {
      deepSearchTimer = setTimeout(() => {
        if (closed) return;
        const controller = new AbortController();
        deepSearchAbort = controller;
        state.scanning = true;
        draw();

        void engine
          .searchDeep(allSessions, q, filter, {
            signal: controller.signal,
            onProgress: (
              results: SearchResult[],
              scanned: number,
              total: number,
            ) => {
              if (closed || controller.signal.aborted) return;
              const currentId = state.results[state.selectedIndex]?.session.id;
              state.results = results;
              state.scanScanned = scanned;
              state.scanTotal = total;
              if (currentId) {
                const idx = results.findIndex(
                  (r) => r.session.id === currentId,
                );
                if (idx >= 0) {
                  state.selectedIndex = idx;
                } else {
                  ensureSelectionInBounds();
                  loadSelectedPreview();
                }
              } else {
                ensureSelectionInBounds();
                loadSelectedPreview();
              }
              draw();
            },
          })
          .then((finalResults) => {
            if (closed || controller.signal.aborted) return;
            const currentId = state.results[state.selectedIndex]?.session.id;
            state.results = finalResults;
            state.scanning = false;
            if (currentId) {
              const idx = finalResults.findIndex(
                (r) => r.session.id === currentId,
              );
              if (idx >= 0) {
                state.selectedIndex = idx;
              } else {
                ensureSelectionInBounds();
                loadSelectedPreview();
              }
            } else {
              ensureSelectionInBounds();
              loadSelectedPreview();
            }
            draw();
          });
      }, 120);
    }
  };

  // Enter alternate screen buffer, hide cursor, enable raw mode
  process.stdout.write("\x1b[?1049h\x1b[?25l");
  process.stdin.setRawMode(true);
  process.stdin.resume();

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (deepSearchTimer) clearTimeout(deepSearchTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (deepSearchAbort) deepSearchAbort.abort();
    process.stdin.off("data", onData);
    process.stdout.off("resize", onResize);
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    process.stdin.pause();
    // Show cursor and exit alternate screen buffer
    process.stdout.write("\x1b[?25h\x1b[?1049l");
  };

  let resolveLoop!: (selected: SessionSummary | null) => void;
  const loopDone = new Promise<SessionSummary | null>((resolve) => {
    resolveLoop = resolve;
  });

  const onResize = () => {
    state.width = process.stdout.columns || 120;
    state.height = process.stdout.rows || 36;
    ensureSelectionInBounds();
    draw();
  };

  const onData = (chunk: Buffer) => {
    const actions = parseKeyChunk(chunk);
    for (const action of actions) {
      switch (action.type) {
        case "quit":
          cleanup();
          resolveLoop(null);
          return;

        case "enter": {
          const picked = state.results[state.selectedIndex]?.session ?? null;
          cleanup();
          resolveLoop(picked);
          return;
        }

        case "up":
          if (state.results.length > 0) {
            state.selectedIndex = Math.max(0, state.selectedIndex - 1);
            ensureSelectionInBounds();
            loadSelectedPreview();
            draw();
          }
          break;

        case "down":
          if (state.results.length > 0) {
            state.selectedIndex = Math.min(
              state.results.length - 1,
              state.selectedIndex + 1,
            );
            ensureSelectionInBounds();
            loadSelectedPreview();
            draw();
          }
          break;

        case "tab": {
          const curIdx = harnessCycle.indexOf(state.activeHarness);
          state.activeHarness =
            harnessCycle[(curIdx + 1) % harnessCycle.length] ?? "all";
          triggerSearch();
          break;
        }

        case "shift-tab": {
          const curIdx = harnessCycle.indexOf(state.activeHarness);
          state.activeHarness =
            harnessCycle[
              (curIdx - 1 + harnessCycle.length) % harnessCycle.length
            ] ?? "all";
          triggerSearch();
          break;
        }

        case "toggle-cwd":
          state.cwdOnly = !state.cwdOnly;
          triggerSearch();
          break;

        case "preview-down":
          state.previewScrollOffset = Math.min(
            maxPreviewScroll,
            state.previewScrollOffset +
              Math.max(3, Math.floor((state.height - 6) / 2)),
          );
          draw();
          break;

        case "preview-up":
          state.previewScrollOffset = Math.max(
            0,
            state.previewScrollOffset -
              Math.max(3, Math.floor((state.height - 6) / 2)),
          );
          draw();
          break;

        case "copy": {
          const picked = state.results[state.selectedIndex]?.session;
          if (picked) {
            const adapter = adapterMap.get(picked.harness);
            if (adapter) {
              const cmd = formatOpenCommand(
                adapter.getOpenCommand(picked, config),
              );
              void copyToClipboard(cmd).then((ok) => {
                showToast(
                  ok ? "Copied resume command!" : "Clipboard unavailable",
                );
              });
            }
          }
          break;
        }

        case "backspace":
          if (state.query.length > 0) {
            state.query = state.query.slice(0, -1);
            triggerSearch();
          }
          break;

        case "delete-word":
          if (state.query.length > 0) {
            state.query = state.query.replace(/\S+\s*$/, "");
            triggerSearch();
          }
          break;

        case "clear-query":
          if (state.query.length > 0) {
            state.query = "";
            triggerSearch();
          }
          break;

        case "char":
          state.query += action.value;
          triggerSearch();
          break;
      }
    }
  };

  process.stdin.on("data", onData);
  process.stdout.on("resize", onResize);

  // Initial draw while Tier 1 loads
  draw();

  // Load Tier 1 sessions across all adapters in parallel
  void engine.loadSessions().then((sessions) => {
    if (closed) return;
    allSessions = sessions;
    state.allSessionCount = sessions.length;
    state.loadingInitial = false;
    triggerSearch();
  });

  const selectedToOpen = await loopDone;

  // Hand off cleanly to native tool after TTY is completely restored
  if (selectedToOpen) {
    const adapter = adapterMap.get(selectedToOpen.harness);
    if (adapter) {
      return openSession(selectedToOpen, adapter, config);
    }
  }

  return 0;
}
