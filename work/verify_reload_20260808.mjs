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
await sleep(3000);
await ev(cdp, `(async () => { const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '\u5415\u9752\u5c71', password: 'lqs1230.' }) }); return r.status; })()`);
await sleep(2000);
await cdp.send("Page.reload", { ignoreCache: true });
await sleep(4000);
const st = await ev(cdp, `({
  hasManualBtn: !!document.getElementById('openManualReconcileBtn'),
  mysqlText: document.getElementById('mysqlStatusBtn') ? document.getElementById('mysqlStatusBtn').textContent : null,
  realtimeText: document.getElementById('openRealtimeBtn') ? document.getElementById('openRealtimeBtn').textContent : null
})`);
console.log("after reload:", JSON.stringify(st));
console.log("JS ERRORS:", errors.length ? errors : "none");
await cdp.send("Page.close").catch(() => {});