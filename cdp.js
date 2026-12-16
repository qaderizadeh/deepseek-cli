// Minimal CDP client using Node built-ins only (fetch + WebSocket).
const CDP_HTTP = "http://127.0.0.1:9222";

async function listTargets() {
  const r = await fetch(`${CDP_HTTP}/json`);
  return await r.json();
}

async function newTab(url) {
  const r = await fetch(`${CDP_HTTP}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  if (!r.ok) throw new Error(`newTab failed: ${r.status}`);
  return await r.json();
}

async function activateTarget(id) {
  await fetch(`${CDP_HTTP}/json/activate/${id}`);
}

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
    this.ws = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener("open", () => resolve());
      ws.addEventListener("error", (e) => reject(new Error("ws error: " + (e.message || e))));
      ws.addEventListener("message", (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      });
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression, opts = {}) {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      ...opts,
    });
    if (res.exceptionDetails) {
      throw new Error("evaluate exception: " + JSON.stringify(res.exceptionDetails));
    }
    return res.result?.value;
  }
  close() { try { this.ws.close(); } catch {} }
}

module.exports = { CDP_HTTP, listTargets, newTab, activateTarget, CDP };
