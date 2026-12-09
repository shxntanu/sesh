export type KeyAction =
  | { type: "up" }
  | { type: "down" }
  | { type: "tab" }
  | { type: "shift-tab" }
  | { type: "toggle-cwd" }
  | { type: "preview-down" }
  | { type: "preview-up" }
  | { type: "enter" }
  | { type: "copy" }
  | { type: "backspace" }
  | { type: "delete-word" }
  | { type: "clear-query" }
  | { type: "quit" }
  | { type: "char"; value: string };

/**
 * Decode a raw stdin chunk into one or more KeyActions.
 */
export function parseKeyChunk(buf: Uint8Array): KeyAction[] {
  const str = new TextDecoder().decode(buf);
  const actions: KeyAction[] = [];

  let i = 0;
  while (i < str.length) {
    const ch = str[i];
    if (ch === undefined) break;
    const code = ch.charCodeAt(0);

    // Escape sequences
    if (code === 0x1b) {
      // Bare Escape key
      if (i + 1 >= str.length) {
        actions.push({ type: "quit" });
        i++;
        continue;
      }

      const next = str[i + 1];
      if (next === "[") {
        // CSI sequence
        const rest = str.slice(i + 2);
        if (rest.startsWith("A")) {
          actions.push({ type: "up" });
          i += 3;
          continue;
        }
        if (rest.startsWith("B")) {
          actions.push({ type: "down" });
          i += 3;
          continue;
        }
        if (rest.startsWith("Z")) {
          actions.push({ type: "shift-tab" });
          i += 3;
          continue;
        }
        if (rest.startsWith("5~")) {
          actions.push({ type: "preview-up" });
          i += 4;
          continue;
        }
        if (rest.startsWith("6~")) {
          actions.push({ type: "preview-down" });
          i += 4;
          continue;
        }
        // Skip unknown CSI sequence (ESC [ params final-byte)
        let j = i + 2;
        while (
          j < str.length &&
          !(str.charCodeAt(j) >= 0x40 && str.charCodeAt(j) <= 0x7e)
        ) {
          j++;
        }
        i = Math.min(str.length, j + 1);
        continue;
      }

      if (next === "O") {
        // SS3 sequence (e.g. application mode arrows)
        const third = str[i + 2];
        if (third === "A") {
          actions.push({ type: "up" });
          i += 3;
          continue;
        }
        if (third === "B") {
          actions.push({ type: "down" });
          i += 3;
          continue;
        }
        i += 3;
        continue;
      }

      // Skip unknown ESC+char
      i += 2;
      continue;
    }

    // Control characters
    if (code === 0x03) {
      // Ctrl+C
      actions.push({ type: "quit" });
      i++;
      continue;
    }
    if (code === 0x0d || code === 0x0a) {
      // Enter
      actions.push({ type: "enter" });
      i++;
      continue;
    }
    if (code === 0x09) {
      // Tab
      actions.push({ type: "tab" });
      i++;
      continue;
    }
    if (code === 0x7f || code === 0x08) {
      // Backspace / Ctrl+H
      actions.push({ type: "backspace" });
      i++;
      continue;
    }
    if (code === 0x10) {
      // Ctrl+P
      actions.push({ type: "up" });
      i++;
      continue;
    }
    if (code === 0x0e) {
      // Ctrl+N
      actions.push({ type: "down" });
      i++;
      continue;
    }
    if (code === 0x07) {
      // Ctrl+G
      actions.push({ type: "toggle-cwd" });
      i++;
      continue;
    }
    if (code === 0x04) {
      // Ctrl+D
      actions.push({ type: "preview-down" });
      i++;
      continue;
    }
    if (code === 0x15) {
      // Ctrl+U
      actions.push({ type: "preview-up" });
      i++;
      continue;
    }
    if (code === 0x19) {
      // Ctrl+Y
      actions.push({ type: "copy" });
      i++;
      continue;
    }
    if (code === 0x17) {
      // Ctrl+W
      actions.push({ type: "delete-word" });
      i++;
      continue;
    }
    if (code === 0x0b) {
      // Ctrl+K
      actions.push({ type: "clear-query" });
      i++;
      continue;
    }

    // Printable character (skip other control chars < 0x20)
    if (code >= 0x20) {
      // Handle full Unicode codepoint (surrogate pairs)
      const cp = str.codePointAt(i) ?? code;
      const charLen = cp > 0xffff ? 2 : 1;
      actions.push({ type: "char", value: str.slice(i, i + charLen) });
      i += charLen;
      continue;
    }

    i++;
  }

  return actions;
}
