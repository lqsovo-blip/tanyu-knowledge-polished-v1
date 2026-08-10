const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
const cookie = login.headers.get("set-cookie").split(";")[0];
const r = await fetch(base + "/api/knowledge-cards?platformId=2605315603630915736&page=1&pageSize=300", { headers: { cookie } });
const j = await r.json();
const its = (j.items || []).slice(0, 300);
let found = 0;
for (const item of its) {
  if (!item.cardId) continue;
  const dr = await fetch(base + "/api/knowledge-card/detail?platformId=2605315603630915736&cardId=" + encodeURIComponent(item.cardId), { headers: { cookie } });
  const dj = await dr.json();
  const d = dj.detail || {};
  const rows = d.conditionRows || [];
  const groupRow = rows.find(row => row && row.type === "group");
  if (groupRow) {
    console.log("FOUND card=" + (d.cardTitle || item.cardTitle) + " id=" + item.cardId);
    console.log("  groupRow text:", JSON.stringify(groupRow.text));
    console.log("  groupRow fullText:", JSON.stringify(groupRow.fullText));
    found++;
    if (found >= 2) break;
  }
}
if (!found) console.log("no group condition rows found");