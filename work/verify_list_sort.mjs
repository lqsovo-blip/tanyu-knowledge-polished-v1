const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
console.log("login status:", login.status);
const setCookie = login.headers.get("set-cookie") || "";
const cookie = setCookie.split(";")[0];
console.log("cookie:", cookie ? "ok" : "none");
const list = await fetch(base + "/api/knowledge-cards?page=1&pageSize=20", { headers: { cookie } });
const lj = await list.json();
console.log("list ok:", lj.ok, "items:", (lj.items || []).length, "total:", lj.total);
const items = lj.items || [];
console.log("first 8:", items.slice(0, 8).map(i => i.cardType + ":" + i.cardTitle + "@" + i.lastUpdatedAt));
const platforms = ["2605315603630915736","2605315603630915743","2605315603630915722","2605315603630915729","1901419852011174006"];
for (const pid of platforms) {
  const r = await fetch(base + "/api/knowledge-cards?platformId=" + pid + "&page=1&pageSize=50", { headers: { cookie } });
  const j = await r.json();
  const its = j.items || [];
  const firstShopIdx = its.findIndex(i => i.cardType !== "SHOP");
  const orderOk = firstShopIdx === -1 || its.slice(0, firstShopIdx).every(i => i.cardType === "SHOP");
  const shopTimes = its.filter(i => i.cardType === "SHOP").map(i => i.lastUpdatedAt);
  const sortedOk = shopTimes.every((t, idx) => idx === 0 || (t || "") <= (shopTimes[idx-1] || ""));
  console.log("platform " + pid + " (" + (its[0]?.platformLabel || "?") + ") items=" + its.length + " SHOP-first=" + orderOk + " shopSortedDesc=" + sortedOk);
  console.log("   types:", its.slice(0,6).map(i=>i.cardType+":"+(i.lastUpdatedAt||"")).join(" | "));
}