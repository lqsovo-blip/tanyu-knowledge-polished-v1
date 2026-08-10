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
await sleep(2000);
await ev(cdp, `(async () => { const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '吕青山', password: 'lqs1230.' }) }); return r.status; })()`);
await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await sleep(2500);

let rows = 0;
for (let i = 0; i < 20; i++) {
  rows = await ev(cdp, `document.querySelectorAll('.taskRow').length`);
  if (rows > 0) break;
  await sleep(1000);
}
console.log("task rows:", rows);

// find a task with >= 2 knowledge cards
let found = null;
for (let i = 0; i < rows && !found; i++) {
  await ev(cdp, `(() => { document.querySelectorAll('.taskRow')[${i}].click(); return true; })()`);
  await sleep(2500);
  const count = await ev(cdp, `document.querySelectorAll('.pairCard[data-chunk-target]').length`);
  if (count >= 2) {
    found = { taskIndex: i, count };
    break;
  }
}
console.log("found task with multiple cards:", JSON.stringify(found));
if (!found) { console.log("no multi-card task found; ERROR list:", JSON.stringify(errors.slice(0, 5))); await fetch("http://127.0.0.1:" + CDP_PORT + "/json/close/" + created.id); process.exit(0); }

const cardInfo = await ev(cdp, `Array.from(document.querySelectorAll('.pairCard[data-chunk-target]')).slice(0, 4).map(c => ({ target: c.dataset.chunkTarget, cls: c.className, text: (c.querySelector('.textBlock')?.textContent || '').slice(0, 30) }))`);
console.log("cards:", JSON.stringify(cardInfo, null, 2));

async function clickCard(index) {
  const t0 = Date.now();
  const clicked = await ev(cdp, `(() => { const c = document.querySelectorAll('.pairCard[data-chunk-target]')[${index}]; if (!c) return false; c.click(); return true; })()`);
  const value = await ev(cdp, `document.getElementById('buyerConsultInput')?.value || ''`);
  const elapsed = Date.now() - t0;
  const sel = await ev(cdp, `Array.from(document.querySelectorAll('.pairCard.selected')).map(c => c.dataset.chunkTarget)`);
  const loading = await ev(cdp, `document.querySelectorAll('.pairCard.loading').length`);
  console.log(`click card${index + 1}: clicked=${clicked} buyerConsult=${JSON.stringify(value.slice(0, 60))} len=${value.length} elapsed_ms=${elapsed} selected=${JSON.stringify(sel)} loading=${loading}`);
  return value;
}

const v1 = await clickCard(0);
await sleep(150);
const v2 = await clickCard(1);
await sleep(150);
const v1b = await clickCard(0);
console.log("card1->2->1 values distinct:", v1 !== v2, "| restored:", v1 === v1b);
console.log("ERRORS:", JSON.stringify(errors.slice(0, 10)));
await fetch("http://127.0.0.1:" + CDP_PORT + "/json/close/" + created.id);
console.log("DONE");