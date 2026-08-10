const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
const cookie = login.headers.get("set-cookie").split(";")[0];
// find cards with group conditions: scan a few platforms
const platforms = ["2605315603630915736","2605315603630915743","2605315603630915722","2605315603630915729","1901419852011174006"];
let found = 0;
for (const pid of platforms) {
  const r = await fetch(base + "/api/knowledge-cards?platformId=" + pid + "&page=1&pageSize=300", { headers: { cookie } });
  const j = await r.json();
  const its = (j.items || []).slice(0, 300);
  for (const item of its) {
    if (!item.cardId) continue;
    const dr = await fetch(base + "/api/knowledge-card/detail?platformId=" + pid + "&cardId=" + encodeURIComponent(item.cardId), { headers: { cookie } });
    const dj = await dr.json();
    const d = dj.detail || {};
    const rows = d.conditionRows || [];
    const groupRow = rows.find(row => row && row.type === "group");
    if (groupRow) {
      console.log("FOUND platform=" + pid + " card=" + (d.cardTitle || item.cardTitle) + " id=" + item.cardId);
      console.log("  groupRow text:", JSON.stringify(groupRow.text));
      console.log("  groupRow fullText:", JSON.stringify(groupRow.fullText));
      found++;
      if (found >= 3) break;
    }
  }
  if (found >= 3) break;
}
if (!found) console.log("no group condition rows found in scanned cards");