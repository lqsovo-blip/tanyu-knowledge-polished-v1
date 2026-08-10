import mysql from "mysql2/promise";
import fs from "node:fs";
import path from "node:path";
import { loadMysqlConfig } from "./mysql_db.mjs";
const cfg = await loadMysqlConfig();
const conn = await mysql.createConnection({ host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password, database: cfg.database, charset: "utf8mb4" });
const t0 = Date.now();
await conn.query("SET SESSION group_concat_max_len = 1048576");
await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_first_qa");
await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_chunk_stats");
console.log("building tmp_first_qa ...");
await conn.query(`
  CREATE TEMPORARY TABLE tmp_first_qa AS
  SELECT platform_id, card_id,
    SUBSTRING_INDEX(GROUP_CONCAT(q_text ORDER BY chunk_index, chunk_id SEPARATOR '\x1f'), '\x1f', 1) AS first_q,
    SUBSTRING_INDEX(GROUP_CONCAT(a_text ORDER BY chunk_index, chunk_id SEPARATOR '\x1f'), '\x1f', 1) AS first_a
  FROM knowledge_chunks
  WHERE qa_status = 'qa'
  GROUP BY platform_id, card_id
`);
console.log("tmp_first_qa done", Math.round((Date.now()-t0)/1000) + "s");
await conn.query("ALTER TABLE tmp_first_qa ADD PRIMARY KEY (platform_id, card_id)");
console.log("building tmp_chunk_stats ...");
await conn.query(`
  CREATE TEMPORARY TABLE tmp_chunk_stats AS
  SELECT platform_id, card_id,
    SUM(qa_status = 'qa') AS qa_count,
    SUM(qa_status <> 'qa') AS non_qa_count,
    COUNT(*) AS chunk_count
  FROM knowledge_chunks
  GROUP BY platform_id, card_id
`);
console.log("tmp_chunk_stats done", Math.round((Date.now()-t0)/1000) + "s");
await conn.query("ALTER TABLE tmp_chunk_stats ADD PRIMARY KEY (platform_id, card_id)");
console.log("joining ...");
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
console.log("stale count:", rows.length, "elapsed", Math.round((Date.now()-t0)/1000) + "s");
fs.writeFileSync(path.join(process.cwd(), "work", "stale_cache_refs.json"), JSON.stringify(rows.map(r => ({ platformId: r.platform_id, cardId: r.card_id })), null, 2));
await conn.end();
console.log("saved refs file");
