const { listTargets, newTab, activateTarget, CDP } = require("./cdp.js");
const { execSync } = require("child_process");
const readline = require("readline");

const URL_ = "https://chat.deepseek.com";
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function readClipboard() {
  try { return execSync('powershell -NoProfile -Command "Get-Clipboard -Raw"', { encoding: "utf8" }); }
  catch { return ""; }
}
function setClipboard(v) {
  const b64 = Buffer.from(v, "utf8").toString("base64");
  execSync(`powershell -NoProfile -Command "[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | Set-Clipboard"`);
}

function ask(rl, q) {
  return new Promise(res => rl.question(q, a => res(a)));
}

async function connectTab() {
  let targets = await listTargets();
  let page = targets.find(t => t.type === "page" && t.url.startsWith(URL_));
  if (!page) {
    console.log("Opening chat.deepseek.com ...");
    page = await newTab(URL_);
    await sleep(4000);
  } else {
    await activateTarget(page.id);
  }
  const cdp = new CDP(page.webSocketDebuggerUrl);
  await cdp.connect();
  await cdp.send("Page.bringToFront").catch(()=>{});
  try {
    await cdp.send("Browser.grantPermissions", {
      origin: "https://chat.deepseek.com",
      permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"],
    });
  } catch {}
  return cdp;
}

async function ensureLoggedIn(cdp) {
  const url = await cdp.evaluate(`location.href`);
  if (url.includes("/sign_in")) {
    console.log("\n>>> You are NOT logged in. Please log in manually in the Edge window.");
    console.log(">>> Waiting for login to complete...");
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
    for (const a of anchors) {
      const t = (a.innerText||"").trim();
      const href = a.getAttribute('href');
      if (!t || seen.has(href)) continue;
      seen.add(href);
      out.push({ text: t, href });
    }
    return out;
  })()`);
}

async function clickConversation(cdp, href) {
  await realClickSelector(cdp, `document.querySelector('a[href="${href}"]')`);
  await sleep(2500);
}

async function realClickSelector(cdp, selectorExpr) {
  const rect = await cdp.evaluate(`(() => {
    const el = ${selectorExpr};
    if (!el) return null;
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

async function clickNewChat(cdp) {
  await realClickSelector(cdp, `document.querySelector('div._5a8ac7a')`);
  await sleep(2000);
}

async function sendPrompt(cdp, text) {
  // record how many assistant messages exist before sending
  globalThis.__beforeAssistantCount = await cdp.evaluate(`document.querySelectorAll('.ds-assistant-message-main-content').length`);
  // focus textarea
  await cdp.evaluate(`(() => {
    const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]');
    if (ta) ta.focus();
    return !!ta;
  })()`);
  // clear existing value
  await cdp.evaluate(`(() => {
    const ta = document.querySelector('textarea[placeholder="Message DeepSeek"]');
    if (ta) { ta.select(); }
    return true;
  })()`);
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
  // insert text
  await cdp.send("Input.insertText", { text });
  await sleep(300);
  // press Enter
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}

async function waitForResponse(cdp) {
  // Count assistant messages before; wait until a new one exists and is "complete".
  // "Complete" = the last assistant message has an action bar with "Read aloud" AND no "stop generating" state.
  // Heuristic: wait until text length stable for 1.5s and there is a Read aloud button on last message.
  let lastLen = -1, stable = 0;
  const start = Date.now();
  while (true) {
    await sleep(1000);
    const st = await cdp.evaluate(`(() => {
      const md = [...document.querySelectorAll('.ds-assistant-message-main-content')];
      const last = md[md.length - 1];
      const len = last ? (last.innerText || "").length : 0;
      const readAlouds = document.querySelectorAll('[aria-label="Read aloud"]').length;
      const stopBtn = [...document.querySelectorAll('div[role="button"]')].some(b => /stop/i.test(b.innerText||"") || /stop/i.test(b.getAttribute('aria-label')||""));
      return { count: md.length, len, readAlouds, stopBtn };
    })()`);
    const need = (globalThis.__beforeAssistantCount || 0) + 1;
    if (st.count >= need && st.len === lastLen && st.len > 0 && !st.stopBtn && st.readAlouds > 0) {
      stable++;
      if (stable >= 2) return st;
    } else {
      stable = 0;
    }
    lastLen = st.len;
    if (Date.now() - start > 180000) throw new Error("Response timeout");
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

    // prompt loop
    const rl2 = readline.createInterface({ input: process.stdin, output: process.stdout });
    while (true) {
      const prompt = await ask(rl2, "\nYou> ");
      if (!prompt.trim()) { if (prompt.trim() === "") { console.log("(empty, use 'exit' to quit)"); continue; } }
      if (prompt.trim().toLowerCase() === "exit") { rl2.close(); cdp.close(); return; }
      if (prompt.trim().toLowerCase() === "back") { rl2.close(); break; }
      console.log("Sending...");
      await sendPrompt(cdp, prompt);
      console.log("Waiting for response...");
      await waitForResponse(cdp);
      const md = await copyLastAnswer(cdp);
      console.log("\n=== Assistant ===\n" + md.trim() + "\n=================\n");
    }
  }
}

main().catch(e => { console.error("FATAL:", e); process.exit(1); });


