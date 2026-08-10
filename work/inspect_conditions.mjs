const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
const cookie = login.headers.get("set-cookie").split(";")[0];
// list cards to find one with conditions
const list = await fetch(base + "/api/knowledge-cards?platformId=2605315603630915736", { headers: { cookie } });
const lj = await list.json();
console.log("list ok:", lj.ok, "items:", (lj.items || lj.cards || []).length);
const items = lj.items || lj.cards || [];
let tested = 0;
for (const item of items.slice(0, 40)) {
  const r = await fetch(base + "/api/knowledge-card/detail?platformId=2605315603630915736&cardId=" + encodeURIComponent(item.cardId || item.id), { headers: { cookie } });
  const j = await r.json();
  const d = j.detail || {};
  const cond = d.includeCondition || d.excludeCondition || d.conditionRows;
  if (cond && JSON.stringify(cond).length > 4) {
    console.log("card:", item.cardTitle || item.title, "cardId:", item.cardId || item.id);
    console.log("includeCondition:", JSON.stringify(d.includeCondition || null).slice(0, 1200));
    console.log("excludeCondition:", JSON.stringify(d.excludeCondition || null).slice(0, 800));
    console.log("conditionRows:", JSON.stringify((d.conditionRows || []).slice(0, 4)).slice(0, 1200));
    tested++;
    if (tested >= 3) break;
  }
}
if (!tested) console.log("no condition rows found in first 40 cards");