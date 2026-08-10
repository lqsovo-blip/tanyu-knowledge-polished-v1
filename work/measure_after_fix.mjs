const BASE = "http://127.0.0.1:8787";
let cookie = "";
async function login() {
  const r = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
  });
  const setCookies = r.headers.getSetCookie ? r.headers.getSetCookie() : [];
  const sc = setCookies.find((c) => c.startsWith("tanyu_local_session="));
  if (sc) cookie = sc.split(";")[0];
  const j = await r.json();
  console.log("login:", r.status, j.ok ? "ok" : JSON.stringify(j).slice(0, 200));
}
async function call(path, { concurrent = false } = {}) {
  const t0 = Date.now();
  const r = await fetch(BASE + path, { headers: { cookie } });
  const buf = await r.arrayBuffer();
  const ms = Date.now() - t0;
  let info = "";
  try {
    const j = JSON.parse(Buffer.from(buf).toString("utf8"));
    info = JSON.stringify({
      ok: j.ok,
      changes: Array.isArray(j.changes) ? j.changes.length : undefined,
      deletedRefs: Array.isArray(j.deletedRefs) ? j.deletedRefs.length : undefined,
      totalChanges: j.totalChanges,
      truncated: j.truncated,
      round: j.round,
      config: j.config ? { hasConfigCookie: j.config.hasConfigCookie } : undefined,
      detail: j.detail ? { cardId: j.detail.cardId, chunks: (j.detail.chunks || []).length } : undefined,
      count: j.count,
      items: Array.isArray(j.items) ? j.items.length : undefined,
    });
  } catch { info = "non-json"; }
  return { path, ms, bytes: buf.byteLength, status: r.status, info };
}
await login();
console.log("== sequential ==");
console.log(await call("/api/health"));
console.log(await call("/api/realtime-sync/live-changes?limit=2000"));
console.log(await call("/api/realtime-sync/live-changes?limit=2000")); // cached
console.log(await call("/api/tanyu-config/status?platformId=2605315603630915736"));
const list = await call("/api/knowledge-cards?platformId=2605315603630915736&page=1&pageSize=5&sortBy=updatedAt&sortOrder=desc");
console.log(list);
let cardId = "";
if (list.info && list.info.items) {
  try {
    const r = await fetch(BASE + "/api/knowledge-cards?platformId=2605315603630915736&page=1&pageSize=5&sortBy=updatedAt&sortOrder=desc", { headers: { cookie } });
    const j = await r.json();
    cardId = (j.items && j.items[0]?.cardId) || "";
  } catch {}
}
if (cardId) console.log(await call("/api/knowledge-card/detail?platformId=2605315603630915736&cardId=" + encodeURIComponent(cardId)));
else console.log("no cardId found for detail test");
console.log("== concurrent health during live-changes ==");
const t0 = Date.now();
const [lc, h1, h2] = await Promise.all([
  call("/api/realtime-sync/live-changes?limit=2000&nc=" + Math.random()),
  call("/api/health"),
  call("/api/health"),
]);
console.log("live-changes:", lc.ms, "ms,", (lc.bytes / 1024 / 1024).toFixed(2), "MB");
console.log("health1:", h1.ms, "ms", h1.status, "| health2:", h2.ms, "ms", h2.status);
console.log("all done in", Date.now() - t0, "ms");
