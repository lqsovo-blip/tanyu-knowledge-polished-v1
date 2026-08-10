const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
console.log("login:", login.status);
const cookie = login.headers.get("set-cookie").split(";")[0];
const page = await fetch(base + "/", { headers: { cookie } });
const html = await page.text();
console.log("page status:", page.status, "len:", html.length);
for (const s of ["buyerConsultFromChunk", "首条 A 当前回复", "原文摘要", "fetchIntentForChunk", "知识卡片（", "话术生成器", "需要判断逻辑", "直接回复（不需要判断逻辑）"]) {
  console.log(s, "=>", html.includes(s));
}