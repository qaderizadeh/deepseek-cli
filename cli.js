const { listTargets, newTab, activateTarget, CDP } = require("./cdp.js");
const { execSync, spawnSync } = require("child_process");
const readline = require("readline");
const os = require("os");
const fs = require("fs");
const path = require("path");

const URL_ = "https://chat.deepseek.com";
const AUTO_EXEC_CAP = 15;
const EXEC_TIMEOUT_MS = 60000;
const EXEC_LANGS = new Set(["sh","bash","zsh","fish","shell","powershell","pwsh","ps1","cmd","bat","batch"]);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function readClipboard() {
  try { return execSync('powershell -NoProfile -Command "Get-Clipboard -Raw"', { encoding: "utf8" }); }
  catch { return ""; }
}
function setClipboard(v) {
  const b64 = Buffer.from(v, "utf8").toString("base64");
  execSync(`powershell -NoProfile -Command "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | Set-Clipboard"`);
}
function ask(rl, q) { return new Promise(res => rl.question(q, a => res(a))); }

// Extract fenced code blocks, handling nested backticks correctly.
function extractCodeBlocks(md) {
  const lines = md.split(/\r?\n/);
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(/^\s*(`{3,}|~{3,})\s*([^\s`~]*)/);
    if (!open) { i++; continue; }
    const fenceChar = open[1][0];
    const fenceLen = open[1].length;
    const lang = (open[2] || "").toLowerCase();
    const start = i + 1;
    let j = start;
    let closed = false;
    while (j < lines.length) {
      const m = lines[j].match(/^\s*(`{3,}|~{3,})\s*$/);
      if (m && m[1][0] === fenceChar && m[1].length >= fenceLen) { closed = true; break; }
      j++;
    }
    const content = lines.slice(start, j).join("\n");
    blocks.push({ lang, content, closed });
    i = closed ? j + 1 : j;
  }
  return blocks;
}

function detectShell() {
  const platform = os.platform();
  const candidates = platform === "win32"
    ? ["pwsh.exe", "powershell.exe"]
    : ["/bin/bash", "/bin/zsh", "/bin/sh"];
  for (const shell of candidates) {
    const r = spawnSync(shell, platform === "win32" ? ["-NoProfile", "-Command", ""] : ["-c", "true"], { encoding: "utf8" });
    if (!r.error && r.status === 0) return shell;
  }
  return null;
}

function runExecutableBlock(content, lang = "") {
  const shell = detectShell();
  if (!shell) return { ran: false, reason: "no compatible shell found", stdout: "", stderr: "", exitCode: null, timedOut: false };

  const isWin = os.platform() === "win32";
  const l = (lang || "").toLowerCase();
  const isPowerShell = isWin && (l === "powershell" || l === "pwsh" || l === "ps1" || l === "" || l === "shell");
  const isBat = isWin && (l === "cmd" || l === "bat" || l === "batch");

  const dir = path.join(os.tmpdir(), "deepseek-cli-exec");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const ext = isBat ? ".bat" : isPowerShell ? ".ps1" : ".sh";
  const tmpFile = path.join(dir, `exec-${stamp}${ext}`);
  const lastFile = path.join(dir, `last-exec${ext}`);

  // Node-native UTF-8 write: bypasses the terminal entirely, Persian-safe.
  fs.writeFileSync(tmpFile, content, "utf8");
  fs.writeFileSync(lastFile, content, "utf8");

  let args;
  if (isBat) args = ["/c", tmpFile];
  else if (isPowerShell) args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmpFile];
  else args = [tmpFile];

  let finalShell = shell;
  let finalArgs = args;
  if (!isWin && shell !== "/bin/bash" && shell !== "/bin/zsh" && shell !== "/bin/sh") {
    finalArgs = ["-c", content];
  } else if (isWin && !isPowerShell && !isBat) {
    // non-powershell lang on Windows (e.g. bash) -> fall back to running through detected shell with -c
    finalArgs = ["-NoProfile", "-NonInteractive", "-Command", content];
  }

  const r = spawnSync(finalShell, finalArgs, { encoding: "utf8", maxBuffer: 50 * 1024 * 1024, timeout: EXEC_TIMEOUT_MS, env: process.env });
  const timedOut = !!(r.error && r.error.code === "ETIMEDOUT");
  return {
    ran: true,
    shell: finalShell,
    file: tmpFile,
    lastFile,
    stdout: r.stdout || "",
    stderr: r.stderr || "",
    exitCode: r.status,
    timedOut,
    error: r.error ? (r.error.message || String(r.error)) : null,
  };
}
function buildExecFeedback(block, res) {
  const parts = [];
  parts.push("I ran the first executable code block from your previous response. Here is the result:");
  parts.push("");
  parts.push("Command:");
  parts.push("```" + (block.lang || "") + "\n" + block.content + "\n```");
  parts.push("");
  if (!res.ran) {
    parts.push("Execution skipped: " + res.reason);
    return parts.join("\n");
  }
  parts.push("Shell: " + res.shell); if (res.file) parts.push("Script file: " + res.file);
  parts.push("Exit code: " + (res.exitCode === null ? "null" : res.exitCode));
  if (res.timedOut) parts.push("TIMED OUT after " + (EXEC_TIMEOUT_MS / 1000) + "s (killed).");
  if (res.error) parts.push("Error: " + res.error);
  parts.push("");
  parts.push("STDOUT:\n" + (res.stdout || "(empty)"));
  parts.push("");
  parts.push("STDERR:\n" + (res.stderr || "(empty)"));
  parts.push("");
  parts.push("Continue based on this output. If another command is needed, include it in an executable code block.");
  return parts.join("\n");
}

async function connectTab() {
  let targets = await listTargets();
  let page = targets.find(t => t.type === "page" && t.url.startsWith(URL_));
  if (!page) { console.log("Opening chat.deepseek.com ..."); page = await newTab(URL_); await sleep(4000); }
  else { await activateTarget(page.id); }
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.bringToFront").catch(()=>{});
  try { await cdp.send("Browser.grantPermissions", { origin: "https://chat.deepseek.com", permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }); } catch {}
  return cdp;
}

async function ensureLoggedIn(cdp) {
  const url = await cdp.evaluate(`location.href`);
  if (url.includes("/sign_in")) {
    console.log("\n>>> You are NOT logged in. Please log in manually in the Edge window.");
    while (true) {
      await sleep(2000);
      const u = await cdp.evaluate(`location.href`);
      const hasTa = await cdp.evaluate(`!!document.querySelector('textarea[placeholder="Message DeepSeek"]')`);
      if (!u.includes("/sign_in") && hasTa) break;
    }
    console.log(">>> Login detected.\n");
  }
}

async function listConversations(cdp) {
  return await cdp.evaluate(`(() => {
    const anchors = [...document.querySelectorAll('a[href^="/a/chat/s/"]')];
    const seen = new Set(); const out = [];
    for (const a of anchors) { const t = (a.innerText||"").trim(); const href = a.getAttribute('href'); if (!t || seen.has(href)) continue; seen.add(href); out.push({ text: t, href }); }
    return out;
  })()`);
}

async function realClickSelector(cdp, selectorExpr) {
  const rect = await cdp.evaluate(`(() => {
    const el = ${selectorExpr}; if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!rect) return false;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  return true;
}
async function clickNewChat(cdp) { await realClickSelector(cdp, `document.querySelector('div._5a8ac7a')`); await sleep(2000); }
async function clickConversation(cdp, href) { await realClickSelector(cdp, `document.querySelector('a[href="${href}"]')`); await sleep(2500); }

async function sendPrompt(cdp, text) {
  globalThis.__beforeSnap = await cdp.evaluate(`(() => {
    const md = [...document.querySelectorAll('.ds-assistant-message-main-content')];
    const last = md[md.length - 1];
    return { count: md.length, lastText: last ? (last.innerText || "") : "" };
  })()`);
  await cdp.evaluate(`(() => { const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]'); if (ta) ta.focus(); return !!ta; })()`);
  await cdp.evaluate(`(() => { const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]'); if (ta) ta.select(); return true; })()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await cdp.send("Input.insertText", { text });
  await sleep(300);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}

async function clickContinueIfPresent(cdp) {
  const rect = await cdp.evaluate(`(() => {
    const btns = [...document.querySelectorAll('div[role="button"],button')];
    const b = btns.find(el => (el.innerText || "").trim() === "Continue");
    if (!b) return null;
    b.scrollIntoView({ block: "center" });
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (!rect) return false;
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  return true;
}

async function waitForResponse(cdp) {
  const before = globalThis.__beforeSnap || { count: 0, lastText: "" };
  const start = Date.now();
  let sawGenerating = false;
  let lastLen = -1, stable = 0;
  let continuations = 0;
  const MAX_CONTINUATIONS = 5;

  const readState = () => cdp.evaluate(`(() => {
    const md = [...document.querySelectorAll('.ds-assistant-message-main-content')];
    const last = md[md.length - 1];
    const lastText = last ? (last.innerText || "") : "";
    const stopBtn = [...document.querySelectorAll('div[role="button"],button')].some(b => /stop|停止|pause/i.test((b.innerText||"") + " " + (b.getAttribute('aria-label')||"")));
    const readAlouds = document.querySelectorAll('[aria-label="Read aloud"]').length;
    const hasContinue = [...document.querySelectorAll('div[role="button"],button')].some(b => (b.innerText || "").trim() === "Continue");
    return { count: md.length, len: lastText.length, lastText, stopBtn, readAlouds, hasContinue };
  })()`);

  while (true) {
    await sleep(800);
    const st = await readState();

    const generating = st.stopBtn || (st.count > 0 && st.readAlouds < st.count);
    if (generating) { sawGenerating = true; stable = 0; lastLen = st.len; continue; }

    const changed = st.count > before.count || st.lastText !== before.lastText;
    const idle = !st.stopBtn && (st.count === 0 || st.readAlouds >= st.count);

    // If generation paused with a Continue button, click it to resume.
    if (idle && st.hasContinue && continuations < MAX_CONTINUATIONS) {
      const clicked = await clickContinueIfPresent(cdp);
      if (clicked) {
        continuations++;
        console.log(`(continue) clicked Continue button [${continuations}/${MAX_CONTINUATIONS}]`);
        sawGenerating = true; stable = 0; lastLen = st.len;
        await sleep(1000);
        continue;
      }
    }

    if (idle && (sawGenerating || changed)) {
      if (st.len === lastLen && st.len > 0) {
        stable++;
        if (stable >= 2) return st;
      } else {
        stable = 0;
      }
    } else {
      stable = 0;
    }
    lastLen = st.len;

    const elapsed = Date.now() - start;
    if (!sawGenerating && !changed && elapsed > 20000) {
      console.log("(warn) no generation detected after 20s; proceeding with current state)");
      return st;
    }
    if (elapsed > 600000) {
      console.log("(warn) response wait timed out after 10 min; proceeding with current state)");
      return st;
    }
  }
}
async function copyLastAnswer(cdp) {
  setClipboard("__SENTINEL__");
  const rect = await cdp.evaluate(`(() => {
    const bars = [...document.querySelectorAll('[aria-label="Read aloud"]')];
    if (!bars.length) return null;
    const readAloud = bars[bars.length - 1];
    const group = readAloud.parentElement;
    const b = group.children[0];
    b.scrollIntoView({ block: "center" });
    const r = b.getBoundingClientRect();
    return { x: r.left + r.width/2, y: r.top + r.height/2 };
  })()`);
  if (!rect) throw new Error("No copy button found");
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
  await sleep(600);
  return readClipboard();
}

async function doTurn(cdp, prompt) {
  console.log("Sending...");
  await sendPrompt(cdp, prompt);
  console.log("Waiting for response...");
  await waitForResponse(cdp);
  const md = await copyLastAnswer(cdp);
  console.log("\n=== Assistant ===\n" + md.trim() + "\n=================\n");
  return md;
}

async function main() {
  const cdp = await connectTab();
  await ensureLoggedIn(cdp);

  while (true) {
    console.log("\n=== Conversations ===");
    console.log("  0) New chat");
    const convs = await listConversations(cdp);
    convs.forEach((c, i) => console.log(`  ${i + 1}) ${c.text}`));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const sel = (await ask(rl, "Select (0 for new chat): ")).trim();
    rl.close();
    const n = parseInt(sel, 10);
    if (isNaN(n) || n < 0 || n > convs.length) { console.log("Invalid selection."); continue; }
    if (n === 0) await clickNewChat(cdp);
    else await clickConversation(cdp, convs[n - 1].href);

    const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout });
    while (true) {
      const prompt = await ask(rl2, "\nYou> ");
      const trimmed = prompt.trim();
      if (!trimmed) { console.log("(empty, use 'exit' to quit)"); continue; }
      if (trimmed.toLowerCase() === "exit") { rl2.close(); cdp.close(); return; }
      if (trimmed.toLowerCase() === "back") { rl2.close(); break; }

      let md = await doTurn(cdp, prompt);

      // auto-exec loop
      let execCount = 0;
      while (execCount < AUTO_EXEC_CAP) {
        const blocks = extractCodeBlocks(md);
        const execBlock = blocks.find(b => b.closed !== false && EXEC_LANGS.has(b.lang));
        if (!execBlock) {
          const unclosedExec = blocks.find(b => b.closed === false && EXEC_LANGS.has(b.lang));
          if (unclosedExec) {
            console.log(`(warn) executable block (${unclosedExec.lang}) found but was not closed; not executed`);
          }
          break;
        }
        execCount++;
        console.log(`Auto-executing first executable block (${execBlock.lang}) [${execCount}/${AUTO_EXEC_CAP}]...`);
        const res = runExecutableBlock(execBlock.content, execBlock.lang);
        console.log("Executed file:", res.file); console.log("Exit:", res.exitCode, res.timedOut ? "(TIMED OUT)" : "");
        if (res.stdout) console.log("--- STDOUT ---\n" + res.stdout);
        if (res.stderr) console.log("--- STDERR ---\n" + res.stderr);
        const feedback = buildExecFeedback(execBlock, res);
        md = await doTurn(cdp, feedback);
      }
      if (execCount >= AUTO_EXEC_CAP) console.log("Auto-exec cap reached (" + AUTO_EXEC_CAP + "); returning control.");
    }
  }
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });




