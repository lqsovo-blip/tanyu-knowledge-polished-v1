const BASE = "http://127.0.0.1:8787";
async function login() {
  const r = await fetch(BASE + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
  });
  const sc = r.headers.get("set-cookie");
  const cookie = sc ? sc.split(";")[0] : "";
  const j = await r.json();
  return { cookie, ok: j.ok };
}
async function timed(label, fn) {
  const t0 = Date.now();
  try { const v = await fn(); console.log(label, (Date.now() - t0) + "ms", JSON.stringify(v).slice(0, 300)); }
  catch (e) { console.log(label, (Date.now() - t0) + "ms ERROR", e.message); }
}
const { cookie } = await login();
console.log("cookie:", cookie ? "OK" : "NONE");
const h = { cookie, "content-type": "application/json" };
const platformId = "2605315603630915736"; // 天猫1
const cardId = "69d759c587dfc92951e5e1d1"; // 用户提到的知识ID
// 1) 列表
await timed("list  ", () => fetch(BASE + "/api/knowledge-cards?platformId=" + platformId + "&page=1&pageSize=5").then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached, total: j.totals })));
// 2) 详情 首次（未命中缓存）
await timed("detail1(first)", () => fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + cardId).then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached, chunkCount: j.detail?.chunkCount, qaCount: j.detail?.qaCount, nonQaCount: j.detail?.nonQaCount })));
// 3) 详情 第二次（命中缓存）
await timed("detail2(cache)", () => fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + cardId).then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached })));
// 4) 配置状态
await timed("config-status", () => fetch(BASE + "/api/tanyu-config/status?platformId=" + platformId).then(r => r.json()).then(j => ({ ok: j.ok, hasConfigCookie: j.config?.hasConfigCookie })));
// 5) 随机再测另一张卡详情首查
const list = await fetch(BASE + "/api/knowledge-cards?platformId=" + platformId + "&page=1&pageSize=10").then(r => r.json());
const cards = (list.items || []).slice(0, 5);
for (const c of cards) {
  await timed("detail[" + (c.cardId||"").slice(0,8) + "]", () => fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + c.cardId).then(r => r.json()).then(j => ({ ok: j.ok, cached: j.cached, chunkCount: j.detail?.chunkCount })));
}
