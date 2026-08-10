
const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "???", password: "lqs1230." }),
});
const cookie = login.headers.get("set-cookie").split(";")[0];
const r = await fetch(base + "/api/knowledge-card/detail?platformId=2605315603630915736&cardId=69c0b50c355c29705e8f16e5", { headers: { cookie } });
const d = await r.json();
const item = d.detail;
console.log("keys:", Object.keys(item).join(", "));
console.log("q:", JSON.stringify(item.q));
console.log("inferredIntent:", JSON.stringify(item.inferredIntent));
console.log("qaCount:", item.qaCount, "nonQaCount:", item.nonQaCount);
const pairs = item.qaPairs || [];
console.log("qaPairs len:", pairs.length);
if (pairs[0]) console.log("pair0 q:", JSON.stringify(pairs[0].q), "a:", JSON.stringify(String(pairs[0].a).slice(0,80)));
const chunks = item.nonQaChunks || [];
console.log("nonQaChunks len:", chunks.length);
if (chunks[0]) console.log("chunk0:", JSON.stringify({ chunkId: chunks[0].chunkId, chunkIndex: chunks[0].chunkIndex, rawContent: String(chunks[0].rawContent).slice(0,160) }));
