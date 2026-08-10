const BASE = "http://127.0.0.1:8787";
const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "吕青山", password: "lqs1230." }) });
const cookie = r.headers.get("set-cookie").split(";")[0];
const H = { cookie };
const t0 = Date.now();
try {
  const resp = await fetch(BASE + "/api/realtime-sync/live-changes?limit=20000", { headers: H });
  const text = await resp.text();
  console.log("status:", resp.status, "elapsed:", (Date.now() - t0) + "ms", "bytes:", text.length);
  const j = JSON.parse(text);
  console.log("ok:", j.ok, "changes:", j.changes?.length, "deletedRefs:", j.deletedRefs?.length, "totalChanges:", j.totalChanges, "truncated:", j.truncated);
} catch (e) { console.log("ERR", e.message); }
