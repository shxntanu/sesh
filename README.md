<h1 align="center">sesh</h1>

<p align="center">
	<a href="https://github.com/shxntanu/sesh/stargazers"><img src="https://img.shields.io/github/stars/shxntanu/sesh" alt="GitHub stars"></a>
	<a href="https://github.com/shxntanu/sesh/releases"><img src="https://img.shields.io/github/v/release/shxntanu/sesh" alt="Latest release"></a>
	<a href="https://bun.sh"><img src="https://img.shields.io/badge/Bun-TypeScript-14151A?logo=bun&logoColor=white" alt="Built with Bun and TypeScript"></a>
</p>

Search your coding agent sessions and resume them from one terminal.

sesh searches titles, project paths, and conversation text across your local
agent history. Preview a conversation in the terminal, then press **Enter** to
open it in the original tool.

![sesh with session search results and a conversation preview](assets/sesh.png)

```sh
sesh
```

sesh reads the session files and databases already on your machine. Search stays
local and requires no account, index setup, or background service.

## Install

On Linux or macOS, install the latest release for x64 or ARM64:

```sh
curl -fsSL https://github.com/shxntanu/sesh/releases/latest/download/install.sh | sh
```

The installer checks the download's SHA-256 checksum and installs `sesh` into
`~/.local/bin`. It requires `curl`, `tar`, `mktemp`, `grep`, `awk`, and either
`sha256sum` or `shasum`. The release binary includes Bun, so you do not need to
install Bun separately.

If `~/.local/bin` is absent from your `PATH`, add this line to your shell's
startup file:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Run the installer again to upgrade. To choose an install directory and pin a
version, use:

```sh
curl -fsSL https://github.com/shxntanu/sesh/releases/latest/download/install.sh \
	| SESH_INSTALL_DIR="$HOME/bin" sh -s -- v0.1.0
```

You can also download a binary archive from
[GitHub Releases](https://github.com/shxntanu/sesh/releases).
The install command becomes available after the first release is published.

## Find and resume a session

Run `sesh` to browse recent sessions, or start with a search:

```sh
sesh "database migration"
```

Type to search titles and conversation text. Use **Tab** to filter by tool and
**Ctrl+G** to restrict results to the current directory and its subdirectories.
Press **Enter** to open the selected session.

Use these keys in the session picker:

| Key | Action |
| --- | --- |
| **Up**, **Down**, **Ctrl+P**, **Ctrl+N** | Select a session. |
| **Tab**, **Shift+Tab** | Cycle through tools. |
| **Ctrl+G** | Toggle the current directory filter. |
| **Ctrl+D**, **Page Down** | Scroll the preview down. |
| **Ctrl+U**, **Page Up** | Scroll the preview up. |
| **Ctrl+W** | Delete the last search word. |
| **Ctrl+K** | Clear the search. |
| **Ctrl+Y** | Copy the command that opens the selected session. |
| **Enter** | Open the selected session. |
| **Esc**, **Ctrl+C** | Quit. |

Clipboard support uses `pbcopy` on macOS or `wl-copy`, `xclip`, or `xsel` on Linux.

### Search from the command line

Search without the interactive picker:

```sh
sesh search "database migration"
```

Limit the search to one tool and the current directory:

```sh
sesh search "database migration" --tool codex --cwd --limit 10
```

List recent sessions or export search results as JSON:

```sh
sesh list --limit 10
sesh search "database migration" --json
```

Open a session with an ID from the results. A unique ID prefix also works:

```sh
sesh open codex:01a23fcc
```

Run `sesh --help` for all options.

## Choose a tool

Use the tool ID with `--tool` or in your configuration:

| Tool | ID | Open action |
| --- | --- | --- |
| Claude Code | `claude` | Resume the session with `claude --resume`. |
| Codex | `codex` | Resume the session with `codex resume`. |
| Cursor App | `cursor-app` | Open the session's workspace in Cursor. |
| Cursor Agent CLI | `cursor-agent` | Resume the session with `cursor-agent --resume`. |
| Grok Build | `grok` | Resume with `grok --resume`, or open the workspace in Cursor. |
| pi | `pi` | Resume the session with `pi --session`. |
| oh-my-pi | `omp` | Resume the session with `omp --session`. |
| T3 Code | `t3-code` | Launch T3 Code and print the thread's title and ID. |

Cursor App and T3 Code do not navigate to the selected conversation. Their
default database paths and app launch commands target macOS.

For CLI tools, sesh resumes in the session's original directory. If that
directory no longer exists, sesh uses your current directory.

## Configure sesh

Create `~/.config/sesh/config.json` to override executable names or disable tools:

```json
{
	"binaries": {
		"codex": "lcodex"
	},
	"disabled": ["cursor-app"],
	"extraPaths": {}
}
```

Use a tool ID as the key in `binaries`. Set the value to an executable name or an
absolute path. The executable must accept the tool's normal resume arguments.

Use `extraPaths` to override a tool's session directory. For `cursor-app`, set
the path to `state.vscdb`. For `t3-code`, set the path to the primary SQLite
database. Use absolute paths. sesh does not expand `~` in configuration values.

To inspect detected tools, session counts, data paths, and executables, run:

```sh
sesh doctor
```

## Run from source

Install [Bun](https://bun.sh), then clone the repository:

```sh
git clone https://github.com/shxntanu/sesh.git
cd sesh
bun install --frozen-lockfile
bun run start
```

Run `bun link` to add the source checkout's `sesh` command to your `PATH`.
This command requires Bun at runtime.

For development, use `bun run typecheck` to check types and `bun test` to run the
test suite.

## Publish a release

Open **Actions**, select **CI and releases**, and choose **Run workflow**.
Select `main` and enter a new version such as `v0.1.0`.

The workflow checks the selected commit, builds binaries for Linux and macOS,
creates the version tag, and publishes a GitHub Release. Release assets include
the binary archive, `checksums.txt`, and `install.sh`.
