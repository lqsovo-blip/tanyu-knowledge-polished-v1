import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("F:/codex/https-agent-tanyuai-com-v2-agent/work/tanyu_realtime_sync.sqlite", { readOnly: true });
const t0 = Date.now();
const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
console.log("tables:", tables.map(t => t.name).join(", "), "(", (Date.now() - t0) + "ms )");
for (const t of ["live_changes", "sync_logs", "card_versions", "cards"]) {
  try {
    const t1 = Date.now();
    const row = db.prepare("SELECT COUNT(*) AS c FROM " + t).get();
    console.log(t, "count:", row.c, (Date.now() - t1) + "ms");
  } catch (e) { console.log(t, "ERR", e.message); }
}
db.close();
