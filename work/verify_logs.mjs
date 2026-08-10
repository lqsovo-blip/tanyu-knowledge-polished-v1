const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
const cookie = login.headers.get("set-cookie").split(";")[0];
const op = await fetch(base + "/api/operation-logs?page=1", { headers: { cookie } });
const oj = await op.json();
console.log("operation-logs ok:", oj.ok, "total:", oj.total);
const sources = {};
for (const l of oj.logs || []) sources[l.source] = (sources[l.source] || 0) + 1;
console.log("op log sources:", JSON.stringify(sources), "total pages:", oj.totalPages);
const sync = await fetch(base + "/api/sync-logs?source=realtime&page=1", { headers: { cookie } });
const sj = await sync.json();
console.log("sync-logs ok:", sj.ok, "total:", sj.total);
const ssources = {};
for (const l of sj.logs || []) ssources[l.source] = (ssources[l.source] || 0) + 1;
console.log("sync log sources:", JSON.stringify(ssources), "sample:", JSON.stringify((sj.logs||[])[0] ? {at: sj.logs[0].at, actionLabel: sj.logs[0].actionLabel, source: sj.logs[0].source} : null));