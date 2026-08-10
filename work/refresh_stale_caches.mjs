// One-time: find cards whose list cache is stale after chunk repair, then
// refresh list/search cache in small batches (safe redo usage, restartable).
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

async function collectStale() {
  await conn.query("SET SESSION group_concat_max_len = 1048576");
  await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_first_qa");
  await conn.query(`
    CREATE TEMPORARY TABLE tmp_first_qa AS
    SELECT platform_id, card_id,
      SUBSTRING_INDEX(GROUP_CONCAT(q_text ORDER BY chunk_index, chunk_id SEPARATOR '\x1f'), '\x1f', 1) AS first_q,
      SUBSTRING_INDEX(GROUP_CONCAT(a_text ORDER BY chunk_index, chunk_id SEPARATOR '\x1f'), '\x1f', 1) AS first_a
    FROM knowledge_chunks
    WHERE qa_status = 'qa'
    GROUP BY platform_id, card_id
  `);
  await conn.query("ALTER TABLE tmp_first_qa ADD PRIMARY KEY (platform_id, card_id)");
  const [rows] = await conn.query(`
    SELECT lc.platform_id, lc.card_id
    FROM knowledge_card_list_cache lc
    LEFT JOIN tmp_first_qa t ON t.platform_id = lc.platform_id AND t.card_id = lc.card_id
    WHERE COALESCE(t.first_q, '') <> COALESCE(lc.q_text, '')
       OR COALESCE(t.first_a, '') <> COALESCE(lc.a_text, '')
       OR (SELECT COUNT(*) FROM knowledge_chunks k
            WHERE k.platform_id = lc.platform_id AND k.card_id = lc.card_id AND k.qa_status = 'qa') <> lc.qa_count
       OR (SELECT COUNT(*) FROM knowledge_chunks k
            WHERE k.platform_id = lc.platform_id AND k.card_id = lc.card_id AND k.qa_status <> 'qa') <> lc.non_qa_count
  `);
  return rows.map((r) => ({ platformId: r.platform_id, cardId: r.card_id }));
}

let refs = [];
if (fs.existsSync(refsFile)) {
  try {
    refs = JSON.parse(fs.readFileSync(refsFile, "utf8"));
    console.log("resumed from", refsFile, "count =", refs.length);
  } catch {
    refs = [];
  }
}
if (!refs.length) {
  refs = await collectStale();
  fs.writeFileSync(refsFile, JSON.stringify(refs, null, 2));
  console.log("collected stale refs:", refs.length, "elapsed", Math.round((Date.now() - start) / 1000) + "s");
} else {
  console.log("using existing refs:", refs.length);
}

const BATCH = 300;
let done = 0;
for (let i = 0; i < refs.length; i += BATCH) {
  const slice = refs.slice(i, i + BATCH);
  try {
    await refreshKnowledgeListCacheToMysql(slice);
    done += slice.length;
    if (done % 3000 < BATCH || done >= refs.length) {
      console.log("refreshed", done, "/", refs.length, "elapsed", Math.round((Date.now() - start) / 1000) + "s");
    }
  } catch (err) {
    console.error("batch failed at", i, err?.message || err);
    fs.writeFileSync(refsFile, JSON.stringify(refs.slice(i), null, 2));
    process.exit(1);
  }
}
await conn.end();
console.log("ALL DONE, refreshed", done, "cards, elapsed", Math.round((Date.now() - start) / 1000) + "s");
