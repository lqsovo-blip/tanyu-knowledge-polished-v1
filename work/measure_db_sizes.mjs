import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("work/tanyu_realtime_sync.sqlite", { readOnly: true });
const t0 = Date.now();
try {
  const rows = db.prepare("SELECT name, SUM(pgsize) AS bytes, COUNT(*) AS pages FROM dbstat GROUP BY name ORDER BY bytes DESC").all();
  console.log("dbstat in", Date.now() - t0, "ms");
  for (const r of rows) console.log(r.name, (r.bytes/1024/1024).toFixed(1), "MB", r.pages, "pages");
} catch (e) {
  console.log("dbstat error:", e.message);
}
const t1 = Date.now();
const lc = db.prepare("SELECT COUNT(*) AS n FROM live_changes").get();
console.log("live_changes count", lc.n, "in", Date.now() - t1, "ms");
db.close();
