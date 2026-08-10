import path from "node:path";
import { readFile } from "node:fs/promises";
import { normalizeKnowledgeText, cleanQuestionLine, parseKnowledgeQA } from "./knowledge_parser.mjs";
export { parseKnowledgeQA };
import mysql from "mysql2/promise";

const root = process.cwd();
const mysqlConfigPath = path.join(root, "work", "tanyu_mysql.local.json");

const MYSQL_NO_FTS = process.env.TANYU_MYSQL_NO_FTS === "1";

let pool = null;
let cachedConfig = null;

export async function loadMysqlConfig() {
  if (cachedConfig) return cachedConfig;
  let fileConfig = {};
  try {
    fileConfig = JSON.parse(await readFile(mysqlConfigPath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  cachedConfig = {
    enabled: process.env.TANYU_MYSQL_ENABLED
      ? process.env.TANYU_MYSQL_ENABLED !== "0"
      : fileConfig.enabled !== false,
    host: process.env.MYSQL_HOST || fileConfig.host || "127.0.0.1",
    port: Number(process.env.MYSQL_PORT || fileConfig.port || 3306),
    user: process.env.MYSQL_USER || fileConfig.user || "root",
    password: process.env.MYSQL_PASSWORD ?? fileConfig.password ?? "123456",
    database: process.env.MYSQL_DATABASE || fileConfig.database || "tanyu_knowledge",
  };
  return cachedConfig;
}

export async function mysqlPool() {
  const config = await loadMysqlConfig();
  if (!config.enabled) return null;
  if (!pool) {
    pool = mysql.createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      charset: "utf8mb4",
      dateStrings: true,
      enableKeepAlive: true,
      keepAliveInitialDelay: 0,
      maxIdle: 4,
      idleTimeout: 60_000,
    });
  }
  return pool;
}

export async function closeMysqlPool() {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end();
}

export async function mysqlReady() {
  try {
    const db = await mysqlPool();
    if (!db) return false;
    await db.query("SELECT 1");
    return true;
  } catch {
    return false;
  }
}

async function runCompatibleAlter(db, sql) {
  try {
    await db.query(sql);
  } catch (error) {
    if (error?.code === "ER_DUP_FIELDNAME" || error?.code === "ER_DUP_KEYNAME") return;
    throw error;
  }
}


// 预热搜索索引：把 ngram FULLTEXT 索引页载入 buffer pool，避免首次中文搜索冷启动慢
export function warmupSearchIndexAsync() {
  setTimeout(async () => {
    try {
      if (MYSQL_NO_FTS) return;
      const db = await mysqlPool();
      if (!db) return;
      const samples = ["买家", "发货", "运费", "包邮", "售后", "退换", "客服", "店"];
      for (const sample of samples) {
        await db.query(
          "SELECT COUNT(*) AS n FROM knowledge_search_idx WHERE MATCH(search_text) AGAINST(? IN BOOLEAN MODE) LIMIT 1",
          ["+" + sample + "*"],
        );
      }
      console.log("[mysql] search index warmed up");
    } catch (error) {
      console.warn("[mysql] search index warmup skipped:", error?.message || error);
    }
  }, 1500);
}

export async function ensureMysqlSchema() {
  const config = await loadMysqlConfig();
  const server = mysql.createPool({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    waitForConnections: true,
    connectionLimit: 2,
    charset: "utf8mb4",
  });
  await server.query(
    "CREATE DATABASE IF NOT EXISTS ?? CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
    [config.database],
  );
  await server.end();

  const db = await mysqlPool();
  await db.query(`
    CREATE TABLE IF NOT EXISTS platforms (
      platform_id VARCHAR(64) PRIMARY KEY,
      label VARCHAR(120) NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS cookie_presets (
      id VARCHAR(80) PRIMARY KEY,
      label VARCHAR(120) NOT NULL,
      platform_id VARCHAR(64) NOT NULL,
      cookie_text TEXT,
      config_cookie TEXT,
      extension_cookie TEXT,
      has_config_cookie TINYINT(1) NOT NULL DEFAULT 0,
      has_extension_cookie TINYINT(1) NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      UNIQUE KEY uq_cookie_presets_platform (platform_id),
      KEY idx_cookie_presets_label (label)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      user_id VARCHAR(120) PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      role ENUM('admin','platform') NOT NULL DEFAULT 'platform',
      password_hash VARCHAR(255) NOT NULL,
      password_plain VARCHAR(255),
      permissions_json JSON,
      created_at DATETIME(3) NULL,
      created_by VARCHAR(120),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      KEY idx_users_role (role)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash VARCHAR(128) PRIMARY KEY,
      user_id VARCHAR(120) NOT NULL,
      expires_at DATETIME(3) NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      KEY idx_sessions_user (user_id),
      KEY idx_sessions_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS model_config (
      id TINYINT PRIMARY KEY DEFAULT 1,
      base_url VARCHAR(500) NOT NULL,
      model VARCHAR(120) NOT NULL,
      api_key TEXT,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      CHECK (id = 1)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS knowledge_cards (
      platform_id VARCHAR(64) NOT NULL,
      card_id VARCHAR(80) NOT NULL,
      platform_label VARCHAR(120),
      card_title VARCHAR(600),
      card_type VARCHAR(80),
      is_shop TINYINT GENERATED ALWAYS AS (card_type = 'SHOP') VIRTUAL,
      if_open TINYINT(1) NOT NULL DEFAULT 0,
      if_believable TINYINT(1) NOT NULL DEFAULT 0,
      labels_json JSON,
      last_updated_at VARCHAR(80),
      content_hash VARCHAR(80) NOT NULL,
      deleted TINYINT(1) NOT NULL DEFAULT 0,
      first_seen_at DATETIME(3) NULL,
      last_seen_at DATETIME(3) NULL,
      live_changed_at DATETIME(3) NULL,
      sort_at DATETIME(3) NULL,
      search_text LONGTEXT,
      raw_json JSON,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (platform_id, card_id),
      KEY idx_cards_platform_deleted_sort (platform_id, deleted, sort_at),
      KEY idx_cards_deleted_sort (deleted, sort_at),
      KEY idx_cards_deleted_platform (deleted, platform_id),
      KEY idx_cards_type (card_type),
      FULLTEXT KEY ft_cards_search (card_title, search_text)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS knowledge_chunks (
      platform_id VARCHAR(64) NOT NULL,
      card_id VARCHAR(80) NOT NULL,
      chunk_id VARCHAR(120) NOT NULL,
      chunk_index INT NOT NULL DEFAULT 0,
      raw_content LONGTEXT,
      q_text LONGTEXT,
      a_text LONGTEXT,
      qa_status ENUM('qa','non_qa') NOT NULL DEFAULT 'non_qa',
      oa_flag TINYINT(1) NOT NULL DEFAULT 0,
      search_text LONGTEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (platform_id, card_id, chunk_id),
      KEY idx_chunks_card (platform_id, card_id),
      KEY idx_chunks_card_status (platform_id, card_id, qa_status),
      KEY idx_chunks_status (qa_status),
      FULLTEXT KEY ft_chunks_search (q_text, a_text, raw_content)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS knowledge_card_list_cache (
      platform_id VARCHAR(64) NOT NULL,
      card_id VARCHAR(80) NOT NULL,
      platform_label VARCHAR(120),
      card_title VARCHAR(600),
      card_type VARCHAR(80),
      if_open TINYINT(1) NOT NULL DEFAULT 0,
      if_believable TINYINT(1) NOT NULL DEFAULT 0,
      labels_json JSON,
      last_updated_at VARCHAR(80),
      deleted TINYINT(1) NOT NULL DEFAULT 0,
      sort_at DATETIME(3) NULL,
      qa_count INT NOT NULL DEFAULT 0,
      non_qa_count INT NOT NULL DEFAULT 0,
      chunk_count INT NOT NULL DEFAULT 0,
      q_text LONGTEXT,
      a_text LONGTEXT,
      preview_text LONGTEXT,
      search_text LONGTEXT,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
      PRIMARY KEY (platform_id, card_id),
      KEY idx_list_platform_deleted_sort (platform_id, deleted, sort_at),
      KEY idx_list_deleted_sort (deleted, sort_at),
      KEY idx_list_type (card_type),
      KEY idx_list_qa (qa_count),
      KEY idx_list_state (if_open, if_believable),
      FULLTEXT KEY ft_list_search (card_title, search_text, q_text, a_text, preview_text)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS knowledge_platform_stats (
      platform_id VARCHAR(64) PRIMARY KEY,
      platform_label VARCHAR(120) NOT NULL,
      knowledge_count INT NOT NULL DEFAULT 0,
      no_qa_card_count INT NOT NULL DEFAULT 0,
      qa_phrase_count INT NOT NULL DEFAULT 0,
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await runCompatibleAlter(db, "ALTER TABLE knowledge_platform_stats ADD COLUMN qa_phrase_count INT NOT NULL DEFAULT 0 AFTER no_qa_card_count");
  await runCompatibleAlter(db, "ALTER TABLE knowledge_chunks ADD KEY idx_chunks_card_status (platform_id, card_id, qa_status)");
  await runCompatibleAlter(db, "ALTER TABLE knowledge_cards ADD KEY idx_cards_platform_deleted_live (platform_id, deleted, live_changed_at)");
  await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD KEY idx_list_shop_latest (deleted, card_type, last_updated_at)");
  await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD COLUMN is_shop TINYINT GENERATED ALWAYS AS (card_type = 'SHOP') VIRTUAL");
  await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD KEY idx_list_is_shop_latest (deleted, is_shop, last_updated_at, sort_at)");
  await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD KEY idx_list_platform_is_shop_latest (platform_id, deleted, is_shop, last_updated_at, sort_at)");
  await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD KEY idx_list_stats_cover (platform_id, deleted, card_type, if_open, if_believable, qa_count)");
  if (!MYSQL_NO_FTS) {
    await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD FULLTEXT KEY ft_list_search_ngram (search_text) WITH PARSER ngram");
  }
  await db.query(`
    CREATE TABLE IF NOT EXISTS knowledge_search_idx (
      platform_id VARCHAR(64) NOT NULL,
      card_id VARCHAR(80) NOT NULL,
      platform_label VARCHAR(120),
      card_title VARCHAR(600),
      card_type VARCHAR(80),
      if_open TINYINT(1) NOT NULL DEFAULT 0,
      if_believable TINYINT(1) NOT NULL DEFAULT 0,
      labels_json JSON,
      last_updated_at VARCHAR(80),
      deleted TINYINT(1) NOT NULL DEFAULT 0,
      sort_at DATETIME(3) NULL,
      qa_count INT NOT NULL DEFAULT 0,
      non_qa_count INT NOT NULL DEFAULT 0,
      chunk_count INT NOT NULL DEFAULT 0,
      search_text MEDIUMTEXT,
      PRIMARY KEY (platform_id, card_id),
      KEY idx_si_stats (platform_id, deleted, card_type, if_open, if_believable, qa_count),
      KEY idx_si_deleted_latest (deleted, last_updated_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  if (!MYSQL_NO_FTS) {
    await runCompatibleAlter(db, "ALTER TABLE knowledge_search_idx ADD FULLTEXT KEY ft_si_ngram (search_text) WITH PARSER ngram");
  }
  await db.query(`
    CREATE TABLE IF NOT EXISTS sync_logs (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      created_at DATETIME(3) NOT NULL,
      source VARCHAR(40) NOT NULL DEFAULT 'realtime',
      added_count INT NOT NULL DEFAULT 0,
      updated_count INT NOT NULL DEFAULT 0,
      deleted_count INT NOT NULL DEFAULT 0,
      items_json JSON,
      KEY idx_sync_logs_source_created (source, created_at),
      KEY idx_sync_logs_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS operation_logs (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      created_at DATETIME(3) NOT NULL,
      user_id VARCHAR(120),
      user_name VARCHAR(120),
      action VARCHAR(80),
      platform_id VARCHAR(64),
      platform_label VARCHAR(120),
      card_id VARCHAR(80),
      card_title VARCHAR(600),
      before_text LONGTEXT,
      after_text LONGTEXT,
      detail_json JSON,
      KEY idx_operation_logs_created (created_at),
      KEY idx_operation_logs_user (user_id),
      KEY idx_operation_logs_action_platform (action, platform_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS card_versions (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      created_at DATETIME(3) NOT NULL,
      source VARCHAR(40) NOT NULL DEFAULT 'realtime',
      type VARCHAR(20) NOT NULL,
      platform_id VARCHAR(64) NOT NULL,
      platform_label VARCHAR(120),
      card_id VARCHAR(80) NOT NULL,
      card_title VARCHAR(600),
      chunk_id VARCHAR(120),
      chunk_index VARCHAR(40),
      before_text LONGTEXT,
      after_text LONGTEXT,
      before_hash VARCHAR(80),
      after_hash VARCHAR(80),
      before_raw_json JSON,
      after_raw_json JSON,
      note TEXT,
      KEY idx_versions_lookup (platform_id, card_id, created_at),
      KEY idx_versions_type_created (type, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS live_changes (
      platform_id VARCHAR(64) NOT NULL,
      card_id VARCHAR(80) NOT NULL,
      type VARCHAR(20) NOT NULL,
      changed_at DATETIME(3) NOT NULL,
      change_json JSON,
      PRIMARY KEY (platform_id, card_id),
      KEY idx_live_changes_changed (changed_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci
  `);

  warmupSearchIndexAsync();
}

export async function upsertPlatforms(platforms) {
  if (!Array.isArray(platforms) || !platforms.length) return 0;
  const db = await mysqlPool();
  const values = platforms.map((p, index) => [
    String(p.platformId || p.platform_id || "").trim(),
    String(p.label || "").trim(),
    Number(p.sortOrder ?? p.sort_order ?? index),
  ]).filter((row) => row[0] && row[1]);
  if (!values.length) return 0;
  await db.query(`
    INSERT INTO platforms (platform_id, label, sort_order)
    VALUES ?
    ON DUPLICATE KEY UPDATE label = VALUES(label), sort_order = VALUES(sort_order)
  `, [values]);
  return values.length;
}

export async function loadCookiePresetsFromMysql() {
  const db = await mysqlPool();
  const [rows] = await db.query(`
    SELECT id, label, platform_id AS platformId, cookie_text AS cookie,
           config_cookie AS configCookie, extension_cookie AS extensionCookie,
           has_config_cookie AS hasConfigCookie, has_extension_cookie AS hasExtensionCookie
    FROM cookie_presets
    ORDER BY FIELD(platform_id, '2605315603630915736','2605315603630915743','2605315603630915722','2605315603630915729','1901419852011174006'), label
  `);
  return rows.map((row) => ({
    ...row,
    hasConfigCookie: Boolean(row.hasConfigCookie),
    hasExtensionCookie: Boolean(row.hasExtensionCookie),
  }));
}

export async function saveCookiePresetsToMysql(presets) {
  if (!Array.isArray(presets) || !presets.length) return 0;
  const db = await mysqlPool();
  const values = presets.map((p) => [
    String(p.id || p.platformId || "").trim(),
    String(p.label || "").trim(),
    String(p.platformId || "").trim(),
    p.cookie || "",
    p.configCookie || "",
    p.extensionCookie || "",
    p.hasConfigCookie ? 1 : 0,
    p.hasExtensionCookie ? 1 : 0,
  ]).filter((row) => row[0] && row[2]);
  if (!values.length) return 0;
  await db.query(`
    INSERT INTO cookie_presets
      (id, label, platform_id, cookie_text, config_cookie, extension_cookie, has_config_cookie, has_extension_cookie)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      label = VALUES(label),
      platform_id = VALUES(platform_id),
      cookie_text = VALUES(cookie_text),
      config_cookie = VALUES(config_cookie),
      extension_cookie = VALUES(extension_cookie),
      has_config_cookie = VALUES(has_config_cookie),
      has_extension_cookie = VALUES(has_extension_cookie)
  `, [values]);
  return values.length;
}

export async function upsertUsersToMysql(users) {
  if (!Array.isArray(users) || !users.length) return 0;
  const db = await mysqlPool();
  const values = users.map((u) => [
    String(u.id || "").trim(),
    String(u.name || u.id || "").trim(),
    u.role === "admin" ? "admin" : "platform",
    String(u.passwordHash || "").trim(),
    u.passwordPlain || "",
    JSON.stringify(Array.isArray(u.permissions) ? u.permissions : []),
    mysqlDate(u.createdAt),
    u.createdBy || "",
  ]).filter((row) => row[0] && row[3]);
  if (!values.length) return 0;
  await db.query(`
    INSERT INTO users
      (user_id, name, role, password_hash, password_plain, permissions_json, created_at, created_by)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      name = VALUES(name),
      role = VALUES(role),
      password_hash = VALUES(password_hash),
      password_plain = VALUES(password_plain),
      permissions_json = VALUES(permissions_json),
      created_at = VALUES(created_at),
      created_by = VALUES(created_by)
  `, [values]);
  return values.length;
}

export async function saveModelConfigToMysql(config) {
  if (!config) return 0;
  const db = await mysqlPool();
  await db.query(`
    INSERT INTO model_config (id, base_url, model, api_key)
    VALUES (1, ?, ?, ?)
    ON DUPLICATE KEY UPDATE base_url = VALUES(base_url), model = VALUES(model), api_key = VALUES(api_key)
  `, [config.baseUrl || "", config.model || "", config.apiKey || ""]);
  return 1;
}

export function looksLikeHtmlPollution(value) {
  return /<!doctype\s+html|<html[\s>]|no-js\s+ie6\s+oldie|cloudflare|cf-error|just a moment/i.test(String(value || ""));
}

function cleanKnowledgeText(value) {
  const text = String(value || "");
  return looksLikeHtmlPollution(text) ? "" : text;
}

function cleanKnowledgeJson(value) {
  if (value == null) return value;
  if (typeof value === "string") return cleanKnowledgeText(value);
  if (Array.isArray(value)) return value.map((item) => cleanKnowledgeJson(item));
  if (typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = cleanKnowledgeJson(item);
    }
    return out;
  }
  return value;
}

export async function upsertKnowledgeCardsToMysql(cards) {
  if (!Array.isArray(cards) || !cards.length) return 0;
  const db = await mysqlPool();
  const values = cards.map((card) => [
    card.platformId,
    card.cardId,
    card.platformLabel || "",
    cleanKnowledgeText(card.cardTitle),
    card.cardType || "",
    card.ifOpen ? 1 : 0,
    card.ifBelievable ? 1 : 0,
    JSON.stringify(Array.isArray(card.labels) ? card.labels : []),
    card.lastUpdatedAt || "",
    card.hash || "",
    card.deleted ? 1 : 0,
    mysqlDate(card.firstSeenAt),
    mysqlDate(card.lastSeenAt),
    mysqlDate(card.liveChangedAt || card.lastSeenAt || card.firstSeenAt),
    mysqlDate(card.sortAt || card.liveChangedAt || card.lastSeenAt || card.firstSeenAt),
    cleanKnowledgeText(card.searchText),
    JSON.stringify(cleanKnowledgeJson(card.raw || {})),
  ]).filter((row) => row[0] && row[1]);
  if (!values.length) return 0;
  await db.query(`
    INSERT INTO knowledge_cards
      (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
       labels_json, last_updated_at, content_hash, deleted, first_seen_at, last_seen_at,
       live_changed_at, sort_at, search_text, raw_json)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      platform_label = VALUES(platform_label),
      card_title = VALUES(card_title),
      card_type = VALUES(card_type),
      if_open = VALUES(if_open),
      if_believable = VALUES(if_believable),
      labels_json = VALUES(labels_json),
      last_updated_at = VALUES(last_updated_at),
      content_hash = VALUES(content_hash),
      deleted = VALUES(deleted),
      first_seen_at = COALESCE(knowledge_cards.first_seen_at, VALUES(first_seen_at)),
      last_seen_at = VALUES(last_seen_at),
      live_changed_at = VALUES(live_changed_at),
      sort_at = VALUES(sort_at),
      search_text = VALUES(search_text),
      raw_json = VALUES(raw_json)
  `, [values]);
  return values.length;
}

export async function upsertKnowledgeChunksToMysql(chunks) {
  if (!Array.isArray(chunks) || !chunks.length) return 0;
  const db = await mysqlPool();
  const values = chunks.map((chunk) => {
    const qaText = cleanKnowledgeText(chunk.q) || cleanKnowledgeText(chunk.a);
    return [
      chunk.platformId,
      chunk.cardId,
      chunk.chunkId || `${chunk.cardId}:${chunk.chunkIndex || 0}`,
      Number(chunk.chunkIndex || 0),
      cleanKnowledgeText(chunk.rawContent),
      cleanKnowledgeText(chunk.q),
      cleanKnowledgeText(chunk.a),
      qaText ? "qa" : "non_qa",
      [chunk.cardTitle, chunk.rawContent, chunk.q, chunk.a].map(cleanKnowledgeText).filter(Boolean).join("\n"),
    ];
  }).filter((row) => row[0] && row[1] && row[2]);
  if (!values.length) return 0;
  await db.query(`
    INSERT INTO knowledge_chunks
      (platform_id, card_id, chunk_id, chunk_index, raw_content, q_text, a_text, qa_status, search_text)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      chunk_index = VALUES(chunk_index),
      raw_content = VALUES(raw_content),
      q_text = VALUES(q_text),
      a_text = VALUES(a_text),
      qa_status = VALUES(qa_status),
      search_text = VALUES(search_text)
  `, [values]);
  return values.length;
}

export async function replaceKnowledgeChunksForCardsInMysql(cardRefs, chunks) {
  const refs = (Array.isArray(cardRefs) ? cardRefs : [])
    .map((ref) => [String(ref.platformId || "").trim(), String(ref.cardId || "").trim()])
    .filter((row) => row[0] && row[1]);
  const db = await mysqlPool();
  if (refs.length) {
    await db.query(`
      DELETE FROM knowledge_chunks
      WHERE (platform_id, card_id) IN (${refs.map(() => "(?, ?)").join(",")})
    `, refs.flat());
  }
  if (Array.isArray(chunks) && chunks.length) {
    return upsertKnowledgeChunksToMysql(chunks);
  }
  return 0;
}

export async function refreshKnowledgeListCacheToMysql(cardRefs = []) {
  const db = await mysqlPool();
  const refs = (Array.isArray(cardRefs) ? cardRefs : [])
    .map((ref) => [String(ref.platformId || "").trim(), String(ref.cardId || "").trim()])
    .filter((row) => row[0] && row[1]);
  const whereSql = refs.length
    ? `WHERE (c.platform_id, c.card_id) IN (${refs.map(() => "(?, ?)").join(",")})`
    : "";
  const params = refs.flat();
  const siWhereSql = refs.length
    ? `WHERE (lc.platform_id, lc.card_id) IN (${refs.map(() => "(?, ?)").join(",")})`
    : "";
  const siInsertSql = `
    INSERT INTO knowledge_search_idx
      (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
       labels_json, last_updated_at, deleted, sort_at, qa_count, non_qa_count, chunk_count,
       search_text)
    SELECT
      lc.platform_id,
      lc.card_id,
      lc.platform_label,
      lc.card_title,
      lc.card_type,
      lc.if_open,
      lc.if_believable,
      lc.labels_json,
      lc.last_updated_at,
      lc.deleted,
      lc.sort_at,
      lc.qa_count,
      lc.non_qa_count,
      lc.chunk_count,
      LEFT(CONCAT_WS('\n',
        COALESCE(kc.card_title, ''),
        COALESCE(kc.search_text, ''),
        (SELECT GROUP_CONCAT(k.raw_content SEPARATOR '\n')
           FROM knowledge_chunks k
          WHERE k.platform_id = lc.platform_id AND k.card_id = lc.card_id
          ORDER BY k.chunk_index, k.chunk_id)
      ), 2000) AS search_text
    FROM knowledge_card_list_cache lc
    JOIN knowledge_cards kc ON kc.platform_id = lc.platform_id AND kc.card_id = lc.card_id
    ${siWhereSql}
    ON DUPLICATE KEY UPDATE
      platform_label = VALUES(platform_label),
      card_title = VALUES(card_title),
      card_type = VALUES(card_type),
      if_open = VALUES(if_open),
      if_believable = VALUES(if_believable),
      labels_json = VALUES(labels_json),
      last_updated_at = VALUES(last_updated_at),
      deleted = VALUES(deleted),
      sort_at = VALUES(sort_at),
      qa_count = VALUES(qa_count),
      non_qa_count = VALUES(non_qa_count),
      chunk_count = VALUES(chunk_count),
      search_text = VALUES(search_text)
  `;
  if (refs.length) {
    for (const [platformId, cardId] of refs) {
      await db.query(`
        INSERT INTO knowledge_card_list_cache
          (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
           labels_json, last_updated_at, deleted, sort_at, qa_count, non_qa_count, chunk_count,
           q_text, a_text, preview_text, search_text)
        SELECT
          c.platform_id,
          c.card_id,
          c.platform_label,
          c.card_title,
          c.card_type,
          c.if_open,
          c.if_believable,
          c.labels_json,
          c.last_updated_at,
          c.deleted,
          c.sort_at,
          (SELECT COUNT(*) FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id AND k.qa_status = 'qa') AS qa_count,
          (SELECT COUNT(*) FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id AND k.qa_status <> 'qa') AS non_qa_count,
          (SELECT COUNT(*) FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id) AS chunk_count,
          COALESCE((SELECT k.q_text FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id AND k.qa_status = 'qa' ORDER BY k.chunk_index, k.chunk_id LIMIT 1), '') AS q_text,
          COALESCE((SELECT k.a_text FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id AND k.qa_status = 'qa' ORDER BY k.chunk_index, k.chunk_id LIMIT 1), '') AS a_text,
          COALESCE((SELECT k.raw_content FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id ORDER BY k.chunk_index, k.chunk_id LIMIT 1), '') AS preview_text,
          CONCAT_WS('\\n',
            c.card_title,
            c.search_text,
            (SELECT k.q_text FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id AND k.qa_status = 'qa' ORDER BY k.chunk_index, k.chunk_id LIMIT 1),
            (SELECT k.a_text FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id AND k.qa_status = 'qa' ORDER BY k.chunk_index, k.chunk_id LIMIT 1),
            (SELECT k.raw_content FROM knowledge_chunks k WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id ORDER BY k.chunk_index, k.chunk_id LIMIT 1)
          ) AS search_text
        FROM knowledge_cards c
        WHERE c.platform_id = ? AND c.card_id = ?
        ON DUPLICATE KEY UPDATE
          platform_label = VALUES(platform_label),
          card_title = VALUES(card_title),
          card_type = VALUES(card_type),
          if_open = VALUES(if_open),
          if_believable = VALUES(if_believable),
          labels_json = VALUES(labels_json),
          last_updated_at = VALUES(last_updated_at),
          deleted = VALUES(deleted),
          sort_at = VALUES(sort_at),
          qa_count = VALUES(qa_count),
          non_qa_count = VALUES(non_qa_count),
          chunk_count = VALUES(chunk_count),
          q_text = VALUES(q_text),
          a_text = VALUES(a_text),
          preview_text = VALUES(preview_text),
          search_text = VALUES(search_text)
      `, [platformId, cardId]);
    }
    {
      const conn = await db.getConnection();
      try {
        await conn.query("SET SESSION group_concat_max_len = 200000");
        await conn.query(siInsertSql, params);
      } finally {
        conn.release();
      }
    }
    return refs.length;
  }
  await db.query(`
    INSERT INTO knowledge_card_list_cache
      (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
       labels_json, last_updated_at, deleted, sort_at, qa_count, non_qa_count, chunk_count,
       q_text, a_text, preview_text, search_text)
    SELECT
      c.platform_id,
      c.card_id,
      c.platform_label,
      c.card_title,
      c.card_type,
      c.if_open,
      c.if_believable,
      c.labels_json,
      c.last_updated_at,
      c.deleted,
      c.sort_at,
      COALESCE(cnt.qa_count, 0) AS qa_count,
      COALESCE(cnt.non_qa_count, 0) AS non_qa_count,
      COALESCE(cnt.chunk_count, 0) AS chunk_count,
      COALESCE(first_qa.q_text, '') AS q_text,
      COALESCE(first_qa.a_text, '') AS a_text,
      COALESCE(first_any.raw_content, '') AS preview_text,
      CONCAT_WS('\\n',
        c.card_title,
        c.search_text,
        first_qa.q_text,
        first_qa.a_text,
        first_any.raw_content
      ) AS search_text
    FROM knowledge_cards c
    LEFT JOIN (
      SELECT platform_id, card_id,
             SUM(CASE WHEN qa_status = 'qa' THEN 1 ELSE 0 END) AS qa_count,
             SUM(CASE WHEN qa_status = 'qa' THEN 0 ELSE 1 END) AS non_qa_count,
             COUNT(*) AS chunk_count
      FROM knowledge_chunks
      GROUP BY platform_id, card_id
    ) cnt ON cnt.platform_id = c.platform_id AND cnt.card_id = c.card_id
    LEFT JOIN (
      SELECT platform_id, card_id, q_text, a_text
      FROM (
        SELECT platform_id, card_id, q_text, a_text,
               ROW_NUMBER() OVER (PARTITION BY platform_id, card_id ORDER BY chunk_index, chunk_id) AS rn
        FROM knowledge_chunks
        WHERE qa_status = 'qa'
      ) ranked_qa
      WHERE rn = 1
    ) first_qa ON first_qa.platform_id = c.platform_id AND first_qa.card_id = c.card_id
    LEFT JOIN (
      SELECT platform_id, card_id, raw_content
      FROM (
        SELECT platform_id, card_id, raw_content,
               ROW_NUMBER() OVER (PARTITION BY platform_id, card_id ORDER BY chunk_index, chunk_id) AS rn
        FROM knowledge_chunks
      ) ranked_any
      WHERE rn = 1
    ) first_any ON first_any.platform_id = c.platform_id AND first_any.card_id = c.card_id
    ${whereSql}
    ON DUPLICATE KEY UPDATE
      platform_label = VALUES(platform_label),
      card_title = VALUES(card_title),
      card_type = VALUES(card_type),
      if_open = VALUES(if_open),
      if_believable = VALUES(if_believable),
      labels_json = VALUES(labels_json),
      last_updated_at = VALUES(last_updated_at),
      deleted = VALUES(deleted),
      sort_at = VALUES(sort_at),
      qa_count = VALUES(qa_count),
      non_qa_count = VALUES(non_qa_count),
      chunk_count = VALUES(chunk_count),
      q_text = VALUES(q_text),
      a_text = VALUES(a_text),
      preview_text = VALUES(preview_text),
      search_text = VALUES(search_text)
  `, params);
  {
      const conn = await db.getConnection();
      try {
        await conn.query("SET SESSION group_concat_max_len = 200000");
        await conn.query(siInsertSql, params);
      } finally {
        conn.release();
      }
    }
  if (!refs.length) {
    await db.query(`
      DELETE l
      FROM knowledge_card_list_cache l
      LEFT JOIN knowledge_cards c
        ON c.platform_id = l.platform_id AND c.card_id = l.card_id
      WHERE c.card_id IS NULL
    `);
    await db.query(`
      DELETE l
      FROM knowledge_search_idx l
      LEFT JOIN knowledge_cards c
        ON c.platform_id = l.platform_id AND c.card_id = l.card_id
      WHERE c.card_id IS NULL
    `);
  }
  return refs.length || 1;
}

export async function refreshKnowledgePlatformStatsToMysql() {
  const db = await mysqlPool();
  await db.query(`
    INSERT INTO knowledge_platform_stats
      (platform_id, platform_label, knowledge_count, no_qa_card_count, qa_phrase_count)
    SELECT c.platform_id,
           MAX(c.platform_id) AS platform_label,
           COUNT(*) AS knowledge_count,
           SUM(CASE WHEN c.qa_count = 0 THEN 1 ELSE 0 END) AS no_qa_card_count,
           COALESCE(SUM(c.qa_count), 0) AS qa_phrase_count
    FROM knowledge_card_list_cache c FORCE INDEX (idx_list_stats_cover)
    WHERE c.deleted = 0
    GROUP BY c.platform_id
    ON DUPLICATE KEY UPDATE
      platform_label = knowledge_platform_stats.platform_label,
      knowledge_count = VALUES(knowledge_count),
      no_qa_card_count = VALUES(no_qa_card_count),
      qa_phrase_count = VALUES(qa_phrase_count)
  `);
  await db.query(`
    UPDATE knowledge_platform_stats s
    JOIN platforms p ON p.platform_id = s.platform_id
    SET s.platform_label = p.label
    WHERE (s.platform_label = '' OR s.platform_label = s.platform_id)
      AND NULLIF(p.label, '') IS NOT NULL
  `);
  return 1;
}

export async function loadKnowledgePlatformStatsFromMysql(platformIds = []) {
  const db = await mysqlPool();
  const ids = (Array.isArray(platformIds) ? platformIds : []).map(String).filter(Boolean);
  const [rows] = await db.query(`
    SELECT platform_id AS platformId, platform_label AS platformLabel,
           knowledge_count AS knowledgeCount,
           no_qa_card_count AS noQaCardCount,
           qa_phrase_count AS qaPhraseCount,
           updated_at AS updatedAt
    FROM knowledge_platform_stats
    ${ids.length ? `WHERE platform_id IN (${ids.map(() => "?").join(",")})` : ""}
    ORDER BY FIELD(platform_id,
      '2605315603630915736',
      '2605315603630915743',
      '2605315603630915722',
      '2605315603630915729',
      '1901419852011174006'
    ), platform_id
  `, ids);
  return rows.map((row) => ({
    platformId: row.platformId,
    platformLabel: row.platformLabel,
    knowledgeCount: Number(row.knowledgeCount || 0),
    noQaCardCount: Number(row.noQaCardCount || 0),
    qaPhraseCount: Number(row.qaPhraseCount || 0),
    updatedAt: row.updatedAt || null,
  }));
}

export async function loadKnowledgeDashboardStatsFromMysql(platformIds = []) {
  const rows = await loadKnowledgePlatformStatsFromMysql(platformIds);
  let updatedAt = null;
  for (const row of rows) {
    if (!row.updatedAt) continue;
    if (!updatedAt || String(row.updatedAt) > String(updatedAt)) updatedAt = row.updatedAt;
  }
  const all = rows.reduce((acc, row) => {
    const knowledgeCount = Number(row.knowledgeCount || 0);
    const noQaCardCount = Number(row.noQaCardCount || 0);
    const qaPhraseCount = Number(row.qaPhraseCount || 0);
    acc.knowledgeCount += knowledgeCount;
    acc.noQaCardCount += noQaCardCount;
    acc.qaCardCount += Math.max(0, knowledgeCount - noQaCardCount);
    acc.qaPhraseCount += qaPhraseCount;
    return acc;
  }, {
    knowledgeCount: 0,
    noQaCardCount: 0,
    qaCardCount: 0,
    qaPhraseCount: 0,
  });
  all.updatedAt = updatedAt;
  return {
    all,
    byPlatform: rows,
    typeValues: ["SHOP", "PRODUCT", "CHAT"],
  };
}

export async function adjustKnowledgePlatformStatsInMysql(deltas) {
  const rows = Object.entries(deltas || {})
    .map(([platformId, delta]) => [String(platformId || ""), Number(delta || 0)])
    .filter(([platformId, delta]) => platformId && delta);
  if (!rows.length) return 0;
  const db = await mysqlPool();
  for (const [platformId, delta] of rows) {
    await db.query(`
      INSERT INTO knowledge_platform_stats (platform_id, platform_label, knowledge_count, no_qa_card_count)
      VALUES (?, ?, 0, 0)
      ON DUPLICATE KEY UPDATE platform_label = platform_label
    `, [platformId, platformId]);
    await db.query(`
      UPDATE knowledge_platform_stats
      SET knowledge_count = GREATEST(0, knowledge_count + ?)
      WHERE platform_id = ?
    `, [delta, platformId]);
  }
  return rows.length;
}

export async function queryKnowledgeCardsFromMysql({
  platformId = "",
  platformIds = [],
  search = "",
  qaStatus = "",
  cardType = "",
  openStatus = "",
  trustStatus = "",
  page = 1,
  pageSize = 200,
  includeStats = true,
} = {}) {
  const db = await mysqlPool();
  const term = String(search || "").trim();
  const useCardIdSearch = Boolean(term && /^[0-9a-f]{8,64}$/i.test(term));
  const useNgramSearch = Boolean(!MYSQL_NO_FTS && term && /[\u4e00-\u9fff]/.test(term));
  const useLikeSearch = Boolean(term && (MYSQL_NO_FTS || (!useNgramSearch && !useCardIdSearch && term.length <= 2)));
  const useSearchIdx = useNgramSearch;
  const searchFrom = useSearchIdx ? "knowledge_search_idx c" : "knowledge_card_list_cache c";

  // ???????????????????? (deleted, is_shop, last_updated_at, sort_at)
  // ??????? 52 ???? filesort/Backward scan ????/????
  const canForceSortIndex = !term
    && (!cardType || cardType === "all")
    && !openStatus
    && !trustStatus
    && (!qaStatus || qaStatus === "all");
  const forceIndexName = canForceSortIndex
    ? (platformId && platformId !== "all" ? "idx_list_platform_is_shop_latest" : "idx_list_is_shop_latest")
    : "";
  const fromClause = forceIndexName
    ? `${searchFrom} FORCE INDEX (${forceIndexName})`
    : searchFrom;
  const searchLike = term ? mysqlLikePattern(term) : "";
  const makeWhere = ({ includePlatform = true, qaStatusOverride = qaStatus } = {}) => {
    const where = ["c.deleted = 0"];
    const params = [];
    const effectiveQaStatus = qaStatusOverride || "";
    if (includePlatform && platformId && platformId !== "all") {
      where.push("c.platform_id = ?");
      params.push(platformId);
    } else if (Array.isArray(platformIds) && platformIds.length) {
      where.push(`c.platform_id IN (${platformIds.map(() => "?").join(",")})`);
      params.push(...platformIds);
    }
    if (cardType && cardType !== "all") {
      where.push("c.card_type = ?");
      params.push(cardType);
    }
    if (openStatus === "open") where.push("c.if_open = 1");
    else if (openStatus === "closed") where.push("c.if_open = 0");
    if (trustStatus === "trusted") where.push("c.if_believable = 1");
    else if (trustStatus === "untrusted") where.push("c.if_believable = 0");
    if (effectiveQaStatus === "qa") {
      where.push("c.qa_count > 0");
    } else if (effectiveQaStatus === "non_qa") {
      where.push("c.qa_count = 0");
    }
    if (term) {
      if (useCardIdSearch) {
        where.push("(c.card_id = ? OR c.card_id LIKE ?)");
        params.push(term, term + "%");
      } else if (useNgramSearch) {
        const ngramTerm = mysqlNgramBooleanSearchTerm(term);
        where.push("MATCH(c.search_text) AGAINST(? IN BOOLEAN MODE)");
        params.push(ngramTerm);
      } else if (useLikeSearch) {
        where.push("(c.card_title LIKE ? OR c.search_text LIKE ? OR c.q_text LIKE ? OR c.a_text LIKE ? OR c.preview_text LIKE ?)");
        params.push(searchLike, searchLike, searchLike, searchLike, searchLike);
      } else {
        const booleanTerm = mysqlBooleanSearchTerm(term);
        where.push("MATCH(c.search_text) AGAINST(? IN BOOLEAN MODE)");
        params.push(booleanTerm);
      }
    }
    return { whereSql: where.join(" AND "), params };
  };

  let scoreSql = "0";
  let scoreParams = [];
  const useSearchScore = Boolean(term);
  if (useSearchScore) {
    if (useCardIdSearch) {
      scoreSql = `(CASE
        WHEN c.card_id = ? THEN 1000000
        WHEN c.card_id LIKE ? THEN 900000
        ELSE 0
      END)`;
      scoreParams = [term, term + "%"];
    } else if (useSearchIdx) {
      scoreSql = `(CASE
        WHEN c.card_title = ? THEN 100000
        WHEN c.card_title LIKE ? THEN 90000
        WHEN c.search_text LIKE ? THEN 50000
        ELSE 0
      END)`;
      const prefixLike = mysqlLikePattern(term, { prefixOnly: true });
      scoreParams = [term, prefixLike, prefixLike];
    } else {
      scoreSql = `(CASE
        WHEN c.card_title = ? THEN 100000
        WHEN c.card_title LIKE ? THEN 90000
        WHEN c.q_text LIKE ? THEN 70000
        WHEN c.a_text LIKE ? THEN 50000
        WHEN c.preview_text LIKE ? THEN 30000
        ELSE 0
      END)`;
      const prefixLike = mysqlLikePattern(term, { prefixOnly: true });
      scoreParams = [term, prefixLike, prefixLike, prefixLike, prefixLike];
    }
  }
  const safePageSize = Math.max(1, Math.min(500, Number(pageSize) || 200));
  const safePage = Math.max(1, Number(page) || 1);
  const offset = (safePage - 1) * safePageSize;
  const { whereSql, params } = makeWhere({ includePlatform: true });
  const { whereSql: statsWhereSql, params: statsParams } = makeWhere({ includePlatform: false });
  const loadGroupedPlatformStats = async () => {
    const noQaSql = qaStatus === "non_qa"
      ? "COUNT(*)"
      : (qaStatus === "qa"
        ? "0"
        : "SUM(CASE WHEN c.qa_count = 0 THEN 1 ELSE 0 END)");
    const indexHint = term ? "" : " FORCE INDEX (idx_list_stats_cover)";
    const groupSql = `
      SELECT c.platform_id AS platformId,
             COUNT(*) AS knowledgeCount,
             ${noQaSql} AS noQaCardCount,
             SUM(c.qa_count) AS qaPhraseCount
      FROM ${searchFrom}${indexHint}
      WHERE ${statsWhereSql} AND c.platform_id = ?
      GROUP BY c.platform_id
    `;
    const loadPlatformLabels = async () => {
      const labelMap = new Map();
      try {
        const [platformRows] = await db.query(
          "SELECT platform_id AS platformId, label AS platformLabel FROM platforms"
        );
        for (const row of platformRows) {
          if (row.platformLabel) labelMap.set(String(row.platformId), String(row.platformLabel));
        }
      } catch { /* ignore */ }
      try {
        const [statRows] = await db.query(
          "SELECT platform_id AS platformId, platform_label AS platformLabel FROM knowledge_platform_stats"
        );
        for (const row of statRows) {
          if (row.platformLabel && !labelMap.has(String(row.platformId))) {
            labelMap.set(String(row.platformId), String(row.platformLabel));
          }
        }
      } catch { /* ignore */ }
      return labelMap;
    };
    const labelMap = await loadPlatformLabels();
    const collectPlatformIds = async () => {
      try {
        const [pidRows] = await db.query(
          "SELECT platform_id AS platformId FROM knowledge_platform_stats"
        );
        if (Array.isArray(pidRows) && pidRows.length) {
          return pidRows.map((row) => String(row.platformId || "")).filter(Boolean);
        }
      } catch { /* fall through */ }
      const [pidRows] = await db.query(
        "SELECT DISTINCT platform_id AS platformId FROM knowledge_card_list_cache WHERE deleted = 0"
      );
      return pidRows.map((row) => String(row.platformId || "")).filter(Boolean);
    };
    const extraIds = [
      ...(platformId && platformId !== "all" ? [platformId] : []),
      ...(Array.isArray(platformIds) ? platformIds : []),
    ].map(String).filter(Boolean);
    const pidSet = new Set([...(await collectPlatformIds()), ...extraIds]);
    const statRows = await Promise.all([...pidSet].map(async (pid) => {
      const [rows] = await db.query(groupSql, [...statsParams, pid]);
      return rows;
    }));
    return statRows.flat().map((row) => ({
      platformId: String(row.platformId || ""),
      platformLabel: labelMap.get(String(row.platformId || "")) || String(row.platformId || ""),
      knowledgeCount: Number(row.knowledgeCount || 0),
      noQaCardCount: Number(row.noQaCardCount || 0),
      qaPhraseCount: Number(row.qaPhraseCount || 0),
    }));
  };
  const listStatsPlatformIds = Array.isArray(platformIds) && platformIds.length
    ? (platformId && platformId !== "all" ? [platformId] : platformIds)
    : (platformId && platformId !== "all" ? [platformId] : []);
  const statsPlatformIds = Array.isArray(platformIds) && platformIds.length
    ? platformIds
    : [];
  let platformStats = [];
  const canUseStatsTotal = !term
    && (!cardType || cardType === "all")
    && !openStatus
    && !trustStatus
    && (!qaStatus || qaStatus === "all" || qaStatus === "qa" || qaStatus === "non_qa");
  const mapStatsForQaStatus = (rows) => rows.map((item) => {
    const knowledgeCount = Number(item.knowledgeCount || 0);
    const noQaCardCount = Number(item.noQaCardCount || 0);
    const qaPhraseCount = Number(item.qaPhraseCount || 0);
    if (qaStatus === "non_qa") {
      return { ...item, knowledgeCount: noQaCardCount, noQaCardCount, qaPhraseCount: 0 };
    }
    if (qaStatus === "qa") {
      return {
        ...item,
        knowledgeCount: Math.max(0, knowledgeCount - noQaCardCount),
        noQaCardCount: 0,
        qaPhraseCount,
      };
    }
    return item;
  });
  const canUseBaseStatsTotal = !term
    && (!qaStatus || qaStatus === "all")
    && (!cardType || cardType === "all")
    && !openStatus
    && !trustStatus;
  const skipExactCount = false;
  let countRow = null;
  if (canUseStatsTotal) {
    platformStats = mapStatsForQaStatus(await loadKnowledgePlatformStatsFromMysql(statsPlatformIds));
    const listStats = listStatsPlatformIds.length
      ? mapStatsForQaStatus(await loadKnowledgePlatformStatsFromMysql(listStatsPlatformIds))
      : platformStats;
    countRow = {
      total: listStats.reduce((sum, item) => sum + Number(item.knowledgeCount || 0), 0),
    };
  } else if (!skipExactCount) {
    if (term) {
      // 搜索时跳过逐平台 MATCH+GROUP BY 统计，直接使用缓存统计表（毫秒级），避免搜索被统计拖慢
      platformStats = mapStatsForQaStatus(await loadKnowledgePlatformStatsFromMysql(statsPlatformIds));
    } else {
      platformStats = mapStatsForQaStatus(await loadGroupedPlatformStats());
    }
    if (!term) {
      const listFilter = new Set(listStatsPlatformIds.map(String));
      countRow = {
        total: platformStats
          .filter((item) => !listFilter.size || listFilter.has(String(item.platformId)))
          .reduce((sum, item) => sum + Number(item.knowledgeCount || 0), 0),
      };
    } else {
      [[countRow]] = await db.query(`SELECT COUNT(*) AS total FROM ${searchFrom} WHERE ${whereSql}`, params);
    }
  }
  const shopFirstSql = useSearchIdx ? "c.card_type = 'SHOP' DESC" : "c.is_shop DESC";
  const orderSql = term
    ? (useSearchScore ? `${scoreSql} DESC, ${shopFirstSql}, c.last_updated_at DESC` : `${shopFirstSql}, c.last_updated_at DESC`)
    : "c.is_shop DESC, c.last_updated_at DESC, c.sort_at DESC";
  const orderClause = orderSql ? `ORDER BY ${orderSql}` : "";
  const listSelectCols = useSearchIdx
    ? `c.platform_id AS platformId, c.platform_label AS platformLabel, c.card_id AS cardId,
       c.card_title AS cardTitle, c.card_type AS cardType, c.if_open AS ifOpen,
       c.if_believable AS ifBelievable, c.labels_json AS labelsJson,
       c.last_updated_at AS lastUpdatedAt, c.sort_at AS sortAt,
       c.qa_count AS qaCount, c.non_qa_count AS nonQaCount, c.chunk_count AS chunkCount`
    : `c.platform_id AS platformId, c.platform_label AS platformLabel, c.card_id AS cardId,
       c.card_title AS cardTitle, c.card_type AS cardType, c.if_open AS ifOpen,
       c.if_believable AS ifBelievable, c.labels_json AS labelsJson,
       c.last_updated_at AS lastUpdatedAt, c.sort_at AS sortAt,
       c.qa_count AS qaCount, c.non_qa_count AS nonQaCount, c.chunk_count AS chunkCount,
       c.q_text AS q, c.a_text AS a, c.preview_text AS preview`;
  const [rows] = await db.query(`
    SELECT ${listSelectCols}
    FROM ${fromClause}
    WHERE ${whereSql}
    ${orderClause}
    LIMIT ? OFFSET ?
  `, [...params, ...scoreParams, safePageSize, offset]);
  if (rows.length) {
    const refs = rows.map((row) => [row.platformId, row.cardId]);
    if (useSearchIdx) {
      const [cacheRows] = await db.query(`
        SELECT platform_id AS platformId, card_id AS cardId,
               q_text AS q, a_text AS a, preview_text AS preview
        FROM knowledge_card_list_cache
        WHERE (platform_id, card_id) IN (${refs.map(() => "(?, ?)").join(",")})
      `, refs.flat());
      const cacheMap = new Map(cacheRows.map((row) => [row.platformId + "\u0000" + row.cardId, row]));
      for (const row of rows) {
        const detail = cacheMap.get(row.platformId + "\u0000" + row.cardId);
        row.q = detail?.q || "";
        row.a = detail?.a || "";
        row.preview = detail?.preview || "";
      }
    }
    const needRawRows = rows.filter((row) =>
      !row.q || !row.a || !row.preview || !row.cardTitle
      || row.qaCount == null || row.nonQaCount == null || row.chunkCount == null
    );
    if (needRawRows.length) {
      const rawRefs = needRawRows.map((row) => [row.platformId, row.cardId]);
      const [rawRows] = await db.query(`
        SELECT platform_id AS platformId, card_id AS cardId, raw_json AS rawJson
        FROM knowledge_cards
        WHERE (platform_id, card_id) IN (${rawRefs.map(() => "(?, ?)").join(",")})
      `, rawRefs.flat());
      const rawMap = new Map(rawRows.map((row) => [row.platformId + "\u0000" + row.cardId, row]));
      for (const row of needRawRows) {
        const detail = rawMap.get(row.platformId + "\u0000" + row.cardId);
        if (detail) row.rawJson = detail.rawJson;
      }
    }
  }

  const total = skipExactCount
    ? offset + rows.length + (rows.length >= safePageSize ? safePageSize : 0)
    : Number(countRow?.total || 0);
  if (!platformStats.length) {
    platformStats = mapStatsForQaStatus(await loadKnowledgePlatformStatsFromMysql(statsPlatformIds));
  }
  if (!platformStats.length && platformId && platformId !== "all") {
    platformStats = [{
      platformId,
      platformLabel: rows[0]?.platformLabel || platformId,
      knowledgeCount: total,
      noQaCardCount: qaStatus === "non_qa" ? total : 0,
      qaPhraseCount: 0,
    }];
  }
  const noQaTotal = qaStatus === "non_qa"
    ? platformStats.reduce((sum, item) => sum + Number(item.knowledgeCount || 0), 0)
    : (qaStatus === "qa"
      ? 0
      : platformStats.reduce((sum, item) => sum + Number(item.noQaCardCount || 0), 0));
  const totals = {
    knowledgeCount: platformStats.reduce((sum, item) => sum + Number(item.knowledgeCount || 0), 0),
    noQaCardCount: noQaTotal,
    qaCardCount: platformStats.reduce((sum, item) =>
      sum + Math.max(0, Number(item.knowledgeCount || 0) - Number(item.noQaCardCount || 0)), 0),
    qaPhraseCount: platformStats.reduce((sum, item) => sum + Number(item.qaPhraseCount || 0), 0),
  };
  const result = {
    page: safePage,
    pageSize: safePageSize,
    total,
    approximateTotal: skipExactCount,
    items: rows.map(mysqlListItemFromRow),
  };
  if (includeStats) {
    result.stats = {
      all: totals,
      byPlatform: platformStats,
      typeValues: ["SHOP", "PRODUCT", "CHAT"],
    };
  }
  return result;
}

function mysqlConditionValueCount(value) {
  if (Array.isArray(value)) return value.filter((item) => item != null).length;
  if (value && typeof value === "object") return 1;
  return value ? 1 : 0;
}

function mysqlConditionDetailList(value, formatter) {
  const list = Array.isArray(value) ? value.filter((item) => item != null) : [value].filter((item) => item != null);
  return list
    .map((item) => String(formatter(item) || "").trim())
    .filter(Boolean);
}

function mysqlFormatSpu(item) {
  if (item && typeof item === "object") {
    return `商品ID ${item.id || item.spuId || item.productId || JSON.stringify(item)}`;
  }
  return `商品ID ${item}`;
}

function mysqlFormatShop(item) {
  if (item && typeof item === "object") {
    return `店铺ID ${item.thirdShopId || item.id || JSON.stringify(item)}`;
  }
  return `店铺ID ${item}`;
}

function mysqlFormatRule(item) {
  if (item && typeof item === "object") {
    const text = `${item.field || "字段"} ${item.condition || ""} ${Array.isArray(item.keywords) ? item.keywords.join("、") : ""}`.trim();
    return text || JSON.stringify(item);
  }
  return String(item);
}

// 从 raw_json（完整上游卡片 JSON）计算探域条件行，供「探域条件」板块展示
function mysqlConditionRows(raw) {
  if (!raw || typeof raw !== "object") return [];
  const rows = [];
  const addRow = (scope, type, value, formatter, limit) => {
    const count = mysqlConditionValueCount(value);
    if (!count) return;
    const details = mysqlConditionDetailList(value, formatter);
    const safeLimit = Math.max(1, Number(limit || 3));
    const fullInline = details.join("；");
    const needsFull = details.length > safeLimit || fullInline.length > 180;
    const text = needsFull
      ? details.slice(0, safeLimit).join("；") + (details.length > safeLimit ? `；等 ${details.length} 个` : "")
      : fullInline;
    rows.push({ scope, type, count, text, fullText: needsFull ? details.join("\n") : "" });
  };
  const addBlock = (scope, condition) => {
    if (!condition || typeof condition !== "object") return;
    addRow(scope, "spu", condition.spu, mysqlFormatSpu, 3);
    addRow(scope, "group", condition.productGroupId, (item) => `分组ID ${item}`, 4);
    addRow(scope, "rule", condition.rules, mysqlFormatRule, 3);
    addRow(scope, "seller", condition.sellerGroup, (item) => `客服组 ${typeof item === "object" ? JSON.stringify(item) : item}`, 3);
    addRow(scope, "shop", condition.shop, mysqlFormatShop, 4);
    addRow(scope, "platform", condition.platform, (item) => `平台 ${typeof item === "object" ? JSON.stringify(item) : item}`, 4);
  };
  addBlock("in", raw.includeCondition);
  addBlock("ex", raw.excludeCondition);
  addRow("pc", "product", raw.productCondition, mysqlFormatSpu, 1);
  return rows;
}

const productGroupNameCache = new Map();
const productGroupNameCacheTtlMs = 30 * 60 * 1000;
const productGroupNameFailTtlMs = 2 * 60 * 1000;

// 按平台拉取「指定商品分组」id -> 名称 映射（探域后台接口），带内存缓存
async function fetchProductGroupNameMap(platformId) {
  const cached = productGroupNameCache.get(platformId);
  if (cached && Date.now() - cached.at < (cached.ok ? productGroupNameCacheTtlMs : productGroupNameFailTtlMs)) {
    return cached.map;
  }
  const db = await mysqlPool();
  const [presets] = await db.query(
    "SELECT extension_cookie, config_cookie FROM cookie_presets WHERE platform_id = ? LIMIT 1",
    [platformId],
  );
  const preset = presets[0] || {};
  const cookie = String(preset.extension_cookie || "").trim() || String(preset.config_cookie || "").trim();
  const map = {};
  let ok = false;
  if (cookie) {
    try {
      const resp = await fetch("https://agent.tanyuai.com/api/copilot/product-group/group-list", {
        headers: {
          cookie,
          "content-type": "application/json",
          referer: "https://agent.tanyuai.com/v2/agent-builder/knowledge-base",
          "user-agent": "Mozilla/5.0",
        },
        signal: AbortSignal.timeout(15000),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.code === 1 && Array.isArray(data.data)) {
          for (const group of data.data) {
            if (group && group.id) {
              const name = String(group.name || "").trim();
              if (name) map[String(group.id)] = name;
            }
          }
          ok = true;
        }
      }
    } catch {
      // 网络或接口异常时保持空映射，短暂负缓存后自动重试
    }
  }
  productGroupNameCache.set(platformId, { at: Date.now(), map, ok });
  return map;
}

// 把探域条件行里的「分组ID xxx」替换为后台分组名称；拉不到名称时保留原样降级
export async function applyProductGroupNamesToRows(platformId, rows) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  if (!rows.some((row) => row && row.type === "group")) return rows;
  const map = await fetchProductGroupNameMap(platformId);
  const names = Object.keys(map);
  if (!names.length) return rows;
  const replaceGroupIds = (text) =>
    String(text == null ? "" : text).replace(/分组ID\s+([0-9a-zA-Z]+)/g, (whole, id) => map[id] || whole);
  return rows.map((row) => {
    if (!row || row.type !== "group") return row;
    return {
      ...row,
      text: replaceGroupIds(row.text),
      fullText: replaceGroupIds(row.fullText),
    };
  });
}

async function buildKnowledgeCardDetailFromRows(platformId, card, chunkRows) {
  let normalizedChunks = (Array.isArray(chunkRows) ? chunkRows : []).map((chunk) => {
    const base = { ...chunk, chunkIndex: Number(chunk.chunkIndex || 0) };
    // Lazy re-parse guard: if the stored row is not recognized as QA but the
    // raw content actually parses as Q/A with the current parser, fix it in
    // memory so the UI never shows empty/missing QA again.
    if (base.qaStatus !== "qa" || !base.q || !base.a) {
      const parsed = base.rawContent ? parseKnowledgeQA(base.rawContent) : null;
      if (parsed) {
        base.q = parsed.q || "";
        base.a = parsed.a || "";
        base.qaStatus = "qa";
      }
    }
    if (base.oaFlag == null) {
      base.oaFlag = (base.qaStatus === "qa" || base.q || base.a) ? 1 : 0;
    }
    return base;
  });
  const raw = safeJson(card.rawJson, {});
  if (!normalizedChunks.length) {
    normalizedChunks = mysqlChunksFromRawCard(raw);
  }
  const qaPairs = normalizedChunks
    .filter((chunk) => chunk.qaStatus === "qa" || chunk.q || chunk.a)
    .map((chunk, index) => ({
      pairNo: index + 1,
      chunkId: chunk.chunkId || "",
      chunkIndex: chunk.chunkIndex,
      q: chunk.q || "",
      a: chunk.a || "",
      rawContent: chunk.rawContent || "",
      oaFlag: Number(chunk.oaFlag || 0) ? 1 : 0,
    }));
  const nonQaChunks = normalizedChunks
    .filter((chunk) => !(chunk.qaStatus === "qa" || chunk.q || chunk.a))
    .map((chunk, index) => ({
      chunkNo: index + 1,
      chunkId: chunk.chunkId || "",
      chunkIndex: chunk.chunkIndex,
      rawContent: chunk.rawContent || "",
      oaFlag: Number(chunk.oaFlag || 0) ? 1 : 0,
    }));
  let conditionRows = Array.isArray(raw.conditionRows)
    ? raw.conditionRows
    : (Array.isArray(raw.conditionObjects) ? raw.conditionObjects : mysqlConditionRows(raw));
  conditionRows = await applyProductGroupNamesToRows(platformId, conditionRows);
  const firstQa = qaPairs[0] || null;
  const firstNonQa = nonQaChunks[0] || null;
  return {
    ...card,
    ifOpen: Boolean(card.ifOpen),
    ifBelievable: Boolean(card.ifBelievable),
    deleted: Boolean(card.deleted),
    labels: safeJson(card.labelsJson, []),
    cardTitle: card.cardTitle || mysqlPickKnowledgeTitle(raw),
    raw,
    chunks: normalizedChunks,
    qaPairs,
    nonQaChunks,
    conditionRows,
    hasQa: qaPairs.length > 0,
    qaCount: qaPairs.length,
    nonQaCount: nonQaChunks.length,
    chunkCount: normalizedChunks.length,
    q: firstQa?.q || "",
    a: firstQa?.a || "",
    preview: firstQa?.q || firstNonQa?.rawContent || normalizedChunks[0]?.rawContent || "",
  };
}

export async function getKnowledgeCardDetailFromMysql(platformId, cardId) {
  const db = await mysqlPool();
  const [[card]] = await db.query(`
    SELECT platform_id AS platformId, platform_label AS platformLabel, card_id AS cardId,
           card_title AS cardTitle, card_type AS cardType, if_open AS ifOpen,
           if_believable AS ifBelievable, labels_json AS labelsJson, last_updated_at AS lastUpdatedAt,
           deleted, sort_at AS sortAt, raw_json AS rawJson
    FROM knowledge_cards
    WHERE platform_id = ? AND card_id = ?
    LIMIT 1
  `, [platformId, cardId]);
  if (!card) return null;
  const [chunks] = await db.query(`
    SELECT chunk_id AS chunkId, chunk_index AS chunkIndex, raw_content AS rawContent,
           q_text AS q, a_text AS a, qa_status AS qaStatus
    FROM knowledge_chunks
    WHERE platform_id = ? AND card_id = ?
    ORDER BY chunk_index, chunk_id
  `, [platformId, cardId]);
  return buildKnowledgeCardDetailFromRows(platformId, card, chunks);
}

// ??????????????? IN ????????????
export async function getKnowledgeCardsDetailFromMysql(refs) {
  const list = (Array.isArray(refs) ? refs : [])
    .map((ref) => ({
      platformId: String(ref?.platformId || "").trim(),
      cardId: String(ref?.cardId || "").trim(),
    }))
    .filter((ref) => ref.platformId && ref.cardId);
  if (!list.length) return [];
  const db = await mysqlPool();
  const byPlatform = new Map();
  for (const ref of list) {
    if (!byPlatform.has(ref.platformId)) byPlatform.set(ref.platformId, []);
    byPlatform.get(ref.platformId).push(ref.cardId);
  }
  const results = [];
  for (const [platformId, cardIds] of byPlatform) {
    const placeholders = cardIds.map(() => "?").join(",");
    const [cards] = await db.query(`
      SELECT platform_id AS platformId, platform_label AS platformLabel, card_id AS cardId,
             card_title AS cardTitle, card_type AS cardType, if_open AS ifOpen,
             if_believable AS ifBelievable, labels_json AS labelsJson, last_updated_at AS lastUpdatedAt,
             deleted, sort_at AS sortAt, raw_json AS rawJson
      FROM knowledge_cards
      WHERE platform_id = ? AND card_id IN (${placeholders})
    `, [platformId, ...cardIds]);
    if (!cards.length) continue;
    const [chunks] = await db.query(`
      SELECT card_id AS cardId, chunk_id AS chunkId, chunk_index AS chunkIndex, raw_content AS rawContent,
             q_text AS q, a_text AS a, qa_status AS qaStatus
      FROM knowledge_chunks
      WHERE platform_id = ? AND card_id IN (${placeholders})
      ORDER BY chunk_index, chunk_id
    `, [platformId, ...cardIds]);
    const chunkByCard = new Map();
    for (const chunk of chunks) {
      const key = String(chunk.cardId || "");
      if (!key) continue;
      if (!chunkByCard.has(key)) chunkByCard.set(key, []);
      chunkByCard.get(key).push(chunk);
    }
    for (const card of cards) {
      const detail = await buildKnowledgeCardDetailFromRows(platformId, card, chunkByCard.get(String(card.cardId || "")) || []);
      if (detail) results.push(detail);
    }
  }
  return results;
}

export async function mysqlStatus() {
  const config = await loadMysqlConfig();
  const ready = await mysqlReady();
  let counts = null;
  if (ready) {
    const db = await mysqlPool();
    const [[cookieCount]] = await db.query("SELECT COUNT(*) AS count FROM cookie_presets");
    const stats = await loadKnowledgeDashboardStatsFromMysql();
    counts = {
      knowledgeCards: Number(stats.all.knowledgeCount || 0),
      noQaCards: Number(stats.all.noQaCardCount || 0),
      qaCards: Number(stats.all.qaCardCount || 0),
      qaPhrases: Number(stats.all.qaPhraseCount || 0),
      cookiePresets: Number(cookieCount.count || 0),
      statsUpdatedAt: stats.all.updatedAt || null,
    };
  }
  return {
    enabled: config.enabled,
    host: config.host,
    port: config.port,
    database: config.database,
    ready,
    counts,
  };
}

function cleanText(value) {
  return String(value ?? "").replace(/\u00a0/g, " ").trim();
}

function compactDisplayText(value, limit = 900) {
  const text = normalizeKnowledgeText(value).replace(/\n{3,}/g, "\n\n");
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

// 清理单行买家问法：去掉 markdown 强调/前缀 Q/买家咨询 等，返回干净的问法文本
export function extractBuyerQuestionLines(raw) {
  const text = normalizeKnowledgeText(raw);
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  const qLines = [];
  let inAnswer = false;
  for (const line of lines) {
    if (/^(?:[AaＡａ]|回复|答|回答|你)\s*[:：;；、.．]/.test(line)) {
      inAnswer = true;
      continue;
    }
    if (inAnswer) continue;
    if (/^(?:[QqＱｑ]\s*[;:：；、]?|买家咨询|买家|买加)/.test(line)) qLines.push(line);
  }
  return cleanBuyerQuestionLines(qLines.join("\n"));
}

export function cleanBuyerQuestionLines(value) {
  const seen = new Set();
  const out = [];
  for (const part of String(value || "").split(/[\/\n；;，,、]+/)) {
    let item = cleanQuestionLine(part).replace(/\s+/g, " ");
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.join("\n");
}

export function rawContentChunks(raw) {
  return (Array.isArray(raw?.content) ? raw.content : [])
    .map((chunk, index) => {
      const rawContent = normalizeKnowledgeText(chunk?.content);
      if (!rawContent && !chunk?.id) return null;
      const parsed = rawContent ? parseKnowledgeQA(rawContent) : null;
      return {
        chunkId: chunk?.id || `${raw?.id || "raw"}:${chunk?.index ?? index + 1}`,
        chunkIndex: Number(chunk?.index ?? index + 1) || index + 1,
        rawContent,
        q: parsed?.q || "",
        a: parsed?.a || "",
        qaStatus: parsed ? "qa" : "non_qa",
      };
    })
    .filter(Boolean);
}

function mysqlChunksFromRawCard(raw) {
  return rawContentChunks(raw).map((chunk) => ({
    chunkId: chunk.chunkId,
    chunkIndex: chunk.chunkIndex,
    rawContent: chunk.rawContent,
    q: chunk.q,
    a: chunk.a,
    qaStatus: chunk.qaStatus,
  }));
}

function mysqlPickKnowledgeTitle(raw) {
  const directCandidates = [
    raw?.title,
    raw?.cardTitle,
    raw?.knowledgeTitle,
    raw?.knowledgeName,
    raw?.cardName,
    raw?.name,
    raw?.basicInfo?.title,
    raw?.basicInfo?.name,
    raw?.baseInfo?.title,
    raw?.baseInfo?.name,
  ];
  for (const value of directCandidates) {
    const title = cleanText(value);
    if (title) return title;
  }
  for (const chunk of rawContentChunks(raw).slice(0, 3)) {
    const text = normalizeKnowledgeText(chunk.rawContent);
    if (chunk.q) {
      const firstQuestion = cleanText(String(chunk.q).split(/\n/).find(Boolean) || "");
      if (firstQuestion) return firstQuestion.slice(0, 80);
    }
    const heading = text.match(/^\s*#{1,6}\s*([^\n#]{2,80})/);
    if (heading?.[1]) return cleanText(heading[1]).replace(/[：:]\s*$/, "");
    const bracketTitle = text.match(/^\s*[【\[]([^】\]\n]{2,80})[】\]]/);
    if (bracketTitle?.[1]) return cleanText(bracketTitle[1]);
    const firstLine = text.split(/\n/).map((line) => cleanText(line)).find(Boolean);
    if (firstLine && firstLine.length <= 80 && !/^Q\s*[:：]/i.test(firstLine)) {
      return firstLine.replace(/^[-*]\s*/, "").replace(/[：:]\s*$/, "");
    }
  }
  return "";
}

function mysqlListItemFromRow(row) {
  const needRaw = !row.q || !row.a || !row.preview || !row.cardTitle
    || row.qaCount == null || row.nonQaCount == null || row.chunkCount == null;
  let raw = null;
  let rawChunks = null;
  if (needRaw) {
    raw = safeJson(row.rawJson, {});
    rawChunks = rawContentChunks(raw);
  }
  const firstQa = rawChunks ? (rawChunks.find((chunk) => chunk.qaStatus === "qa") || null) : null;
  const firstChunk = rawChunks ? (rawChunks[0] || null) : null;
  const q = row.q || firstQa?.q || "";
  const a = row.a || firstQa?.a || "";
  const preview = row.preview || firstQa?.rawContent || firstChunk?.rawContent || "";
  const labels = safeJson(row.labelsJson, []);
  const qaCount = rawChunks?.length
    ? rawChunks.filter((chunk) => chunk.qaStatus === "qa").length
    : Number(row.qaCount ?? (q || a ? 1 : 0));
  const nonQaCount = rawChunks?.length
    ? rawChunks.filter((chunk) => chunk.qaStatus !== "qa").length
    : Number(row.nonQaCount ?? (q || a ? 0 : (preview ? 1 : 0)));
  const { rawJson, ...publicRow } = row;
  return {
    ...publicRow,
    cardTitle: row.cardTitle || (raw ? mysqlPickKnowledgeTitle(raw) : ""),
    ifOpen: Boolean(row.ifOpen),
    ifBelievable: Boolean(row.ifBelievable),
    labels,
    q: compactDisplayText(q, 520),
    a: compactDisplayText(a, 520),
    preview: compactDisplayText(preview, 520),
    qaCount,
    nonQaCount,
    chunkCount: rawChunks?.length || Number(row.chunkCount ?? (preview ? 1 : 0)),
    platformNo: Number(row.platformNo || 0),
    globalNo: Number(row.globalNo || 0),
  };
}

function mysqlDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 23).replace("T", " ");
}

function mysqlBooleanSearchTerm(term) {
  const tokens = String(term || "")
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/[+\-<>()~*"@]/g, " ").trim())
    .filter(Boolean);
  if (!tokens.length) return String(term || "").trim();
  return tokens.map((token) => `+${token}*`).join(" ");
}

function mysqlNgramBooleanSearchTerm(term) {
  const tokens = String(term || "")
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/[+\-<>()~*"@]/g, " ").trim())
    .filter(Boolean);
  if (!tokens.length) return String(term || "").trim();
  return tokens.map((token) => `+${token}*`).join(" ");
}

function mysqlLikePattern(term, { prefixOnly = false } = {}) {
  const escaped = String(term || "").replace(/[\\%_]/g, "\\$&");
  return prefixOnly ? `${escaped}%` : `%${escaped}%`;
}

function safeJson(value, fallback) {
  if (value == null || value === "") return fallback;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
