# deepseek-cli

Minimal CLI to chat with chat.deepseek.com through Microsoft Edge over CDP (port 9222). Uses Node built-ins only.

## Prereqs
- Node.js
- Microsoft Edge at `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`

## Usage
1. Launch Edge with remote debugging (the CLI reuses it if already on 9222):
   ```
   msedge.exe --remote-debugging-port=9222 --user-data-dir="<path>\edge-profile"
   ```
2. Run:
   ```
   node cli.js
   ```
3. Pick `0` for a new chat or a number for an existing conversation.
4. Type a prompt and hit Enter. Commands: `back` (conversation picker), `exit` (quit).

The first time, log in manually in the Edge window; the CLI waits until you're logged in.

## Auto-exec
After printing a response, the CLI scans it for fenced code blocks whose language is executable
(`sh, bash, zsh, fish, shell, powershell, pwsh, ps1, cmd, bat, batch`). It runs the **first** such
block through the detected shell (pwsh/powershell on Windows, bash/zsh/sh elsewhere) with a 60s
timeout, then automatically sends stdout/stderr/exit-status/timed-out info back as the next prompt.
This repeats up to 15 times until a response contains no executable block.
