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
await sleep(3500);

// login as admin (unicode escapes for 吕青山)
const loginStatus = await ev(cdp, `(async () => { const r = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: '\u5415\u9752\u5c71', password: 'lqs1230.' }) }); return r.status; })()`);
console.log("login status:", loginStatus);
await sleep(1500);

const checks = await ev(cdp, `(async () => {
  const out = {};
  out.hasManualBtn = !!document.getElementById('openManualReconcileBtn');
  out.hasManualModal = !!document.getElementById('manualReconcileModal');
  out.hasSystemManualLine = !!document.getElementById('systemManualDetail');
  out.mysqlBtnText = document.getElementById('mysqlStatusBtn') ? document.getElementById('mysqlStatusBtn').textContent : null;
  out.mysqlBtnClass = document.getElementById('mysqlStatusBtn') ? document.getElementById('mysqlStatusBtn').className : null;
  out.hasMonitorTimer = (typeof systemStatusMonitorTimer !== 'undefined');
  out.openRealtimeBtnText = document.getElementById('openRealtimeBtn') ? document.getElementById('openRealtimeBtn').textContent : null;
  out.hasRealtimeModal = !!document.getElementById('realtimeModal');
  out.currentUser = document.getElementById('currentUserLabel') ? document.getElementById('currentUserLabel').textContent : null;
  out.adminPanelVisible = !!document.getElementById('adminPanelBtn') && !document.getElementById('adminPanelBtn').hidden;
  return out;
})()`);
console.log("checks:", JSON.stringify(checks, null, 2));

// open admin users modal and check table renders (without changing any permission)
const adminCheck = await ev(cdp, `(async () => {
  const out = {};
  const openBtn = document.getElementById('openAdminUsersWindowBtn');
  if (openBtn) { openBtn.click(); await new Promise(r => setTimeout(r, 1200)); }
  const modal = document.getElementById('adminUsersModal');
  out.modalOpen = modal ? !modal.hidden : false;
  const rows = document.querySelectorAll('#adminUsersTableBody tr').length;
  out.userRows = rows;
  const search = document.getElementById('adminUserSearchInput');
  if (search) {
    search.value = 'abc';
    search.dispatchEvent(new Event('input'));
    await new Promise(r => setTimeout(r, 400));
    out.afterSearchRows = document.querySelectorAll('#adminUsersTableBody tr').length;
    search.value = '';
    search.dispatchEvent(new Event('input'));
    await new Promise(r => setTimeout(r, 400));
    out.afterClearRows = document.querySelectorAll('#adminUsersTableBody tr').length;
  }
  // close modal
  const close = document.getElementById('closeAdminUsersBtn');
  if (close) close.click();
  return out;
})()`);
console.log("admin modal check:", JSON.stringify(adminCheck, null, 2));

// wait a bit more, then check status monitor timer has fired at least once (button text should be 正常)
await sleep(2000);
const finalBtn = await ev(cdp, `document.getElementById('mysqlStatusBtn') ? document.getElementById('mysqlStatusBtn').textContent : null`);
console.log("final mysqlStatusBtn text:", finalBtn);

console.log("JS ERRORS:", errors.length ? errors : "none");
await cdp.send("Page.close").catch(() => {});