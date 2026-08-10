const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "\u5415\u9752\u5c71", password: "lqs1230." }),
});
console.log("login:", login.status);
const cookie = login.headers.get("set-cookie").split(";")[0];
const r = await fetch(base + "/api/knowledge-card/detail?platformId=2605315603630915736&cardId=69c0b50c355c29705e8f16e5", { headers: { cookie } });
const d = await r.json();
const item = d.detail;
console.log("q:", JSON.stringify(item.q));
console.log("inferredIntent:", JSON.stringify(item.inferredIntent));
console.log("cardTitle:", JSON.stringify(item.cardTitle));
console.log("qaCount:", item.qaCount, "nonQaCount:", item.nonQaCount);
const pairs = item.qaPairs || [];
console.log("qaPairs len:", pairs.length);
if (pairs[0]) console.log("pair0 q:", JSON.stringify(pairs[0].q));
const chunks = item.nonQaChunks || [];
console.log("nonQaChunks len:", chunks.length);
if (chunks[0]) console.log("chunk0 raw:", JSON.stringify(String(chunks[0].rawContent).slice(0,200)));
if (chunks[0]) console.log("chunk0 chunkNo:", JSON.stringify(chunks[0].chunkNo));