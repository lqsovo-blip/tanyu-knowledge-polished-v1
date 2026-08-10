import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";

const dbPath = "work/tanyu_realtime_sync.sqlite";
const sizeMB = () => (statSync(dbPath).size / 1024 / 1024).toFixed(1);
console.log("DB size before:", sizeMB(), "MB");
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout = 30000");

const t0 = Date.now();
// ensure indexes
db.exec(`
  CREATE INDEX IF NOT EXISTS idx_live_changes_changed_at ON live_changes(changed_at);
  CREATE INDEX IF NOT EXISTS idx_live_changes_platform_changed ON live_changes(platform_id, changed_at);
  CREATE INDEX IF NOT EXISTS idx_live_changes_platform_type ON live_changes(platform_id, type);
  CREATE INDEX IF NOT EXISTS idx_card_versions_created_at ON card_versions(created_at);
`);

const liveCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
let r = db.prepare("DELETE FROM live_changes WHERE changed_at < ?").run(liveCutoff);
console.log("live_changes older than 7d deleted:", r.changes, "elapsed", Date.now() - t0, "ms");

r = db.prepare(`
  DELETE FROM live_changes
  WHERE changed_at < (SELECT changed_at FROM live_changes ORDER BY changed_at DESC LIMIT 1 OFFSET 4999)
`).run();
console.log("live_changes beyond newest 5000 deleted:", r.changes, "elapsed", Date.now() - t0, "ms");

const versionsCutoff = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
r = db.prepare("DELETE FROM card_versions WHERE created_at < ?").run(versionsCutoff);
console.log("card_versions older than 30d deleted:", r.changes, "elapsed", Date.now() - t0, "ms");

r = db.prepare(`
  DELETE FROM card_versions
  WHERE id < (SELECT id FROM card_versions ORDER BY id DESC LIMIT 1 OFFSET 19999)
`).run();
console.log("card_versions beyond newest 20000 deleted:", r.changes, "elapsed", Date.now() - t0, "ms");

const counts = db.prepare(`
  SELECT
    (SELECT COUNT(*) FROM live_changes) AS live_changes,
    (SELECT COUNT(*) FROM card_versions) AS card_versions,
    (SELECT COUNT(*) FROM cards) AS cards,
    (SELECT COUNT(*) FROM sync_logs) AS sync_logs
`).get();
console.log("counts after delete:", counts, "elapsed", Date.now() - t0, "ms");

console.log("VACUUM start...");
const tv = Date.now();
db.exec("VACUUM");
console.log("VACUUM done in", Date.now() - tv, "ms");
db.close();
console.log("DB size after:", sizeMB(), "MB");
