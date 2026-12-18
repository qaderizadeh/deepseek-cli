# deepseek-cli

Minimal CLI to chat with chat.deepseek.com through a Chromium-based browser
(Microsoft Edge / Chromium / Google Chrome) over CDP on port 9222.
Uses Node built-ins only.

## Prereqs
- Node.js 22+ (global `fetch` and `WebSocket` are used by `cdp.js`)
- One of: Microsoft Edge, Chromium, Google Chrome

## Usage
1. Run:
   ```
   node cli.js
   ```
   The CLI first checks whether a browser is already listening on CDP port 9222.
   If not, it launches the first one it finds, in this order:
   Edge -> Chromium -> Chrome, with:
   ```
   --remote-debugging-port=9222 --user-data-dir=<project>/edge-profile
   ```
   and then waits (up to 30s) for the port to come up.
2. Pick `0` for a new chat or a number for an existing conversation.
3. Type a prompt and hit Enter. Commands: `back` (conversation picker), `exit` (quit).

The first time, log in manually in the browser window; the CLI waits until you are logged in.

## Environment variables
- `DEEPSEEK_BROWSER` - explicit path to the browser executable (skips auto-detection).
- `DEEPSEEK_PROFILE_DIR` - override the browser profile directory (default: `./edge-profile` next to `cli.js`).

## Clipboard
The CLI reads/writes the system clipboard to fetch the last answer:
- Windows: `powershell` (`Get-Clipboard` / `Set-Clipboard`)
- macOS: `pbpaste` / `pbcopy`
- Linux: `wl-paste` / `wl-copy` (Wayland), otherwise `xclip`, otherwise `xsel`

Install one of those on Linux (`wl-clipboard`, `xclip`, or `xsel`); otherwise the answer copy step will fail.

## Auto-exec
After printing a response, the CLI scans it for fenced code blocks whose language is executable
(`sh, bash, zsh, fish, shell, powershell, pwsh, ps1, cmd, bat, batch`). It runs the **first** such
block and sends stdout/stderr/exit-status/timed-out info back as the next prompt. This repeats up to
15 times until a response contains no executable block.

The interpreter is chosen by the block's language, not by the OS alone:
- `powershell` / `pwsh` / `ps1` -> `pwsh` if installed, else `powershell.exe` on Windows
- `cmd` / `bat` / `batch` -> `cmd.exe` on Windows (skipped elsewhere)
- `sh` / `bash` / `zsh` / `shell` / (no lang) -> `bash`/`zsh`/`sh` on POSIX, `bash.exe` (Git Bash / WSL) on Windows
- `fish` -> `fish` if installed

If no suitable interpreter is available on the current machine, the block is skipped and the skip
reason is sent back to the model as part of the next prompt, so it can pick a portable alternative.