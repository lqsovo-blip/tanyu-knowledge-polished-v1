// rebuild_search_idx_fast.mjs — 快速重建 knowledge_search_idx（先批量写入，再 ALTER 建 ngram FULLTEXT）
import mysql from "mysql2/promise";
import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync(new URL("./tanyu_mysql.local.json", import.meta.url), "utf8"));
const db = await mysql.createConnection({ ...cfg, multipleStatements: true });
const log = (msg) => console.log(new Date().toISOString() + " " + msg);

const force = process.argv.includes("--force");
const skipDrop = process.argv.includes("--skip-drop");

try {
  const [[cnt]] = await db.query("SELECT COUNT(*) AS n FROM knowledge_search_idx");
  log("current rows: " + cnt.n + (force ? " (force rebuild)" : ""));

  if (force || Number(cnt.n) === 0) {
    if (!skipDrop) {
      log("dropping fulltext index if exists...");
      await db.query("ALTER TABLE knowledge_search_idx DROP INDEX ft_si_ngram").catch((e) => {
        log("drop index (maybe not exists): " + e.message);
      });
    }
    log("clearing table...");
    await db.query("DELETE FROM knowledge_search_idx");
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
      WHERE c.deleted = 0
    `);
    log("backfill done in " + (Date.now() - t0) + "ms");
  } else {
    log("already has " + cnt.n + " rows, skipping backfill (pass --force to rebuild)");
  }

  const [idxRows] = await db.query("SHOW INDEX FROM knowledge_search_idx WHERE Key_name = 'ft_si_ngram'");
  if (!idxRows.length) {
    log("building ngram fulltext index (this takes several minutes)");
    const t1 = Date.now();
    await db.query("ALTER TABLE knowledge_search_idx ADD FULLTEXT KEY ft_si_ngram (search_text) WITH PARSER ngram");
    log("fulltext index built in " + (Date.now() - t1) + "ms");
  } else {
    log("fulltext index exists");
  }

  log("refreshing platform stats...");
  const t2 = Date.now();
  const [[stats]] = await db.query(`
    SELECT platform_id, COUNT(*) AS n FROM knowledge_search_idx WHERE deleted = 0 GROUP BY platform_id
  `);
  log("stats rows: " + (stats ? 1 : 0) + " elapsed=" + (Date.now() - t2) + "ms");
  log("REBUILD ALL DONE");
} catch (e) {
  console.error("FATAL:", e);
  process.exitCode = 1;
} finally {
  await db.end();
}
