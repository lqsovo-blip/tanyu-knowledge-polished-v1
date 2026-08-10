// Find all stale list-cache cards (counts and/or first-qa q/a text), then
// refresh list/search cache in small batches. Restartable via refs file.
import mysql from "mysql2/promise";
import fs from "node:fs";
import path from "node:path";
import { loadMysqlConfig, refreshKnowledgeListCacheToMysql } from "./mysql_db.mjs";

const cfg = await loadMysqlConfig();
const conn = await mysql.createConnection({
  host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
  database: cfg.database, charset: "utf8mb4",
});
const refsFile = path.join(process.cwd(), "work", "stale_cache_refs.json");
const start = Date.now();
const log = (msg) => {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  process.stdout.write(line);
  try { fs.appendFileSync(path.join(process.cwd(), "work", "refresh_stale.log"), line); } catch {}
};

async function collectStale() {
  log("building tmp_first_qa ...");
  await conn.query("SET SESSION group_concat_max_len = 1048576");
  await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_first_qa");
  await conn.query(`
    CREATE TEMPORARY TABLE tmp_first_qa AS
    SELECT platform_id, card_id,
      SUBSTRING_INDEX(GROUP_CONCAT(q_text ORDER BY chunk_index, chunk_id SEPARATOR 0x1f), 0x1f, 1) AS first_q,
      SUBSTRING_INDEX(GROUP_CONCAT(a_text ORDER BY chunk_index, chunk_id SEPARATOR 0x1f), 0x1f, 1) AS first_a
    FROM knowledge_chunks
    WHERE qa_status = 'qa'
    GROUP BY platform_id, card_id
  `);
  log("tmp_first_qa done " + Math.round((Date.now()-start)/1000) + "s");
  await conn.query("ALTER TABLE tmp_first_qa ADD PRIMARY KEY (platform_id, card_id)");
  log("building tmp_chunk_stats ...");
  await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_chunk_stats");
  await conn.query(`
    CREATE TEMPORARY TABLE tmp_chunk_stats AS
    SELECT platform_id, card_id,
      SUM(qa_status = 'qa') AS qa_count,
      SUM(qa_status <> 'qa') AS non_qa_count,
      COUNT(*) AS chunk_count
    FROM knowledge_chunks GROUP BY platform_id, card_id
  `);
  log("tmp_chunk_stats done " + Math.round((Date.now()-start)/1000) + "s");
  await conn.query("ALTER TABLE tmp_chunk_stats ADD PRIMARY KEY (platform_id, card_id)");
  log("joining ...");
  const [rows] = await conn.query(`
    SELECT lc.platform_id, lc.card_id
    FROM knowledge_card_list_cache lc
    LEFT JOIN tmp_first_qa t ON t.platform_id = lc.platform_id AND t.card_id = lc.card_id
    LEFT JOIN tmp_chunk_stats s ON s.platform_id = lc.platform_id AND s.card_id = lc.card_id
    WHERE COALESCE(t.first_q, '') <> COALESCE(lc.q_text, '')
       OR COALESCE(t.first_a, '') <> COALESCE(lc.a_text, '')
       OR COALESCE(s.qa_count, 0) <> lc.qa_count
       OR COALESCE(s.non_qa_count, 0) <> lc.non_qa_count
       OR COALESCE(s.chunk_count, 0) <> lc.chunk_count
  `);
  log("stale count: " + rows.length + " elapsed " + Math.round((Date.now()-start)/1000) + "s");
  return rows.map((r) => ({ platformId: r.platform_id, cardId: r.card_id }));
}

let refs = [];
if (fs.existsSync(refsFile)) {
  try {
    refs = JSON.parse(fs.readFileSync(refsFile, "utf8"));
    log("resumed from refs file, count = " + refs.length);
  } catch { refs = []; }
}
if (!refs.length) {
  refs = await collectStale();
  fs.writeFileSync(refsFile, JSON.stringify(refs, null, 2));
  log("saved refs file");
}

const BATCH = 300;
let done = 0;
for (let i = 0; i < refs.length; i += BATCH) {
  const slice = refs.slice(i, i + BATCH);
  try {
    await refreshKnowledgeListCacheToMysql(slice);
    done += slice.length;
    if (done % 3000 < BATCH || done >= refs.length) {
      log("refreshed " + done + "/" + refs.length + " elapsed " + Math.round((Date.now()-start)/1000) + "s");
    }
  } catch (err) {
    log("batch failed at " + i + ": " + (err?.message || err));
    fs.writeFileSync(refsFile, JSON.stringify(refs.slice(i), null, 2));
    process.exit(1);
  }
}
await conn.end();
log("ALL DONE, refreshed " + done + " cards, elapsed " + Math.round((Date.now()-start)/1000) + "s");
