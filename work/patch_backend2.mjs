import { readFileSync, writeFileSync } from "node:fs";

const file = "work/tanyu_polish_server.mjs";
let src = readFileSync(file, "utf8");
const replacements = [];

// 1) 启动时只做快速清理，不做 VACUUM（避免阻塞事件循环）
replacements.push({
  name: "boot prune no vacuum",
  from: `    pruneRealtimeData({ vacuum: true });`,
  to: `    pruneRealtimeData();`,
});

// 2) live_changes 保留最新 N 条：改为基于 changed_at 的 OFFSET 快速删除
replacements.push({
  name: "live_changes fast overflow delete",
  from: `    deleted.liveChanges += Number(db.prepare(
      "DELETE FROM live_changes WHERE rowid IN (SELECT rowid FROM live_changes ORDER BY changed_at ASC LIMIT ?)",
    ).run(liveOverflow).changes || 0);`,
  to: `    deleted.liveChanges += Number(db.prepare(
      "DELETE FROM live_changes WHERE changed_at < (SELECT changed_at FROM live_changes ORDER BY changed_at DESC LIMIT 1 OFFSET ?)",
    ).run(liveChangesRetentionMaxRows - 1).changes || 0);`,
});

// 3) card_versions 保留最新 N 条：改为基于 id 的 OFFSET 快速删除
replacements.push({
  name: "card_versions fast overflow delete",
  from: `    deleted.cardVersions += Number(db.prepare(
      "DELETE FROM card_versions WHERE id NOT IN (SELECT id FROM card_versions ORDER BY id DESC LIMIT ?)",
    ).run(cardVersionsRetentionMaxRows).changes || 0);`,
  to: `    deleted.cardVersions += Number(db.prepare(
      "DELETE FROM card_versions WHERE id < (SELECT id FROM card_versions ORDER BY id DESC LIMIT 1 OFFSET ?)",
    ).run(cardVersionsRetentionMaxRows - 1).changes || 0);`,
});

// 4) card_versions created_at 索引
replacements.push({
  name: "card_versions created_at index",
  from: "    CREATE INDEX IF NOT EXISTS idx_card_versions_chunk ON card_versions(platform_id, card_id, chunk_id);",
  to: `    CREATE INDEX IF NOT EXISTS idx_card_versions_chunk ON card_versions(platform_id, card_id, chunk_id);
    CREATE INDEX IF NOT EXISTS idx_card_versions_created_at ON card_versions(created_at);`,
});

let ok = true;
for (const r of replacements) {
  const count = src.split(r.from).length - 1;
  if (count !== 1) {
    console.error((count === 0 ? "NOT FOUND" : "MULTIPLE MATCHES (" + count + ")") + ":", r.name);
    ok = false;
    continue;
  }
  src = src.split(r.from).join(r.to);
  console.log("OK:", r.name);
}
if (!ok) { console.error("Patch aborted"); process.exit(1); }
writeFileSync(file, src, "utf8");
console.log("Patched:", file);
