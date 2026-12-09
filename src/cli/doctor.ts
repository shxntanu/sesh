import { detectAllAdapters } from "../adapters/index.ts";
import { DEFAULT_CONFIG_PATH } from "../config.ts";
import { pathExists } from "../adapters/utils.ts";
import type { HarnessAdapter } from "../types.ts";

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GREEN = "\x1b[32m";
const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";

export interface DoctorOptions {
  json?: boolean;
}

export async function runDoctor(
  adapters: HarnessAdapter[],
  options: DoctorOptions = {},
): Promise<void> {
  const start = performance.now();
  const statuses = await detectAllAdapters(adapters, true);
  const elapsedMs = Math.round(performance.now() - start);
  const hasConfig = await pathExists(DEFAULT_CONFIG_PATH);

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          configPath: DEFAULT_CONFIG_PATH,
          configExists: hasConfig,
          elapsedMs,
          totalSessions: statuses.reduce((acc, s) => acc + (s.sessionCount ?? 0), 0),
          harnesses: statuses,
        },
        null,
        2,
      ),
    );
    return;
  }

  const adapterById = new Map(adapters.map((a) => [a.id, a]));
  const totalSessions = statuses.reduce(
    (acc, s) => acc + (s.sessionCount ?? 0),
    0,
  );

  console.log(`\n${BOLD}sesh doctor${RESET} ${DIM}(scanned in ${elapsedMs}ms)${RESET}\n`);

  for (const status of statuses) {
    const adapter = adapterById.get(status.id);
    const color = adapter?.badgeColor ?? "";
    const icon = status.installed ? `${GREEN}●${RESET}` : `${RED}○${RESET}`;
    const countStr =
      status.sessionCount !== undefined
        ? `${BOLD}${String(status.sessionCount).padStart(4)}${RESET} sessions`
        : `${DIM}   -         ${RESET}`;
    const binStr = status.binary
      ? `${GREEN}${status.binary}${RESET}`
      : `${YELLOW}not found${RESET}`;

    console.log(
      `  ${icon} ${color}${status.displayName.padEnd(17)}${RESET} ${DIM}${status.id.padEnd(13)}${RESET} ${countStr}  ${DIM}bin:${RESET} ${binStr}`,
    );
    console.log(`    ${DIM}data: ${status.dataPath}${RESET}`);
    if (status.error) {
      console.log(`    ${RED}error: ${status.error}${RESET}`);
    }
  }

  console.log(
    `\n  ${BOLD}Total:${RESET} ${totalSessions} sessions across ${statuses.filter((s) => s.installed).length}/${statuses.length} harnesses`,
  );
  console.log(
    `  ${DIM}Config: ${DEFAULT_CONFIG_PATH} (${hasConfig ? "loaded" : "default"})${RESET}\n`,
  );
}
