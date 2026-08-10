const BASE = "http://127.0.0.1:8787";
const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "吕青山", password: "lqs1230." }) });
const cookie = r.headers.get("set-cookie").split(";")[0];
const H = { cookie };
const platformId = "2605315603630915736";
const cardId = "69d759c587dfc92951e5e1d1";
const t0 = Date.now();
const res = await fetch(BASE + "/api/knowledge-card/detail?platformId=" + platformId + "&cardId=" + cardId, { headers: H });
const buf = await res.arrayBuffer();
console.log("status:", res.status, "size:", buf.byteLength, "bytes, time:", (Date.now() - t0) + "ms, cached:", res.headers.get("x-cache") || "?");
const j = JSON.parse(Buffer.from(buf).toString("utf8"));
console.log("ok:", j.ok, "cached:", j.cached, "chunkCount:", j.detail?.chunkCount, "qaCount:", j.detail?.qaCount);
const json = JSON.stringify(j);
console.log("json string length:", json.length);
// 各 chunk rawContent 大小
const chunks = j.detail?.chunks || [];
let totalRaw = 0; let max = 0; let maxIdx = -1;
chunks.forEach((c, i) => { const len = (c.rawContent || "").length; totalRaw += len; if (len > max) { max = len; maxIdx = i; } });
console.log("chunks:", chunks.length, "totalRawChars:", totalRaw, "maxRaw:", max, "at index", maxIdx);
// 对比 list 响应大小
const l0 = Date.now();
const lr = await fetch(BASE + "/api/knowledge-cards?platformId=" + platformId + "&page=1&pageSize=200", { headers: H });
const lbuf = await lr.arrayBuffer();
console.log("list size:", lbuf.byteLength, "bytes, time:", (Date.now() - l0) + "ms");
