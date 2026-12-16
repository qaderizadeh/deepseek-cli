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
