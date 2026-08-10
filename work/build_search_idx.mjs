// build_search_idx.mjs — create compact search index table, backfill, build ngram FULLTEXT
import mysql from "mysql2/promise";
import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync(new URL("./tanyu_mysql.local.json", import.meta.url), "utf8"));
const db = await mysql.createConnection({ ...cfg, multipleStatements: true });
const log = (msg) => console.log(new Date().toISOString() + " " + msg);

try {
  log("create table if not exists");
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

  log("check existing rows");
  const [[cnt]] = await db.query("SELECT COUNT(*) AS n FROM knowledge_search_idx");
  if (Number(cnt.n) === 0) {
    log("backfill start");
    await db.query("SET SESSION group_concat_max_len = 1000000");
    const t0 = Date.now();
    await db.query(`
      INSERT INTO knowledge_search_idx
        (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
         labels_json, last_updated_at, deleted, sort_at, qa_count, non_qa_count, chunk_count,
         search_text)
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
        c.qa_count,
        c.non_qa_count,
        c.chunk_count,
        LEFT(CONCAT_WS('\n',
          COALESCE(c.card_title, ''),
          COALESCE(c.search_text, ''),
          (SELECT GROUP_CONCAT(k.raw_content SEPARATOR '\n')
             FROM knowledge_chunks k
            WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id
            ORDER BY k.chunk_index, k.chunk_id)
        ), 2000) AS search_text
      FROM knowledge_card_list_cache c
    `);
    log("backfill done in " + (Date.now() - t0) + "ms");
  } else {
    log("already has " + cnt.n + " rows, skipping backfill");
  }

  log("check fulltext index");
  const [idxRows] = await db.query("SHOW INDEX FROM knowledge_search_idx WHERE Key_name = 'ft_si_ngram'");
  if (!idxRows.length) {
    log("building ngram fulltext index (this takes several minutes)");
    const t1 = Date.now();
    await db.query("ALTER TABLE knowledge_search_idx ADD FULLTEXT KEY ft_si_ngram (search_text) WITH PARSER ngram");
    log("fulltext index built in " + (Date.now() - t1) + "ms");
  } else {
    log("fulltext index exists");
  }
  log("DONE");
} catch (e) {
  console.error("FATAL:", e);
  process.exitCode = 1;
} finally {
  await db.end();
}
