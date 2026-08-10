const BASE = "http://127.0.0.1:8787";
const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "吕青山", password: "lqs1230." }) });
const cookie = r.headers.get("set-cookie").split(";")[0];
const H = { cookie, "content-type": "application/json" };
const platformId = "2605315603630915736";
const list = await fetch(BASE + "/api/knowledge-cards?platformId=" + platformId + "&page=1&pageSize=100", { headers: H }).then(r2 => r2.json());
const cards = (list.items || []).slice(10, 30).map(c => c.cardId);
console.log("target cards:", cards.length);
async function one(cardId, label) {
  const t0 = Date.now();
  try {
    const resp = await fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + cardId, { headers: H });
    const text = await resp.text();
    console.log(label, (Date.now() - t0) + "ms", "bytes=" + text.length, "ok=" + (text.includes('"ok":true')), "cached=" + text.includes('"cached":true'));
  } catch (e) { console.log(label, (Date.now() - t0) + "ms ERR", e.message); }
}
// 6 并发（模拟 prefetchMysqlCurrentPage concurrency=6）
await Promise.all(cards.slice(0, 6).map((c, i) => one(c, "detail" + i)));
// 再测 config-status
const t0 = Date.now();
const cr = await fetch(BASE + "/api/tanyu-config/status?platformId=" + platformId, { headers: H });
await cr.text();
console.log("config-status", (Date.now() - t0) + "ms");
// 再 6 并发
await Promise.all(cards.slice(6, 12).map((c, i) => one(c, "detail" + (i + 6))));
