import { dirExists } from "../adapters/utils.ts";
import type { HarnessAdapter, OpenAction, SeshConfig, SessionSummary } from "../types.ts";

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=,@+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

export function formatOpenCommand(action: OpenAction): string {
  const cmdStr = action.command.map(shellQuote).join(" ");
  if (action.kind === "exec" && action.cwd) {
    return `cd ${shellQuote(action.cwd)} && ${cmdStr}`;
  }
  return cmdStr;
}

export async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: string[][] = [
    ["pbcopy"],
    ["wl-copy"],
    ["xclip", "-selection", "clipboard"],
    ["xsel", "--clipboard", "--input"],
  ];

  for (const cmd of candidates) {
    const exe = cmd[0];
    if (!exe) continue;
    const bin = Bun.which(exe);
    if (!bin) continue;
    try {
      const proc = Bun.spawn([bin, ...cmd.slice(1)], {
        stdin: "pipe",
        stdout: "ignore",
        stderr: "ignore",
      });
      proc.stdin.write(text);
      proc.stdin.end();
      const code = await proc.exited;
      return code === 0;
    } catch {
      return false;
    }
  }

  return false;
}

export async function openSession(
  session: SessionSummary,
  adapter: HarnessAdapter,
  config: SeshConfig,
): Promise<number> {
  const action = adapter.getOpenCommand(session, config);

  if (action.kind === "exec") {
    let targetCwd = process.cwd();
    if (action.cwd) {
      if (await dirExists(action.cwd)) {
        targetCwd = action.cwd;
      } else {
        console.error(
          `\x1b[33mWarning:\x1b[0m original directory does not exist (${action.cwd}); using ${targetCwd}`,
        );
      }
    }

    console.error(
      `\x1b[2mOpening ${adapter.displayName} session ${session.nativeId} in ${targetCwd}...\x1b[0m`,
    );

    const result = Bun.spawnSync(action.command, {
      cwd: targetCwd,
      stdio: ["inherit", "inherit", "inherit"],
    });

    return result.exitCode ?? 0;
  }

  // kind === "spawn-detached"
  console.error(
    `\x1b[2mLaunching ${adapter.displayName}: ${action.command.join(" ")}\x1b[0m`,
  );
  if (action.note) {
    console.error(`\x1b[36m${action.note}\x1b[0m`);
  }

  try {
    const proc = Bun.spawn(action.command, {
      stdio: ["ignore", "ignore", "ignore"],
    });
    proc.unref();
    return 0;
  } catch (err) {
    console.error(
      `\x1b[31mFailed to launch ${adapter.displayName}:\x1b[0m ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
}
