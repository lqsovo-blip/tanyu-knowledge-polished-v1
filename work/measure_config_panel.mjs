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
const errors = [];
cdp.on("Runtime.exceptionThrown", (p) => errors.push(p.exceptionDetails?.exception?.description || "exception"));
cdp.on("Runtime.consoleAPICalled", (p) => { if (p.type === "error") errors.push("console: " + (p.args || []).map(a => a.value || a.description).join(" ")); });
const netLog = [];
cdp.on("Network.responseReceived", (p) => {
  const u = p.response?.url || "";
  if (u.includes("/api/") || u.includes("agent.tanyuai.com")) {
    netLog.push({ url: u, status: p.response?.status, mime: p.response?.mimeType, ts: p.timestamp });
  }
});
async function ev(expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await sleep(2500);
const auth = await ev(`(async () => {
  const r = await fetch("/api/auth/me"); const j = await r.json();
  if (j.authenticated) return { authenticated: true, name: j.user?.name };
  const lr = await fetch("/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "吕青山", password: "lqs1230." }) });
  return { authenticated: false, loginStatus: lr.status };
})()`);
console.log("auth:", JSON.stringify(auth));
if (!auth.authenticated) { await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" }); await sleep(3000); }
const before = await ev(`(async () => {
  const wait = (ms) => new Promise(r => setTimeout(r, ms));
  let rows = document.querySelectorAll(".taskRow"); let tries = 0;
  while (rows.length === 0 && tries < 40) { await wait(250); rows = document.querySelectorAll(".taskRow"); tries++; }
  return { rows: rows.length, hasDetail: !!document.getElementById("detailBody") };
})()`);
console.log("list rows:", JSON.stringify(before));
// 点击第一张卡
const t0 = Date.now();
const clickRes = await ev(`(async () => {
  const row = document.querySelector(".taskRow");
  if (!row) return { clicked: false };
  const beforeText = document.getElementById("tanyuConfigStatus")?.textContent || null;
  row.click();
  return { clicked: true, cardTitle: row.querySelector(".taskTitle")?.textContent || "", beforeText };
})()`);
console.log("clicked:", JSON.stringify(clickRes));
// 轮询等待：详情面板出现 + 配置状态不再是"正在读取配置状态..."
let statusText = "";
let statusAt = -1;
let detailReadyAt = -1;
let firstRenderAt = -1;
for (let i = 0; i < 120; i++) {
  await sleep(100);
  const st = await ev(`(() => {
    const s = document.getElementById("tanyuConfigStatus");
    const loading = document.getElementById("polishLoading");
    const pairCount = document.querySelectorAll(".pairCard").length;
    return { status: s?.textContent || "", loadingVisible: loading ? loading.style.display !== "none" : false, pairCount, header: document.querySelector(".detailTitle h2")?.textContent || "" };
  })()`);
  if (firstRenderAt < 0 && st.header) firstRenderAt = Date.now();
  if (st.status && st.status !== "正在读取配置状态..." && statusAt < 0) { statusText = st.status; statusAt = Date.now(); }
  if (st.pairCount > 0 && detailReadyAt < 0) detailReadyAt = Date.now();
  if (statusAt > 0 && detailReadyAt > 0) break;
}
const tClick = Date.now();
console.log("firstRenderAt-ms:", firstRenderAt >= 0 ? firstRenderAt - t0 : -1);
console.log("detailReadyAt-ms:", detailReadyAt >= 0 ? detailReadyAt - t0 : -1);
console.log("statusAt-ms:", statusAt >= 0 ? statusAt - t0 : -1, "status:", statusText);
console.log("total-wait-ms:", tClick - t0);
const perf = await ev(`(() => {
  const names = ["/api/knowledge-card/detail", "/api/tanyu-config/status", "/api/knowledge-cards"];
  return performance.getEntriesByType("resource").filter(e => names.some(n => e.name.includes(n))).map(e => ({ name: e.name.split("?")[0], dur: Math.round(e.duration), ttfb: Math.round(e.responseStart - e.requestStart) }));
})()`);
console.log("perf:", JSON.stringify(perf));
console.log("net:", JSON.stringify(netLog.map(n => ({ url: n.url.split("?")[0], status: n.status, ts: Math.round(n.ts * 1000 - t0) }))));
console.log("JS ERRORS:", errors.length ? errors : "none");
await cdp.send("Page.close").catch(() => {});
