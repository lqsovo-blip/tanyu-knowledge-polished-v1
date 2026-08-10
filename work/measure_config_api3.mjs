const BASE = "http://127.0.0.1:8787";
async function login() {
  const r = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
  });
  const sc = r.headers.get("set-cookie");
  return sc ? sc.split(";")[0] : "";
}
async function timed(label, fn) {
  const t0 = Date.now();
  try { const v = await fn(); console.log(label, (Date.now() - t0) + "ms", JSON.stringify(v).slice(0, 240)); }
  catch (e) { console.log(label, (Date.now() - t0) + "ms ERROR", e.message); }
}
const cookie = await login();
const H = { cookie, "content-type": "application/json" };
const platformId = "2605315603630915736";
const cardId = "69d759c587dfc92951e5e1d1";
await timed("list", () => fetch(BASE + "/api/knowledge-cards?platformId=" + platformId + "&page=1&pageSize=5", { headers: H }).then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached, total: j.total })));
await timed("detail1(first)", () => fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + cardId, { headers: H }).then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached, chunkCount: j.detail?.chunkCount, qaCount: j.detail?.qaCount, nonQaCount: j.detail?.nonQaCount })));
await timed("detail2(cache)", () => fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + cardId, { headers: H }).then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached })));
await timed("config-status", () => fetch(BASE + "/api/tanyu-config/status?platformId=" + platformId, { headers: H }).then(r => r.json()).then(j => ({ ok: j.ok, hasConfigCookie: j.config?.hasConfigCookie })));
const list = await fetch(BASE + "/api/knowledge-cards?platformId=" + platformId + "&page=1&pageSize=8", { headers: H }).then(r => r.json());
for (const c of (list.items || []).slice(0, 6)) {
  await timed("detail[" + (c.cardId || "").slice(0, 8) + "]", () => fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + c.cardId, { headers: H }).then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached, chunkCount: j.detail?.chunkCount })));
}
