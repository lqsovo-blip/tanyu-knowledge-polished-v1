const BASE = "http://127.0.0.1:8787";
const r = await fetch(BASE + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
console.log("login status:", r.status);
console.log("set-cookie:", r.headers.get("set-cookie"));
const sc = r.headers.get("set-cookie");
const cookie = sc ? sc.split(";")[0] : "";
const r2 = await fetch(BASE + "/api/knowledge-cards?platformId=2605315603630915736&page=1&pageSize=5", { headers: { cookie } });
console.log("list status:", r2.status);
console.log("list body:", (await r2.text()).slice(0, 500));
