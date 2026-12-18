const { listTargets, newTab, activateTarget, CDP, CDP_HTTP } = require("./cdp.js");
const { spawn, spawnSync } = require("child_process");
const readline = require("readline");
const os = require("os");
const fs = require("fs");
const path = require("path");

const URL_ = "https://chat.deepseek.com";
const AUTO_EXEC_CAP = 15;
const EXEC_TIMEOUT_MS = 60000;
const EXEC_LANGS = new Set(["sh", "bash", "zsh", "fish", "shell", "powershell", "pwsh", "ps1", "cmd", "bat", "batch"]);
const IS_WIN = process.platform === "win32";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Platform helpers                                                    */
/* ------------------------------------------------------------------ */

function which(exe) {
  try {
    const finder = IS_WIN ? "where" : "which";
    const r = spawnSync(finder, [exe], { encoding: "utf8", windowsHide: true });
    if (r.error || r.status !== 0) return null;
    const first = (r.stdout || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    return first || null;
  } catch { return null; }
}

function firstWhich(list) {
  for (const exe of list) { const w = which(exe); if (w) return w; }
  return null;
}

function firstExisting(list) {
  for (const p of list) { try { if (p && fs.existsSync(p)) return p; } catch {} }
  return null;
}

/* ------------------------------------------------------------------ */
/* Clipboard: CDP (browser navigator.clipboard) primary + fallback     */
/* ------------------------------------------------------------------ */

let CLIP = null;
function clipboardTools() {
  if (CLIP) return CLIP;
  const p = process.platform;
  const t = { read: null, write: null };
  if (p === "win32") {
    const ps = firstWhich(["powershell.exe", "powershell"]) || "powershell.exe";
    // Force UTF-8 console output so Get-Clipboard -Raw never mangles Unicode.
    t.read = { cmd: ps, args: ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw"] };
    t.write = { cmd: ps, kind: "ps" };
  } else if (p === "darwin") {
    t.read = { cmd: "pbpaste", args: [] };
    t.write = { cmd: "pbcopy", kind: "stdin", args: [] };
  } else {
    const wl = which("wl-paste");
    if (wl) t.read = { cmd: wl, args: ["--no-newline"] };
    else {
      const xc = which("xclip");
      if (xc) t.read = { cmd: xc, args: ["-selection", "clipboard", "-o", "-t", "UTF8_STRING"] };
      else {
        const xs = which("xsel");
        if (xs) t.read = { cmd: xs, args: ["--clipboard", "--output"] };
      }
    }
    const wlc = which("wl-copy");
    if (wlc) t.write = { cmd: wlc, kind: "stdin", args: [] };
    else {
      const xc = which("xclip");
      if (xc) t.write = { cmd: xc, kind: "stdin", args: ["-selection", "clipboard"] };
      else {
        const xs = which("xsel");
        if (xs) t.write = { cmd: xs, kind: "stdin", args: ["--clipboard", "--input"] };
      }
    }
  }
  CLIP = t;
  return t;
}

// CDP-based clipboard (primary). Uses the page's navigator.clipboard with an
// explicit user gesture. Returns null on failure so caller can fall back.
async function cdpReadClipboard(cdp) {
  try {
    const res = await cdp.evaluate(
      `(async () => {
        try {
          const t = await navigator.clipboard.readText();
          return { ok: true, text: t };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      })()`,
      { userGesture: true }
    );
    if (!res || !res.ok) throw new Error((res && res.error) || "unknown");
    return typeof res.text === "string" ? res.text : "";
  } catch (e) {
    return null;
  }
}

async function cdpWriteClipboard(cdp, value) {
  try {
    const res = await cdp.evaluate(
      `(async () => {
        try {
          await navigator.clipboard.writeText(${JSON.stringify(value)});
          return { ok: true };
        } catch (e) {
          return { ok: false, error: String((e && e.message) || e) };
        }
      })()`,
      { userGesture: true }
    );
    if (!res || !res.ok) throw new Error((res && res.error) || "unknown");
    return true;
  } catch (e) {
    return false;
  }
}

function readClipboard() {
  const { read } = clipboardTools();
  if (!read) return "";
  try {
    const r = spawnSync(read.cmd, read.args, { encoding: "utf8", windowsHide: true });
    if (r.error || r.status !== 0) return "";
    return r.stdout || "";
  } catch { return ""; }
}

function setClipboard(value) {
  const { write } = clipboardTools();
  if (!write) return false;
  try {
    if (write.kind === "ps") {
      const b64 = Buffer.from(value, "utf8").toString("base64");
      const r = spawnSync(write.cmd, ["-NoProfile", "-Command", `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | Set-Clipboard`], { encoding: "utf8", windowsHide: true });
      return !r.error && r.status === 0;
    } else {
      const r = spawnSync(write.cmd, write.args || [], { input: value, encoding: "utf8", windowsHide: true });
      return !r.error && r.status === 0;
    }
  } catch { return false; }
}

function ask(rl, q) { return new Promise((res) => rl.question(q, (a) => res(a))); }

/* ------------------------------------------------------------------ */
/* Fenced code block extraction                                        */
/* ------------------------------------------------------------------ */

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

/* ------------------------------------------------------------------ */
/* Executable block runner (cross-platform, UTF-8 safe)                */
/* ------------------------------------------------------------------ */

function resolveRunner(lang) {
  const l = (lang || "").toLowerCase();

  if (l === "powershell" || l === "pwsh" || l === "ps1") {
    const exe = firstWhich(["pwsh", "pwsh.exe"]) ||
      firstExisting([IS_WIN ? path.join(process.env.ProgramFiles || "C:\\Program Files", "PowerShell", "7", "pwsh.exe") : null]) ||
      (IS_WIN ? firstWhich(["powershell.exe", "powershell"]) : null);
    if (!exe) return { ok: false, reason: "PowerShell (pwsh/powershell) is not installed on this system." };
    return {
      ok: true, kind: "ps1", exe,
      // Wrap in -Command so we force UTF-8 console output; &-invocation preserves exit code.
      argsFor: (f) => {
        const safe = f.replace(/'/g, "''");
        return [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
          "-Command",
          `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; & '${safe}'`,
        ];
      },
    };
  }

  if (l === "cmd" || l === "bat" || l === "batch") {
    if (!IS_WIN) return { ok: false, reason: "cmd/bat blocks can only be executed on Windows." };
    const exe = firstWhich(["cmd.exe", "cmd"]);
    if (!exe) return { ok: false, reason: "cmd.exe not found." };
    return { ok: true, kind: "bat", exe, argsFor: (f) => ["/c", f] };
  }

  if (l === "fish") {
    const exe = firstWhich(["fish", "fish.exe"]);
    if (!exe) return { ok: false, reason: "fish shell is not installed on this system." };
    return { ok: true, kind: "sh", exe, argsFor: (f) => [f] };
  }

  if (l === "sh" || l === "bash" || l === "zsh" || l === "shell" || l === "") {
    if (IS_WIN) {
      const bash = firstWhich(["bash.exe", "bash"]);
      if (!bash) return { ok: false, reason: "No POSIX shell (bash) found on Windows. Install Git Bash or WSL, or use powershell code blocks." };
      return { ok: true, kind: "sh", exe: bash, argsFor: (f) => [f.replace(/\\/g, "/")] };
    }
    const exe = firstWhich(["bash", "zsh", "sh"]);
    if (!exe) return { ok: false, reason: "No POSIX shell (bash/zsh/sh) found." };
    return { ok: true, kind: "sh", exe, argsFor: (f) => [f] };
  }

  return { ok: false, reason: `Unsupported executable language: "${lang}"` };
}

function runExecutableBlock(content, lang = "") {
  const runner = resolveRunner(lang);
  if (!runner.ok) {
    return { ran: false, reason: runner.reason, stdout: "", stderr: "", exitCode: null, timedOut: false };
  }

  const dir = path.join(os.tmpdir(), "deepseek-cli-exec");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const ext = runner.kind === "bat" ? ".bat" : runner.kind === "ps1" ? ".ps1" : ".sh";
  const tmpFile = path.join(dir, `exec-${stamp}${ext}`);
  const lastFile = path.join(dir, `last-exec${ext}`);

  // Normalize content per kind.
  let body = content;
  if (runner.kind === "bat") {
    body = content.replace(/\r?\n/g, "\r\n");
    if (!/^\s*@?chcp\s+65001/i.test(body)) body = "@chcp 65001 >nul\r\n" + body;
  }

  // Write UTF-8; for .ps1 add a BOM so Windows PowerShell 5 reads Unicode correctly.
  if (runner.kind === "ps1") {
    const buf = Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(body, "utf8")]);
    fs.writeFileSync(tmpFile, buf);
    fs.writeFileSync(lastFile, buf);
  } else {
    fs.writeFileSync(tmpFile, body, "utf8");
    fs.writeFileSync(lastFile, body, "utf8");
  }

  // Ensure a UTF-8 locale on POSIX so children emit UTF-8.
  const spawnEnv = { ...process.env };
  if (!IS_WIN) {
    const anyUtf8 = ["LC_ALL", "LC_CTYPE", "LANG"].some(
      (k) => spawnEnv[k] && /utf-?8/i.test(spawnEnv[k])
    );
    if (!anyUtf8) spawnEnv.LANG = "C.UTF-8";
  }

  const r = spawnSync(runner.exe, runner.argsFor(tmpFile), {
    encoding: "utf8",
    maxBuffer: 50 * 1024 * 1024,
    timeout: EXEC_TIMEOUT_MS,
    env: spawnEnv,
    windowsHide: true,
  });

  const timedOut = !!(r.error && r.error.code === "ETIMEDOUT");
  return {
    ran: true,
    shell: runner.exe,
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
    parts.push("");
    parts.push("Continue based on this. If a command is needed, include it in an executable code block that is portable to this platform.");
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

/* ------------------------------------------------------------------ */
/* Browser detection / launch                                          */
/* ------------------------------------------------------------------ */

async function cdpAlive(timeoutMs = 800) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const r = await fetch(`${CDP_HTTP}/json/version`, { signal: ctrl.signal });
    clearTimeout(timer);
    return r.ok;
  } catch { return false; }
}

function browserCandidates() {
  const out = [];
  if (process.env.DEEPSEEK_BROWSER) out.push(process.env.DEEPSEEK_BROWSER);

  if (IS_WIN) {
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    out.push(path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"));
    out.push(path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"));
    out.push(path.join(local, "Chromium", "Application", "chrome.exe"));
    out.push(path.join(pf, "Chromium", "Application", "chrome.exe"));
    out.push(path.join(pf, "Google", "Chrome", "Application", "chrome.exe"));
    out.push(path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"));
    out.push(path.join(local, "Google", "Chrome", "Application", "chrome.exe"));
  } else if (process.platform === "darwin") {
    const home = os.homedir();
    out.push("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
    out.push("/Applications/Chromium.app/Contents/MacOS/Chromium");
    out.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    out.push(path.join(home, "Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"));
    out.push(path.join(home, "Applications/Chromium.app/Contents/MacOS/Chromium"));
    out.push(path.join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"));
  } else {
    for (const name of ["microsoft-edge", "microsoft-edge-stable", "chromium", "chromium-browser", "google-chrome", "google-chrome-stable"]) {
      const w = which(name);
      if (w) out.push(w);
    }
  }
  return out.filter((p) => { try { return p && fs.existsSync(p); } catch { return false; } });
}

async function ensureBrowser() {
  if (await cdpAlive()) {
    console.log("Browser already listening on CDP port 9222.");
    return;
  }
  const exe = browserCandidates()[0];
  if (!exe) {
    throw new Error("No Chromium-based browser found (Edge/Chromium/Chrome). Set DEEPSEEK_BROWSER to the browser executable path.");
  }
  const profileDir = process.env.DEEPSEEK_PROFILE_DIR || path.join(__dirname, "edge-profile");
  fs.mkdirSync(profileDir, { recursive: true });

  const args = [
    "--remote-debugging-port=9222",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
  ];

  console.log("Launching browser: " + exe);
  const child = spawn(exe, args, { detached: true, stdio: "ignore" });
  child.unref();

  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    await sleep(500);
    if (await cdpAlive()) {
      console.log("Browser ready on port 9222.");
      return;
    }
  }
  throw new Error("Browser did not expose CDP on port 9222 within 30s. If that browser is already running without --remote-debugging-port, close it and retry, or set DEEPSEEK_BROWSER / launch manually.");
}

/* ------------------------------------------------------------------ */
/* DeepSeek UI automation                                              */
/* ------------------------------------------------------------------ */

async function connectTab() {
  await ensureBrowser();
  let targets = await listTargets();
  let page = targets.find((t) => t.type === "page" && t.url.startsWith(URL_));
  if (!page) { console.log("Opening chat.deepseek.com ..."); page = await newTab(URL_); await sleep(4000); }
  else { await activateTarget(page.id); }
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.bringToFront").catch(() => {});
  try { await cdp.send("Browser.grantPermissions", { origin: "https://chat.deepseek.com", permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] }); } catch {}
  return cdp;
}

async function ensureLoggedIn(cdp) {
  const url = await cdp.evaluate(`location.href`);
  if (url.includes("/sign_in")) {
    console.log("\n>>> You are NOT logged in. Please log in manually in the browser window.");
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
      console.log("(warn) no generation detected after 20s; proceeding with current state");
      return st;
    }
    if (elapsed > 600000) {
      console.log("(warn) response wait timed out after 10 min; proceeding with current state");
      return st;
    }
  }
}

async function copyLastAnswer(cdp) {
  // Best-effort sentinel — CDP primary, external fallback (silent if neither available).
  const cdpWriteOk = await cdpWriteClipboard(cdp, "__SENTINEL__");
  if (!cdpWriteOk) {
    const { write } = clipboardTools();
    if (write) setClipboard("__SENTINEL__");
  }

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

  // Read: prefer CDP (page's navigator.clipboard), fall back to external tools.
  let text = await cdpReadClipboard(cdp);
  if (text === null) {
    const { read } = clipboardTools();
    if (read) text = readClipboard();
    else {
      console.warn("(warn) no clipboard read method available — CDP clipboard failed and no external tool found");
      text = "";
    }
  }

  if (text === "__SENTINEL__") {
    console.warn("(warn) clipboard still contains sentinel — copy button may not have worked");
  }
  return text;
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

/* ------------------------------------------------------------------ */
/* Main loop                                                           */
/* ------------------------------------------------------------------ */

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

      let execCount = 0;
      while (execCount < AUTO_EXEC_CAP) {
        const blocks = extractCodeBlocks(md);
        const execBlock = blocks.find((b) => b.closed !== false && EXEC_LANGS.has(b.lang));
        if (!execBlock) {
          const unclosedExec = blocks.find((b) => b.closed === false && EXEC_LANGS.has(b.lang));
          if (unclosedExec) {
            console.log(`(warn) executable block (${unclosedExec.lang}) found but was not closed; not executed`);
          }
          break;
        }
        execCount++;
        console.log(`Auto-executing first executable block (${execBlock.lang}) [${execCount}/${AUTO_EXEC_CAP}]...`);
        const res = runExecutableBlock(execBlock.content, execBlock.lang);
        if (res.ran) {
          console.log("Executed file:", res.file); console.log("Exit:", res.exitCode, res.timedOut ? "(TIMED OUT)" : "");
          if (res.stdout) console.log("--- STDOUT ---\n" + res.stdout);
          if (res.stderr) console.log("--- STDERR ---\n" + res.stderr);
        } else {
          console.log("Skipped:", res.reason);
        }
        const feedback = buildExecFeedback(execBlock, res);
        md = await doTurn(cdp, feedback);
      }
      if (execCount >= AUTO_EXEC_CAP) console.log("Auto-exec cap reached (" + AUTO_EXEC_CAP + "); returning control.");
    }
  }
}

main().catch((e) => { console.error("FATAL:", e); process.exit(1); });