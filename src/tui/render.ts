import { displayWidth, formatRelativeTime, tokenizeQuery } from "../adapters/utils.ts";
import { formatOpenCommand } from "../opener/index.ts";
import type {
  HarnessAdapter,
  HarnessId,
  SearchResult,
  SeshConfig,
  SessionMessage,
} from "../types.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const INVERSE = "\x1b[7m";
const CYAN = "\x1b[36m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const BG_SELECTED = "\x1b[48;5;237m";
const BG_HEADER = "\x1b[48;5;235m";
const HIGHLIGHT = "\x1b[1;30;43m";

export interface TuiRenderState {
  width: number;
  height: number;
  query: string;
  activeHarness: HarnessId | "all";
  cwdOnly: boolean;
  cwdPath: string;
  adapters: HarnessAdapter[];
  allSessionCount: number;
  results: SearchResult[];
  selectedIndex: number;
  listScrollOffset: number;
  previewMessages: SessionMessage[] | null;
  previewLoading: boolean;
  previewScrollOffset: number;
  scanning: boolean;
  scanScanned: number;
  scanTotal: number;
  loadingInitial: boolean;
  toast?: string;
  config: SeshConfig;
}

/**
 * ANSI-aware string truncation to exact terminal display columns using Bun.stringWidth.
 */
export function truncateAnsi(str: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (displayWidth(str) <= maxCols) return str;

  let out = "";
  let cols = 0;
  let i = 0;
  let hasAnsi = false;
  const target = Math.max(0, maxCols - 1);

  while (i < str.length) {
    if (str.charCodeAt(i) === 0x1b && str[i + 1] === "[") {
      // Copy full ANSI SGR escape sequence without counting width
      let j = i + 2;
      while (j < str.length && !(str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e)) {
        j++;
      }
      const seq = str.slice(i, Math.min(str.length, j + 1));
      out += seq;
      hasAnsi = true;
      i = j + 1;
      continue;
    }

    const cp = str.codePointAt(i) ?? 0;
    const len = cp > 0xffff ? 2 : 1;
    const ch = str.slice(i, i + len);
    const w = displayWidth(ch);
    if (cols + w > target) break;
    out += ch;
    cols += w;
    i += len;
  }

  return out + (hasAnsi ? RESET : "") + (maxCols >= 1 ? "…" : "");
}

/**
 * Pad or truncate an ANSI string to exact `cols` display width.
 */
export function fitCols(str: string, cols: number): string {
  if (cols <= 0) return "";
  const clipped = truncateAnsi(str, cols);
  const w = displayWidth(clipped);
  if (w >= cols) return clipped;
  return clipped + " ".repeat(cols - w);
}

/**
 * Highlight query tokens in plain text (preserving optional base ANSI style after reset).
 */
export function highlightInline(
  text: string,
  query: string,
  afterReset = "",
): string {
  const tokens = tokenizeQuery(query);
  if (tokens.length === 0) return text;
  const escaped = tokens
    .sort((a, b) => b.length - a.length)
    .map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const regex = new RegExp(`(${escaped.join("|")})`, "gi");
  return text.replace(regex, `${HIGHLIGHT}$1${RESET}${afterReset}`);
}

/**
 * Wrap plain text into lines of at most `width` display columns.
 */
function wrapText(text: string, width: number): string[] {
  if (width <= 4) return [text.slice(0, Math.max(1, width))];
  const out: string[] = [];
  const paragraphs = text.replace(/\r\n/g, "\n").split("\n");

  for (const para of paragraphs) {
    if (!para) {
      out.push("");
      continue;
    }
    const words = para.split(/(\s+)/);
    let current = "";
    let currentWidth = 0;

    for (const token of words) {
      if (!token) continue;
      const w = displayWidth(token);
      if (currentWidth + w <= width) {
        current += token;
        currentWidth += w;
      } else {
        if (current.trimEnd()) {
          out.push(current.trimEnd());
        }
        const trimmed = token.trimStart();
        if (displayWidth(trimmed) > width) {
          // Hard-break long unbroken token (URLs, paths, hashes)
          let rem = trimmed;
          while (displayWidth(rem) > width) {
            let chunk = "";
            let cw = 0;
            let idx = 0;
            while (idx < rem.length) {
              const cp = rem.codePointAt(idx) ?? 0;
              const cl = cp > 0xffff ? 2 : 1;
              const ch = rem.slice(idx, idx + cl);
              const chW = displayWidth(ch);
              if (cw + chW > width) break;
              chunk += ch;
              cw += chW;
              idx += cl;
            }
            out.push(chunk);
            rem = rem.slice(idx);
          }
          current = rem;
          currentWidth = displayWidth(rem);
        } else {
          current = trimmed;
          currentWidth = displayWidth(trimmed);
        }
      }
    }

    if (current.length > 0) {
      out.push(current.trimEnd());
    }
  }

  return out.length > 0 ? out : [""];
}

export function buildPreviewLines(
  state: TuiRenderState,
  paneWidth: number,
  adapterMap: Map<HarnessId, HarnessAdapter>,
): string[] {
  const selected = state.results[state.selectedIndex];
  if (!selected) {
    if (state.loadingInitial) {
      return ["", `  ${DIM}Scanning sessions across harnesses…${RESET}`];
    }
    return ["", `  ${DIM}No session selected.${RESET}`];
  }

  const { session } = selected;
  const adapter = adapterMap.get(session.harness);
  const color = adapter?.badgeColor ?? CYAN;
  const innerWidth = Math.max(10, paneWidth - 2);
  const lines: string[] = [];

  // Session header metadata
  lines.push(
    ` ${color}${BOLD}${adapter?.displayName ?? session.harness}${RESET} ${DIM}· ${session.nativeId}${RESET}`,
  );
  for (const titleLine of wrapText(session.title, innerWidth)) {
    lines.push(
      ` ${BOLD}${highlightInline(titleLine, state.query, BOLD)}${RESET}`,
    );
  }
  if (session.cwd) {
    lines.push(` ${DIM}cwd:${RESET} ${truncateAnsi(session.cwd, Math.max(8, innerWidth - 5))}`);
  }
  const updatedStr = session.updatedAt
    ? `${formatRelativeTime(session.updatedAt)} (${new Date(session.updatedAt).toLocaleString()})`
    : "unknown";
  lines.push(` ${DIM}updated:${RESET} ${DIM}${updatedStr}${RESET}`);

  if (adapter) {
    const cmd = formatOpenCommand(adapter.getOpenCommand(session, state.config));
    lines.push(` ${DIM}open:${RESET} ${DIM}${truncateAnsi(cmd, Math.max(8, innerWidth - 6))}${RESET}`);
  }

  lines.push(` ${DIM}${"─".repeat(Math.max(1, innerWidth))}${RESET}`);

  if (state.previewLoading) {
    lines.push(` ${DIM}Loading conversation…${RESET}`);
    return lines;
  }

  const messages = state.previewMessages;
  if (!messages || messages.length === 0) {
    if (selected.snippet) {
      lines.push(` ${DIM}Matched snippet:${RESET}`);
      for (const l of wrapText(selected.snippet, innerWidth)) {
        lines.push(` ${highlightInline(l, state.query)}`);
      }
    } else if (session.preview) {
      for (const l of wrapText(session.preview, innerWidth)) {
        lines.push(` ${highlightInline(l, state.query)}`);
      }
    } else {
      lines.push(` ${DIM}(No readable messages in this session)${RESET}`);
    }
    return lines;
  }

  // Cap very long conversations so rendering stays sub-millisecond
  const MAX_MESSAGES = 80;
  const displayed = messages.slice(0, MAX_MESSAGES);
  for (const msg of displayed) {
    const roleLabel =
      msg.role === "user"
        ? `${CYAN}${BOLD}USER${RESET}`
        : msg.role === "assistant"
          ? `${GREEN}${BOLD}ASSISTANT${RESET}`
          : `${YELLOW}${BOLD}SYSTEM${RESET}`;
    lines.push(` ${roleLabel}`);

    // Cap per-message text length to avoid 100KB tool dumps freezing preview
    const clippedText =
      msg.text.length > 4000
        ? `${msg.text.slice(0, 4000)}\n… (truncated)`
        : msg.text;

    for (const wrapped of wrapText(clippedText, innerWidth)) {
      lines.push(` ${highlightInline(wrapped, state.query)}`);
    }
    lines.push("");
  }

  if (messages.length > MAX_MESSAGES) {
    lines.push(
      ` ${DIM}… ${messages.length - MAX_MESSAGES} more messages not shown${RESET}`,
    );
  }

  return lines;
}

export function renderFrame(state: TuiRenderState): {
  output: string;
  maxPreviewScroll: number;
  visibleItems: number;
} {
  const width = Math.max(40, state.width);
  const height = Math.max(10, state.height);
  const adapterMap = new Map(state.adapters.map((a) => [a.id, a]));
  const rows: string[] = [];

  // ── Top Bar Line 1: Title + Search Input + Status Badges ──
  const cwdBadge = state.cwdOnly
    ? ` ${BG_SELECTED}${GREEN}${BOLD} [cwd] ${RESET}`
    : ` ${DIM}[cwd:off]${RESET}`;
  const scanBadge = state.scanning
    ? ` ${YELLOW}⟳ ${state.scanScanned}/${state.scanTotal}${RESET}`
    : state.loadingInitial
      ? ` ${YELLOW}⟳ loading…${RESET}`
      : "";
  const rightMeta = `${scanBadge}${cwdBadge} `;
  const rightMetaW = displayWidth(rightMeta);
  const leftBudget = Math.max(10, width - rightMetaW);
  const searchPrompt = ` ${BG_HEADER}${BOLD}${CYAN} sesh ${RESET} ${BOLD}>${RESET} ${state.query}${INVERSE} ${RESET}`;
  rows.push(`${fitCols(searchPrompt, leftBudget)}${rightMeta}`);

  // ── Top Bar Line 2: Harness Filter Pills ──
  const pills: string[] = [];
  const allActive = state.activeHarness === "all";
  pills.push(allActive ? `${INVERSE}${BOLD} All ${RESET}` : `${DIM} All ${RESET}`);
  for (const adapter of state.adapters) {
    const active = state.activeHarness === adapter.id;
    if (active) {
      pills.push(`${INVERSE}${adapter.badgeColor}${BOLD} ${adapter.shortName} ${RESET}`);
    } else {
      pills.push(`${adapter.badgeColor} ${adapter.shortName} ${RESET}`);
    }
  }
  rows.push(fitCols(` ${pills.join(" ")}`, width));

  // ── Horizontal Divider ──
  rows.push(`${DIM}${"─".repeat(width)}${RESET}`);

  // ── Middle Split Pane ──
  const bodyHeight = Math.max(3, height - 4); // 3 top rows + 1 bottom bar
  const leftWidth = Math.max(24, Math.floor(width * 0.45));
  const rightWidth = Math.max(15, width - leftWidth - 1);

  // Left pane: 2 lines per session (or 1 if bodyHeight < 8)
  const itemHeight = bodyHeight >= 8 ? 2 : 1;
  const visibleItems = Math.max(1, Math.floor(bodyHeight / itemHeight));
  const now = Date.now();
  const leftLines: string[] = [];

  if (state.results.length === 0) {
    leftLines.push(
      fitCols(
        state.loadingInitial
          ? `  ${DIM}Discovering sessions…${RESET}`
          : `  ${DIM}No matching sessions${RESET}`,
        leftWidth,
      ),
    );
  } else {
    const startIdx = Math.max(
      0,
      Math.min(state.listScrollOffset, Math.max(0, state.results.length - visibleItems)),
    );
    const endIdx = Math.min(state.results.length, startIdx + visibleItems);

    for (let idx = startIdx; idx < endIdx; idx++) {
      const res = state.results[idx];
      if (!res) continue;
      const { session } = res;
      const isSelected = idx === state.selectedIndex;
      const adapter = adapterMap.get(session.harness);
      const badgeColor = adapter?.badgeColor ?? "";
      const shortName = (adapter?.shortName ?? session.harness).slice(0, 6);
      const timeStr = formatRelativeTime(session.updatedAt, now);

      const bg = isSelected ? BG_SELECTED : "";
      const pointer = isSelected ? `${CYAN}${BOLD}▸${RESET}${bg}` : " ";
      const badge = `${badgeColor}[${shortName}]${RESET}${bg}`;
      const timePart = `${DIM}${timeStr}${RESET}${bg}`;

      const fixedW =
        1 + // pointer
        1 + // space
        shortName.length +
        2 + // [badge]
        1 + // space
        1 + // space before time
        timeStr.length +
        1; // trailing pad
      const titleBudget = Math.max(6, leftWidth - fixedW);
      const rawTitle = truncateAnsi(session.title, titleBudget);
      const styledTitle = isSelected
        ? `${BOLD}${highlightInline(rawTitle, state.query, `${bg}${BOLD}`)}${RESET}${bg}`
        : highlightInline(rawTitle, state.query, bg);
      const titlePad = Math.max(0, titleBudget - displayWidth(rawTitle));

      const line1 = `${bg}${pointer} ${badge} ${styledTitle}${" ".repeat(titlePad)} ${timePart} ${RESET}`;
      leftLines.push(fitCols(line1, leftWidth));

      if (itemHeight === 2) {
        const proj = session.projectName ? `${session.projectName}` : "";
        const subText =
          res.snippet && res.snippet !== session.title
            ? res.snippet
            : session.preview && session.preview !== session.title
              ? session.preview
              : session.cwd ?? "";
        const metaPrefix = proj ? `${CYAN}${proj}${RESET}${bg}${DIM} · ` : `${DIM}`;
        const prefixW = 4 + (proj ? displayWidth(proj) + 3 : 0);
        const subBudget = Math.max(4, leftWidth - prefixW - 1);
        const clippedSub = truncateAnsi(subText, subBudget);
        const styledSub = highlightInline(clippedSub, state.query, `${bg}${DIM}`);
        const line2 = `${bg}    ${metaPrefix}${styledSub}${RESET}`;
        leftLines.push(fitCols(line2, leftWidth));
      }
    }
  }

  // Right pane: preview
  const previewAllLines = buildPreviewLines(state, rightWidth, adapterMap);
  const maxPreviewScroll = Math.max(0, previewAllLines.length - bodyHeight);
  const clampedScroll = Math.max(
    0,
    Math.min(state.previewScrollOffset, maxPreviewScroll),
  );
  const rightSlice = previewAllLines.slice(
    clampedScroll,
    clampedScroll + bodyHeight,
  );

  for (let r = 0; r < bodyHeight; r++) {
    const leftRow = leftLines[r] ?? " ".repeat(leftWidth);
    const rightRow = fitCols(rightSlice[r] ?? "", rightWidth);
    rows.push(`${leftRow}${DIM}│${RESET}${rightRow}`);
  }

  // ── Bottom Status / Keybindings Bar ──
  const scrollInfo =
    maxPreviewScroll > 0
      ? ` ${DIM}[${clampedScroll + 1}/${previewAllLines.length}]${RESET}`
      : "";
  const statusRight = state.toast
    ? ` ${GREEN}${BOLD}${state.toast}${RESET} `
    : ` ${BOLD}${state.results.length}${RESET}${DIM} / ${state.allSessionCount} sessions${RESET}${scrollInfo} `;
  const statusRightW = displayWidth(statusRight);
  const legend =
    ` ${BOLD}↑↓${RESET}${DIM} nav  ${RESET}${BOLD}Tab${RESET}${DIM} tool  ${RESET}${BOLD}^G${RESET}${DIM} cwd  ${RESET}${BOLD}^D/^U${RESET}${DIM} preview  ${RESET}${BOLD}Enter${RESET}${DIM} open  ${RESET}${BOLD}^Y${RESET}${DIM} copy  ${RESET}${BOLD}Esc${RESET}${DIM} quit${RESET}`;
  rows.push(
    `${BG_HEADER}${fitCols(legend, Math.max(10, width - statusRightW))}${statusRight}${RESET}`,
  );

  // Move cursor home, write lines separated by \r\n (raw mode!), clear to end
  const output = `\x1b[H${rows.slice(0, height).join("\r\n")}\x1b[J`;
  return { output, maxPreviewScroll, visibleItems };
}
