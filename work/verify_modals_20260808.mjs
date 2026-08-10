const CDP_PORT = 9222;
const created = await (await fetch("http://127.0.0.1:" + CDP_PORT + "/json/new?about:blank", { method: "PUT" })).json();
function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0; const pending = new Map(); const listeners = new Map();
    ws.onopen = () => {
      const send = (method, params = {}) => new Promise((res, rej) => { const mid = ++id; pending.set(mid, { res, rej }); ws.send(JSON.stringify({ id: mid, method, params })); });
      const on = (method, fn) => { if (!listeners.has(method)) listeners.set(method, []); listeners.get(method).push(fn); };
      ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { const p = pending.get(msg.id); pending.delete(msg.id); msg.error ? p.rej(new Error(JSON.stringify(msg.error))) : p.res(msg.result); } else if (msg.method) { (listeners.get(msg.method) || []).forEach((fn) => fn(msg.params)); } };
      resolve({ send, on });
    };
    ws.onerror = () => reject(new Error("ws error"));
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ev(cdp, expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
const cdp = await connect(created.webSocketDebuggerUrl);
await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
const errors = [];
cdp.on("Runtime.exceptionThrown", (p) => errors.push(p.exceptionDetails?.exception?.description || "exception"));
cdp.on("Runtime.consoleAPICalled", (p) => { if (p.type === "error") errors.push("console: " + (p.args || []).map(a => a.value || a.description).join(" ")); });
await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await sleep(4000);
const res = await ev(cdp, `(async () => {
  const out = {};
  // realtime modal
  const rb = document.getElementById('openRealtimeBtn');
  if (rb && !rb.hidden) {
    rb.click();
    await new Promise(r => setTimeout(r, 1500));
    const m = document.getElementById('realtimeModal');
    out.realtimeModalOpen = m ? !m.hidden : false;
    out.realtimePill = document.getElementById('syncStatusPill') ? document.getElementById('syncStatusPill').textContent : null;
    out.syncLogRows = document.querySelectorAll('#syncLogList .syncLogItem').length;
    const close = document.getElementById('closeRealtimeBtn'); if (close) close.click();
  }
  // system status modal
  const sb = document.getElementById('mysqlStatusBtn');
  if (sb) {
    sb.click();
    await new Promise(r => setTimeout(r, 1500));
    const sm = document.getElementById('systemStatusModal');
    out.systemModalOpen = sm ? !sm.hidden : false;
    out.dbState = document.getElementById('systemDbState') ? document.getElementById('systemDbState').textContent : null;
    out.realtimeDetail = document.getElementById('systemRealtimeDetail') ? document.getElementById('systemRealtimeDetail').textContent.slice(0, 80) : null;
    out.hasManualDetail = !!document.getElementById('systemManualDetail');
    const close2 = document.getElementById('closeSystemStatusBtn'); if (close2) close2.click();
  }
  return out;
})()`);
console.log("modal checks:", JSON.stringify(res, null, 2));
console.log("JS ERRORS:", errors.length ? errors : "none");
await cdp.send("Page.close").catch(() => {});