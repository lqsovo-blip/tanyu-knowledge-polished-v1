import { readFileSync, writeFileSync } from "node:fs";

const file = "work/tanyu_polish_server.mjs";
let src = readFileSync(file, "utf8");
const newFn = readFileSync("work/patch_backend_newfn.txt", "utf8");
const sigLine = "function realtimeLiveChangesForUser(user, limit = realtimeLiveChangesDefaultLimit) {";
const sigIdx = newFn.indexOf(sigLine);
if (sigIdx < 0) { console.error("signature not found in newfn"); process.exit(1); }
const setCacheFn = newFn.slice(0, sigIdx); // setRealtimeLiveChangesCache + blank line
const newBody = newFn.slice(sigIdx + sigLine.length); // body + prune + armRealtimeCleanup

const replacements = [];

replacements.push({
  name: "constants",
  from: "const realtimeSyncIntervalMs = 10000;",
  to: `const realtimeSyncIntervalMs = 30000;
const realtimeLiveChangesCacheTtlMs = 8000;
const realtimeLiveChangesDefaultLimit = 2000;
const realtimeLiveChangesMaxLimit = 10000;
const liveChangesRetentionMs = 7 * 24 * 60 * 60 * 1000;
const liveChangesRetentionMaxRows = 5000;
const cardVersionsRetentionMs = 30 * 24 * 60 * 60 * 1000;
const cardVersionsRetentionMaxRows = 20000;
const realtimeCleanupIntervalMs = 10 * 60 * 1000;
const realtimeVacuumIntervalMs = 60 * 60 * 1000;`,
});

replacements.push({
  name: "cache vars",
  from: "const realtimeClients = new Map();",
  to: `const realtimeClients = new Map();
const realtimeLiveChangesCache = new Map();
let realtimeCleanupTimer = null;
let realtimeCleanupRunning = false;
let realtimeLastVacuumAt = 0;`,
});

replacements.push({
  name: "indexes",
  from: "    CREATE INDEX IF NOT EXISTS idx_live_changes_changed_at ON live_changes(changed_at);",
  to: `    CREATE INDEX IF NOT EXISTS idx_live_changes_changed_at ON live_changes(changed_at);
    CREATE INDEX IF NOT EXISTS idx_live_changes_platform_changed ON live_changes(platform_id, changed_at);
    CREATE INDEX IF NOT EXISTS idx_live_changes_platform_type ON live_changes(platform_id, type);`,
});

replacements.push({
  name: "recordRealtimeLiveChanges clear cache + setCache helper",
  from: `    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function realtimeLiveChangesForUser(user, limit = 5000) {`,
  to: `    db.exec("COMMIT");
    realtimeLiveChangesCache.clear();
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

` + setCacheFn + `function realtimeLiveChangesForUser(user, limit = realtimeLiveChangesDefaultLimit) {`,
});

replacements.push({
  name: "realtimeLiveChangesForUser body",
  from: `  const max = Math.max(1, Math.min(50000, Number(limit) || 5000));
  const rows = realtimeDb()
    .prepare("SELECT platform_id, card_id, type, changed_at, change_json FROM live_changes ORDER BY changed_at ASC")
    .all();
  const allowedRows = rows.filter((row) =>
    (row.type === "added" || row.type === "updated" || row.type === "deleted") &&
    userCanAccessPlatform(user, row.platform_id)
  );
  const changes = [];
  const deletedRefs = [];
  const round = { added: 0, updated: 0, deleted: 0 };
  for (const row of allowedRows) {
    if (row.type === "added") round.added += 1;
    if (row.type === "updated") round.updated += 1;
    if (row.type === "deleted") {
      round.deleted += 1;
      deletedRefs.push({
        platformId: row.platform_id,
        cardId: row.card_id,
      });
    }
    if (changes.length >= max) continue;
    try {
      const change = JSON.parse(row.change_json || "{}");
      changes.push({ ...change, changedAt: change.changedAt || row.changed_at });
    } catch {
      changes.push({
        type: row.type,
        changedAt: row.changed_at,
        card: {
          platformId: row.platform_id,
          cardId: row.card_id,
        },
      });
    }
  }
  return {
    changes,
    deletedRefs,
    round,
    totalChanges: allowedRows.length,
    truncated: allowedRows.length > changes.length,
  };
}`,
  to: newBody,
});

replacements.push({
  name: "recordKnowledgeVersions raw json",
  from: `        change.oldRawJson || "",
        change.newRawJson || "",`,
  to: `        "", // 不再保存完整原始 JSON，避免 SQLite 持续膨胀
        "",`,
});

replacements.push({
  name: "rebuild clear cache",
  from: `      db.exec("ROLLBACK");
      throw error;
    }
  }
}

function platformIdFromRealtimeChange(change) {`,
  to: `      db.exec("ROLLBACK");
      throw error;
    }
  }
  realtimeLiveChangesCache.clear();
}

function platformIdFromRealtimeChange(change) {`,
});

replacements.push({
  name: "startup cleanup",
  from: `await armScrapeSchedule({ persist: false });
await armRealtimeSync({ persist: false });
setTimeout(() => {`,
  to: `await armScrapeSchedule({ persist: false });
await armRealtimeSync({ persist: false });
armRealtimeCleanup();
setTimeout(() => {
  try {
    pruneRealtimeData({ vacuum: true });
  } catch (error) {
    console.warn("[realtime] boot prune failed:", safeErrorMessage(error));
  }
}, 20000);
setTimeout(() => {`,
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
if (!ok) {
  console.error("Patch aborted: some replacements failed.");
  process.exit(1);
}
writeFileSync(file, src, "utf8");
console.log("Patched:", file);
