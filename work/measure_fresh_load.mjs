const CDP_PORT = 9222;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function connect(url) {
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
const created = await (await fetch("http://127.0.0.1:" + CDP_PORT + "/json/new?about:blank", { method: "PUT" })).json();
const cdp = await connect(created.webSocketDebuggerUrl);
await cdp.send("Page.enable"); await cdp.send("Runtime.enable"); await cdp.send("Network.enable");
const reqs = [];
const startedAt = Date.now();
cdp.on("Network.requestWillBeSent", (p) => {
  const u = p.request?.url || "";
  if (u.includes("/api/")) reqs.push({ url: u, start: p.wallTime, status: 0 });
});
cdp.on("Network.responseReceived", (p) => {
  const u = p.response?.url || "";
  const e = reqs.find((r) => r.url === u && r.status === 0);
  if (e) e.status = p.response?.status;
});
async function ev(expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await sleep(2000);
const auth = await ev(`(async () => {
  const r = await fetch("/api/auth/me"); const j = await r.json();
  if (j.authenticated) return { authenticated: true, name: j.user?.name };
  const lr = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "吕青山", password: "lqs1230." }) });
  return { authenticated: false, loginStatus: lr.status };
})()`);
console.log("auth:", JSON.stringify(auth));
if (!auth.authenticated) { reqs.length = 0; await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" }); await sleep(1000); }
const tNav = Date.now();
// 轮询等待首次面板 ready
let state = {};
for (let i = 0; i < 160; i++) {
  await sleep(250);
  state = await ev(`(() => {
    const st = document.getElementById("tanyuConfigStatus");
    const header = document.querySelector(".detailTitle h2");
    const hydrated = document.body.dataset ? true : true;
    return {
      status: st?.textContent || "",
      header: header?.textContent || "",
      pairCount: document.querySelectorAll(".pairCard").length,
      listRows: document.querySelectorAll(".taskRow").length,
      phase: window.__tanyuInitState?.phase || "",
    };
  })()`);
  if (state.status && state.status !== "正在读取配置状态...") break;
}
const tReady = Date.now();
console.log("ready-at:", (tReady - tNav) + "ms after nav", JSON.stringify(state));
// 统计请求
const details = reqs.filter((r) => r.url.includes("/api/knowledge-card/detail"));
const configs = reqs.filter((r) => r.url.includes("/api/tanyu-config/status"));
const lists = reqs.filter((r) => r.url.includes("/api/knowledge-cards") || r.url.includes("/api/platform-stats"));
console.log("detail requests:", details.length, "config-status:", configs.length, "list/stats:", lists.length);
// 取资源 timing
const perf = await ev(`(() => {
  const names = ["/api/knowledge-card/detail", "/api/tanyu-config/status", "/api/knowledge-cards", "/api/platform-stats"];
  return performance.getEntriesByType("resource").filter(e => names.some(n => e.name.includes(n))).map(e => ({ name: e.name.split("?")[0], dur: Math.round(e.duration) })).reduce((acc, e) => { const k = e.name; (acc[k] = acc[k] || []).push(e.dur); return acc; }, {});
})()`);
const summarize = (arr) => { if (!arr || !arr.length) return "none"; const sorted = [...arr].sort((a,b)=>a-b); const sum = sorted.reduce((x,y)=>x+y,0); return "count=" + sorted.length + " min=" + sorted[0] + " max=" + sorted[sorted.length-1] + " avg=" + Math.round(sum/sorted.length) + " p50=" + sorted[Math.floor(sorted.length*0.5)] + " p95=" + sorted[Math.floor(sorted.length*0.95)]; };
for (const [k, arr] of Object.entries(perf)) console.log(k, summarize(arr));
console.log("JS ERRORS:", await ev(`(() => window.__lastErr || "none")()`));
await cdp.send("Page.close").catch(() => {});
