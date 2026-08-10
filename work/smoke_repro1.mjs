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
async function ev(cdp, expr) {
  const r = await cdp.send("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error("page error: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
  return r.result.value;
}
const cdp = await connect(created.webSocketDebuggerUrl);
await cdp.send("Page.enable"); await cdp.send("Runtime.enable");
const errors = [];
cdp.on("Runtime.exceptionThrown", (p) => errors.push(p.exceptionDetails?.exception?.description || "exception"));
cdp.on("Runtime.consoleAPICalled", (p) => { if (p.type === "error") errors.push("console: " + (p.args || []).map(a => a.value || a.description).join(" ")); });

await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await sleep(2500);
await ev(cdp, "(async () => { const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '吕青山', password: 'lqs1230.' }) }); return r.status; })()");
await cdp.send("Page.navigate", { url: "http://127.0.0.1:8787/" });
await sleep(2500);
// open the target card
await ev(cdp, "(async () => { const r = await fetch('/api/knowledge-card/detail?platformId=2605315603630915736&cardId=69c0b50c355c29705e8f16e5'); const d = await r.json(); const title = d.detail.cardTitle; const inp = document.getElementById('searchInput'); const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set; setter.call(inp, title); inp.dispatchEvent(new Event('input', { bubbles: true })); return title; })()");
await sleep(1500);
await ev(cdp, "(() => { const r = document.querySelector('.taskRow'); if (r) r.click(); return true; })()");
await sleep(1800);

const state = () => ev(cdp, "(() => { const cards = Array.from(document.querySelectorAll('.pairCard[data-chunk-target]')); return { count: cards.length, items: cards.map(c => ({ target: c.dataset.chunkTarget, cls: c.className, opacity: getComputedStyle(c).opacity, pointerEvents: getComputedStyle(c).pointerEvents, border: getComputedStyle(c).borderColor, bg: getComputedStyle(c).backgroundColor })), selVal: document.getElementById('chunkTargetSelect') ? document.getElementById('chunkTargetSelect').value : null }; })()");

console.log("INITIAL:", JSON.stringify(await state(), null, 2));

// click card 1 (draft:0)
await ev(cdp, "(() => { document.querySelectorAll('.pairCard[data-chunk-target]')[0].click(); return true; })()");
console.log("AFTER CLICK CARD1 (immediate):", JSON.stringify(await state(), null, 2));
await sleep(1000);
console.log("AFTER CLICK CARD1 (+1s):", JSON.stringify(await state(), null, 2));

// click card 2 (qa:0)
await ev(cdp, "(() => { document.querySelectorAll('.pairCard[data-chunk-target]')[1].click(); return true; })()");
console.log("AFTER CLICK CARD2 (immediate):", JSON.stringify(await state(), null, 2));
await sleep(1000);
console.log("AFTER CLICK CARD2 (+1s):", JSON.stringify(await state(), null, 2));

// click card 1 again
await ev(cdp, "(() => { document.querySelectorAll('.pairCard[data-chunk-target]')[0].click(); return true; })()");
console.log("AFTER CLICK CARD1-AGAIN (immediate):", JSON.stringify(await state(), null, 2));
await sleep(2000);
console.log("AFTER CLICK CARD1-AGAIN (+2s):", JSON.stringify(await state(), null, 2));
await sleep(6000);
console.log("AFTER CLICK CARD1-AGAIN (+8s):", JSON.stringify(await state(), null, 2));

console.log("ERRORS:", JSON.stringify(errors.slice(0, 10), null, 2));
await fetch("http://127.0.0.1:" + CDP_PORT + "/json/close/" + created.id);
console.log("DONE");
