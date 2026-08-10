// rebuild_search_idx_fast_v2.mjs - batch rebuild knowledge_search_idx (fast, no giant transaction)
import mysql from "mysql2/promise";
import fs from "node:fs";

const cfg = JSON.parse(fs.readFileSync(new URL("./tanyu_mysql.local.json", import.meta.url), "utf8"));
const db = await mysql.createConnection({ ...cfg, multipleStatements: true });
const log = (msg) => console.log(new Date().toISOString() + " " + msg);

const force = process.argv.includes("--force");
const skipDrop = process.argv.includes("--skip-drop");
const BATCH = 20000;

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
    await db.query("SET SESSION group_concat_max_len = 1000000");

    log("backfill start (batch=" + BATCH + ")");
    const t0 = Date.now();
    let inserted = 0;
    let cursorPlatform = null;
    let cursorCard = null;
    while (true) {
      const params = cursorPlatform === null ? [BATCH] : [cursorPlatform, cursorPlatform, cursorCard, BATCH];
      const where = cursorPlatform === null
        ? "c.deleted = 0"
        : "c.deleted = 0 AND (c.platform_id > ? OR (c.platform_id = ? AND c.card_id > ?))";
      const [r] = await db.query(`
        INSERT INTO knowledge_search_idx
          (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
           labels_json, last_updated_at, deleted, sort_at, qa_count, non_qa_count, chunk_count,
           search_text)
        SELECT
          c.platform_id, c.card_id, c.platform_label, c.card_title, c.card_type,
          c.if_open, c.if_believable, c.labels_json, c.last_updated_at, c.deleted, c.sort_at,
          c.qa_count, c.non_qa_count, c.chunk_count,
          LEFT(CONCAT_WS('\n',
            COALESCE(c.card_title, ''),
            COALESCE(c.search_text, ''),
            (SELECT GROUP_CONCAT(k.raw_content SEPARATOR '\n')
               FROM knowledge_chunks k
              WHERE k.platform_id = c.platform_id AND k.card_id = c.card_id
              ORDER BY k.chunk_index, k.chunk_id)
          ), 2000) AS search_text
        FROM knowledge_card_list_cache c
        WHERE ${where}
        ORDER BY c.platform_id, c.card_id
        LIMIT ?`, params);
      inserted += r.affectedRows;
      log("batch rows=" + r.affectedRows + " total=" + inserted + " elapsed=" + Math.round((Date.now() - t0) / 1000) + "s");
      if (r.affectedRows < BATCH) break;
      const [next] = await db.query(`
        SELECT platform_id, card_id FROM knowledge_card_list_cache c
        WHERE c.deleted = 0 AND (c.platform_id > ? OR (c.platform_id = ? AND c.card_id > ?))
        ORDER BY c.platform_id, c.card_id LIMIT 1`, [cursorPlatform, cursorPlatform, cursorCard]);
      if (!next.length) break;
      cursorPlatform = next[0].platform_id;
      cursorCard = next[0].card_id;
    }
    log("backfill done in " + (Date.now() - t0) + "ms total=" + inserted);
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

  const [[total]] = await db.query("SELECT COUNT(*) AS n FROM knowledge_search_idx");
  log("final rows: " + total.n);
  log("REBUILD ALL DONE");
} catch (e) {
  console.error("FATAL:", e);
  process.exitCode = 1;
} finally {
  await db.end();
}
