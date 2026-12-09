import type { HarnessId, SeshConfig } from "./types.ts";

export function getHomeDir(): string {
  return Bun.env.HOME ?? Bun.env.USERPROFILE ?? "/";
}

export function joinPath(...parts: string[]): string {
  if (parts.length === 0) return "";
  let out = parts[0] ?? "";
  for (let i = 1; i < parts.length; i++) {
    const seg = parts[i];
    if (!seg) continue;
    if (seg.startsWith("/")) {
      out = seg;
    } else if (out.endsWith("/")) {
      out += seg;
    } else if (out.length === 0) {
      out = seg;
    } else {
      out += `/${seg}`;
    }
  }
  return out;
}

export function basenamePath(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
}

export function dirnamePath(p: string): string {
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

export const DEFAULT_CONFIG_PATH = joinPath(
  getHomeDir(),
  ".config",
  "sesh",
  "config.json",
);

export const DEFAULT_CONFIG: SeshConfig = {
  binaries: {},
  disabled: [],
  extraPaths: {},
};

export async function loadConfig(
  configPath = DEFAULT_CONFIG_PATH,
): Promise<SeshConfig> {
  const file = Bun.file(configPath);
  if (!(await file.exists())) {
    return {
      binaries: {},
      disabled: [],
      extraPaths: {},
    };
  }

  try {
    const parsed = (await file.json()) as Partial<SeshConfig>;
    return {
      binaries:
        parsed.binaries && typeof parsed.binaries === "object"
          ? { ...parsed.binaries }
          : {},
      disabled: Array.isArray(parsed.disabled)
        ? parsed.disabled.filter((x): x is HarnessId => typeof x === "string")
        : [],
      extraPaths:
        parsed.extraPaths && typeof parsed.extraPaths === "object"
          ? { ...parsed.extraPaths }
          : {},
    };
  } catch {
    return {
      binaries: {},
      disabled: [],
      extraPaths: {},
    };
  }
}

/**
 * Resolve a binary name against config override and PATH via Bun.which().
 * Accepts ordered candidate binary names (e.g. ["codex", "lcodex"]).
 */
export function resolveBinary(
  harness: HarnessId,
  candidates: string[],
  config: SeshConfig,
): string | undefined {
  const override = config.binaries[harness];
  if (override) {
    const resolved = Bun.which(override);
    return resolved ?? override;
  }
  for (const name of candidates) {
    const resolved = Bun.which(name);
    if (resolved) return resolved;
  }
  return undefined;
}
