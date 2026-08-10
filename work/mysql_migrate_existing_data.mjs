import path from "node:path";
import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import {
  closeMysqlPool,
  ensureMysqlSchema,
  mysqlPool,
  mysqlStatus,
  refreshKnowledgeListCacheToMysql,
  refreshKnowledgePlatformStatsToMysql,
  saveCookiePresetsToMysql,
  saveModelConfigToMysql,
  upsertKnowledgeCardsToMysql,
  upsertKnowledgeChunksToMysql,
  upsertPlatforms,
  upsertUsersToMysql,
} from "./mysql_db.mjs";

const root = process.cwd();
const knownPlatformLabels = {
  "2605315603630915736": "天猫1",
  "2605315603630915743": "天猫2",
  "2605315603630915722": "抖音",
  "2605315603630915729": "京东",
  "1901419852011174006": "拼多多",
};
const defaultSources = [
  { platformId: "2605315603630915736", platformLabel: "天猫1", file: "outputs/tanyu_knowledge_qa_items.json" },
  { platformId: "2605315603630915743", platformLabel: "天猫2", file: "outputs/tanyu_knowledge_platform_2605315603630915743_qa_items.json" },
  { platformId: "2605315603630915722", platformLabel: "抖音", file: "outputs/tanyu_knowledge_platform_2605315603630915722_qa_items.json" },
  { platformId: "2605315603630915729", platformLabel: "京东", file: "outputs/tanyu_knowledge_platform_2605315603630915729_qa_items.json" },
  { platformId: "1901419852011174006", platformLabel: "拼多多", file: "outputs/tanyu_knowledge_platform_1901419852011174006_qa_items.json" },
];

await ensureMysqlSchema();
await upsertPlatforms(Object.entries(knownPlatformLabels).map(([platformId, label], index) => ({
  platformId,
  label,
  sortOrder: index + 1,
})));

// --- Bulk-migration optimizations -------------------------------------------
// The FULLTEXT indexes on knowledge_cards / knowledge_chunks are not used by
// any query (only knowledge_card_list_cache.ft_list_search is used by MATCH).
// Dropping them during bulk load speeds up inserts dramatically; they are
// re-added at the end. The list cache index is dropped for the rebuild too.
const migrationDb = await mysqlPool();
const dropIndexQuietly = async (sql) => {
  try {
    await migrationDb.query(sql);
    console.log("Dropped index:", sql);
  } catch (error) {
    console.log("Skip drop index:", sql, error?.code || error?.message || "");
  }
};
await dropIndexQuietly("ALTER TABLE knowledge_cards DROP INDEX ft_cards_search");
await dropIndexQuietly("ALTER TABLE knowledge_chunks DROP INDEX ft_chunks_search");
await dropIndexQuietly("ALTER TABLE knowledge_card_list_cache DROP INDEX ft_list_search");
await migrationDb.query("TRUNCATE TABLE knowledge_cards");
console.log("Truncated knowledge_cards for fresh migration");

await migrateSmallJsonFiles();
await migrateRealtimeSqliteCards();
await migrateQaItemFiles();
await migrateRealtimeLogs();
await migrateOperationLogs();

// --- Rebuild derived tables (list cache + platform stats) --------------------
console.log("Rebuilding knowledge_card_list_cache ...");
await refreshKnowledgeListCacheToMysql();
console.log("Rebuilding knowledge_card_list_cache ... done");

const addIndexQuietly = async (sql) => {
  try {
    await migrationDb.query(sql);
    console.log("Re-added index:", sql);
  } catch (error) {
    console.log("Skip re-add index:", sql, error?.code || error?.message || "");
  }
};
await addIndexQuietly("ALTER TABLE knowledge_card_list_cache ADD FULLTEXT INDEX ft_list_search (card_title, search_text, q_text, a_text, preview_text)");

console.log("Refreshing knowledge_platform_stats ...");
await refreshKnowledgePlatformStatsToMysql();
console.log("Refreshing knowledge_platform_stats ... done");

await addIndexQuietly("ALTER TABLE knowledge_cards ADD FULLTEXT INDEX ft_cards_search (card_title, search_text)");
await addIndexQuietly("ALTER TABLE knowledge_chunks ADD FULLTEXT INDEX ft_chunks_search (q_text, a_text, raw_content)");

console.log("MySQL migration complete:");
console.log(JSON.stringify(await mysqlStatus(), null, 2));
await closeMysqlPool();

async function migrateSmallJsonFiles() {
  const cookieData = await readJson("work/tanyu_cookie_presets.local.json", { presets: [] });
  const usersData = await readJson("work/tanyu_users.local.json", { users: [] });
  const modelConfig = await readJson("work/tanyu_model_config.local.json", null);
  const cookieCount = await saveCookiePresetsToMysql(cookieData.presets || []);
  const userCount = await upsertUsersToMysql(usersData.users || []);
  const modelCount = modelConfig ? await saveModelConfigToMysql(modelConfig) : 0;
  console.log(`Migrated small config: cookies=${cookieCount}, users=${userCount}, model=${modelCount}`);
}

async function migrateRealtimeSqliteCards() {
  const sqlitePath = path.join(root, "work", "tanyu_realtime_sync.sqlite");
  const db = new DatabaseSync(sqlitePath);
  const total = Number(db.prepare("SELECT COUNT(*) AS count FROM cards").get().count || 0);
  const batchSize = 1000;
  let migrated = 0;
  for (let offset = 0; offset < total; offset += batchSize) {
    const rows = db.prepare(`
      SELECT platform_id, card_id, title, updated_at, version, hash, deleted,
             first_seen_at, last_seen_at, scan_id, raw_json
      FROM cards
      ORDER BY platform_id, card_id
      LIMIT ? OFFSET ?
    `).all(batchSize, offset);
    const cards = rows.map(cardFromSqliteRow).filter(Boolean);
    if (cards.length) await upsertKnowledgeCardsToMysql(cards);
    migrated += rows.length;
    if (migrated % 5000 === 0 || migrated >= total) {
      console.log(`Migrated cards ${migrated}/${total}`);
    }
  }
}

async function migrateQaItemFiles() {
  const sources = await qaSources();
  let totalChunks = 0;
  for (const source of sources) {
    const fullPath = path.join(root, source.file);
    const payload = await readJson(source.file, { items: [] }).catch(() => ({ items: [] }));
    const items = Array.isArray(payload) ? payload : (payload.items || []);
    const chunks = [];
    const cards = [];
    for (const item of items) {
      const platformId = String(item.platformId || source.platformId || "").trim();
      const cardId = String(item.cardId || "").trim();
      if (!platformId || !cardId) continue;
      chunks.push({
        platformId,
        cardId,
        chunkId: item.chunkId || `${cardId}:${item.chunkIndex || 0}`,
        chunkIndex: item.chunkIndex || 0,
        cardTitle: item.cardTitle || "",
        rawContent: item.rawContent || "",
        q: item.q || "",
        a: item.a || "",
      });
      cards.push({
        platformId,
        platformLabel: item.platformLabel || source.platformLabel || knownPlatformLabels[platformId] || "",
        cardId,
        cardTitle: item.cardTitle || "",
        cardType: item.cardType || "",
        ifOpen: Boolean(item.ifOpen),
        ifBelievable: Boolean(item.ifBelievable),
        labels: Array.isArray(item.labels) ? item.labels : [],
        lastUpdatedAt: item.lastUpdatedAt || "",
        hash: hashFallback(item.rawContent || item.q || item.a || cardId),
        deleted: false,
        firstSeenAt: new Date().toISOString(),
        lastSeenAt: new Date().toISOString(),
        sortAt: parseDateLike(item.lastUpdatedAt) || new Date().toISOString(),
        searchText: [item.cardTitle, item.q, item.a, item.rawContent].filter(Boolean).join("\n"),
        raw: {
          id: cardId,
          title: item.cardTitle || "",
          type: item.cardType || "",
          ifOpen: Boolean(item.ifOpen),
          ifBelievable: Boolean(item.ifBelievable),
          labels: Array.isArray(item.labels) ? item.labels : [],
          lastUpdatedAt: item.lastUpdatedAt || "",
        },
      });
      if (chunks.length >= 500) {
        await upsertKnowledgeChunksToMysql(chunks.splice(0));
      }
      if (cards.length >= 500) {
        await upsertKnowledgeCardsToMysql(cards.splice(0));
      }
    }
    if (chunks.length) await upsertKnowledgeChunksToMysql(chunks);
    if (cards.length) await upsertKnowledgeCardsToMysql(cards);
    totalChunks += items.length;
    console.log(`Migrated QA items from ${path.basename(fullPath)}: ${items.length}`);
  }
  console.log(`Migrated QA chunks total=${totalChunks}`);
}

async function migrateRealtimeLogs() {
  const sqlitePath = path.join(root, "work", "tanyu_realtime_sync.sqlite");
  const db = new DatabaseSync(sqlitePath);
  const mysql = await mysqlPool();
  const syncRows = db.prepare(`
    SELECT id, created_at, source, added_count, updated_count, deleted_count, items_json
    FROM sync_logs
    ORDER BY id
  `).all();
  if (syncRows.length) {
    await mysql.query(`
      INSERT IGNORE INTO sync_logs
        (id, created_at, source, added_count, updated_count, deleted_count, items_json)
      VALUES ?
    `, [syncRows.map((row) => [
      Number(row.id),
      mysqlDate(row.created_at),
      row.source || "realtime",
      Number(row.added_count || 0),
      Number(row.updated_count || 0),
      Number(row.deleted_count || 0),
      row.items_json || "[]",
    ])]);
  }
  console.log(`Migrated sync logs=${syncRows.length}`);
}

async function migrateOperationLogs() {
  const data = await readJson("work/tanyu_operation_logs.local.json", { logs: [] }).catch(() => ({ logs: [] }));
  const logs = Array.isArray(data) ? data : (data.logs || []);
  if (!logs.length) {
    console.log("Migrated operation logs=0");
    return;
  }
  const mysql = await mysqlPool();
  let migrated = 0;
  for (let i = 0; i < logs.length; i += 500) {
    const batch = logs.slice(i, i + 500);
    await mysql.query(`
      INSERT INTO operation_logs
        (created_at, user_id, user_name, action, platform_id, platform_label, card_id,
         card_title, before_text, after_text, detail_json)
      VALUES ?
    `, [batch.map((log) => [
      mysqlDate(log.createdAt || log.created_at || new Date().toISOString()),
      log.userId || log.user_id || log.realName || "",
      log.userName || log.user_name || log.name || log.realName || "",
      log.action || log.type || "",
      log.platformId || log.platform_id || "",
      log.platformLabel || log.platform_label || "",
      log.cardId || log.card_id || "",
      log.cardTitle || log.card_title || "",
      log.beforeText || log.before || log.beforePreview || "",
      log.afterText || log.after || log.afterPreview || "",
      JSON.stringify(log),
    ])]);
    migrated += batch.length;
  }
  console.log(`Migrated operation logs=${migrated}`);
}

async function qaSources() {
  const manifest = await readJson("outputs/tanyu_platform_sources.json", null).catch(() => null);
  if (!manifest) return defaultSources;
  const rows = Array.isArray(manifest) ? manifest : (manifest.sources || manifest.platforms || []);
  const normalized = rows.map((row) => ({
    platformId: row.platformId,
    platformLabel: row.platformLabel || row.label || knownPlatformLabels[row.platformId] || "",
    file: row.file || row.qaFile || row.qaItemsFile,
  })).filter((row) => row.platformId && row.file);
  return normalized.length ? normalized : defaultSources;
}

async function readJson(relativePath, fallback) {
  try {
    const text = await readFile(path.join(root, relativePath), "utf8");
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    if (fallback !== undefined) return fallback;
    throw error;
  }
}

function cardFromSqliteRow(row) {
  let raw = {};
  try {
    raw = JSON.parse(row.raw_json || "{}");
  } catch {
    raw = {};
  }
  const platformId = String(row.platform_id || raw.platformId || "").trim();
  const cardId = String(row.card_id || raw.id || "").trim();
  if (!platformId || !cardId) return null;
  const title = raw.title || raw.cardTitle || row.title || "";
  const labels = Array.isArray(raw.labels)
    ? raw.labels
    : (Array.isArray(raw.labelInfos) ? raw.labelInfos.map((item) => item.value || item.label).filter(Boolean) : []);
  const contentText = Array.isArray(raw.content)
    ? raw.content.map((item) => item?.content || "").filter(Boolean).join("\n")
    : "";
  return {
    platformId,
    platformLabel: knownPlatformLabels[platformId] || raw.platformLabel || "",
    cardId,
    cardTitle: title,
    cardType: raw.type || raw.cardType || "",
    ifOpen: Boolean(raw.ifOpen),
    ifBelievable: Boolean(raw.ifBelievable),
    labels,
    lastUpdatedAt: raw.lastUpdatedAt || row.updated_at || "",
    hash: row.hash || hashFallback(JSON.stringify(raw)),
    deleted: Boolean(row.deleted),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    liveChangedAt: row.last_seen_at,
    sortAt: parseDateLike(raw.lastUpdatedAt || row.updated_at) || row.last_seen_at || row.first_seen_at,
    searchText: [title, labels.join(" "), contentText].filter(Boolean).join("\n"),
    raw,
  };
}

function parseDateLike(value) {
  if (!value) return "";
  const text = String(value).trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text) ? text.replace(" ", "T") + "+08:00" : text;
  const date = new Date(normalized);
  return Number.isFinite(date.getTime()) ? date.toISOString() : "";
}

function mysqlDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 23).replace("T", " ");
}

function hashFallback(value) {
  let hash = 0;
  const text = String(value || "");
  for (let i = 0; i < text.length; i += 1) {
    hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
  }
  return `fallback:${Math.abs(hash)}`;
}
