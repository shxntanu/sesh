import type {
  AdapterStatus,
  HarnessAdapter,
  HarnessId,
  SeshConfig,
  SessionSummary,
} from "../types.ts";
import { ClaudeCodeAdapter } from "./claude-code.ts";
import { CodexAdapter } from "./codex.ts";
import { CursorAgentAdapter } from "./cursor-agent.ts";
import { CursorAppAdapter } from "./cursor-app.ts";
import { GrokAdapter } from "./grok.ts";
import { OmpAdapter } from "./omp.ts";
import { PiAdapter } from "./pi.ts";
import { T3CodeAdapter } from "./t3-code.ts";

export function createAdapters(config: SeshConfig): HarnessAdapter[] {
  const all: HarnessAdapter[] = [
    new ClaudeCodeAdapter(config),
    new CodexAdapter(config),
    new CursorAppAdapter(config),
    new CursorAgentAdapter(config),
    new GrokAdapter(config),
    new PiAdapter(config),
    new OmpAdapter(config),
    new T3CodeAdapter(config),
  ];

  const disabled = new Set<HarnessId>(config.disabled);
  return all.filter((a) => !disabled.has(a.id));
}

export function getAdapterMap(
  adapters: HarnessAdapter[],
): Map<HarnessId, HarnessAdapter> {
  return new Map(adapters.map((a) => [a.id, a]));
}

export async function detectAllAdapters(
  adapters: HarnessAdapter[],
  includeSessionCounts = true,
): Promise<AdapterStatus[]> {
  return Promise.all(
    adapters.map(async (adapter) => {
      try {
        const status = await adapter.detect();
        if (includeSessionCounts && status.installed) {
          const sessions = await adapter.listSessions();
          return { ...status, sessionCount: sessions.length };
        }
        return status;
      } catch (err) {
        return {
          id: adapter.id,
          displayName: adapter.displayName,
          installed: false,
          dataPath: "",
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }),
  );
}

export async function discoverAllSessions(
  adapters: HarnessAdapter[],
): Promise<SessionSummary[]> {
  const perAdapter = await Promise.all(
    adapters.map(async (adapter) => {
      try {
        return await adapter.listSessions();
      } catch {
        return [] as SessionSummary[];
      }
    }),
  );

  const all = perAdapter.flat();
  all.sort((a, b) => b.updatedAt - a.updatedAt);
  return all;
}
