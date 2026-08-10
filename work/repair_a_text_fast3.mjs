import { mysqlPool, mysqlReady, ensureMysqlSchema, refreshKnowledgePlatformStatsToMysql, closeMysqlPool } from "./mysql_db.mjs";

async function main() {
  if (!(await mysqlReady())) throw new Error("MySQL not ready");
  await ensureMysqlSchema();
  const db = await mysqlPool();

  // ---- Find cache rows inconsistent with current chunks ----
  const [rows] = await db.query(`
    SELECT lc.platform_id AS platformId, lc.card_id AS cardId
    FROM knowledge_card_list_cache lc
    LEFT JOIN (
      SELECT platform_id, card_id, q_text, a_text
      FROM (
        SELECT platform_id, card_id, q_text, a_text,
               ROW_NUMBER() OVER (PARTITION BY platform_id, card_id ORDER BY chunk_index, chunk_id) AS rn
        FROM knowledge_chunks
        WHERE qa_status = 'qa'
      ) ranked
      WHERE rn = 1
    ) f ON f.platform_id = lc.platform_id AND f.card_id = lc.card_id
    WHERE (f.card_id IS NULL AND lc.qa_count > 0)
       OR (f.card_id IS NOT NULL AND (lc.qa_count = 0 OR lc.q_text <> f.q_text OR lc.a_text <> f.a_text))
  `);
  const cardRefs = new Map();
  for (const r of rows) cardRefs.set(r.platformId + "\u0000" + r.cardId, { platformId: r.platformId, cardId: r.cardId });
  console.log("inconsistent cache cards:", cardRefs.size);

  // Also include cards that have qa chunks but no cache row at all
  const [missing] = await db.query(`
    SELECT k.platform_id AS platformId, k.card_id AS cardId
    FROM knowledge_chunks k
    LEFT JOIN knowledge_card_list_cache lc ON lc.platform_id = k.platform_id AND lc.card_id = k.card_id
    WHERE k.qa_status = 'qa' AND lc.card_id IS NULL
    GROUP BY k.platform_id, k.card_id
  `);
  for (const r of missing) cardRefs.set(r.platformId + "\u0000" + r.cardId, { platformId: r.platformId, cardId: r.cardId });
  console.log("missing-cache qa cards:", missing.length, "total refs:", cardRefs.size);

  const refs = [...cardRefs.values()];
  if (!refs.length) {
    console.log("nothing to rebuild");
    await closeMysqlPool();
    return;
  }

  const conn = await db.getConnection();
  try {
    await conn.query("SET SESSION group_concat_max_len = 200000");
    await conn.query(`CREATE TEMPORARY TABLE tmp_card_refs (
      platform_id VARCHAR(64) NOT NULL,
      card_id VARCHAR(80) NOT NULL,
      PRIMARY KEY (platform_id, card_id)
    ) ENGINE=InnoDB`);
    const REF_BATCH = 5000;
    for (let i = 0; i < refs.length; i += REF_BATCH) {
      const batch = refs.slice(i, i + REF_BATCH);
      const ph = [], values = [];
      for (const r of batch) { ph.push("(?, ?)"); values.push(r.platformId, r.cardId); }
      await conn.query(`INSERT INTO tmp_card_refs (platform_id, card_id) VALUES ${ph.join(",")}`, values);
    }
    console.log("temp refs inserted:", refs.length);

    console.log("agg counts...");
    await conn.query(`
      CREATE TEMPORARY TABLE tmp_agg AS
      SELECT k.platform_id, k.card_id,
             SUM(CASE WHEN k.qa_status = 'qa' THEN 1 ELSE 0 END) AS qa_count,
             SUM(CASE WHEN k.qa_status = 'qa' THEN 0 ELSE 1 END) AS non_qa_count,
             COUNT(*) AS chunk_count
      FROM knowledge_chunks k
      JOIN tmp_card_refs t ON t.platform_id = k.platform_id AND t.card_id = k.card_id
      GROUP BY k.platform_id, k.card_id
    `);
    console.log("first qa...");
    await conn.query(`
      CREATE TEMPORARY TABLE tmp_first_qa AS
      SELECT platform_id, card_id, q_text, a_text FROM (
        SELECT k.platform_id, k.card_id, k.q_text, k.a_text,
               ROW_NUMBER() OVER (PARTITION BY k.platform_id, k.card_id ORDER BY k.chunk_index, k.chunk_id) AS rn
        FROM knowledge_chunks k
        JOIN tmp_card_refs t ON t.platform_id = k.platform_id AND t.card_id = k.card_id
        WHERE k.qa_status = 'qa'
      ) ranked WHERE rn = 1
    `);
    console.log("first any...");
    await conn.query(`
      CREATE TEMPORARY TABLE tmp_first_any AS
      SELECT platform_id, card_id, raw_content FROM (
        SELECT k.platform_id, k.card_id, k.raw_content,
               ROW_NUMBER() OVER (PARTITION BY k.platform_id, k.card_id ORDER BY k.chunk_index, k.chunk_id) AS rn
        FROM knowledge_chunks k
        JOIN tmp_card_refs t ON t.platform_id = k.platform_id AND t.card_id = k.card_id
      ) ranked WHERE rn = 1
    `);
    console.log("raw concat (truncated)...");
    await conn.query(`
      CREATE TEMPORARY TABLE tmp_raw_concat AS
      SELECT k.platform_id, k.card_id,
             LEFT(GROUP_CONCAT(k.raw_content ORDER BY k.chunk_index, k.chunk_id SEPARATOR '\n'), 2000) AS raw_text
      FROM knowledge_chunks k
      JOIN tmp_card_refs t ON t.platform_id = k.platform_id AND t.card_id = k.card_id
      GROUP BY k.platform_id, k.card_id
    `);
    console.log("temp aggregates ready");

    console.log("list cache insert...");
    await conn.query(`
      INSERT INTO knowledge_card_list_cache
        (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
         labels_json, last_updated_at, deleted, sort_at, qa_count, non_qa_count, chunk_count,
         q_text, a_text, preview_text, search_text)
      SELECT
        c.platform_id, c.card_id, c.platform_label, c.card_title, c.card_type,
        c.if_open, c.if_believable, c.labels_json, c.last_updated_at, c.deleted, c.sort_at,
        COALESCE(a.qa_count, 0), COALESCE(a.non_qa_count, 0), COALESCE(a.chunk_count, 0),
        COALESCE(fq.q_text, ''), COALESCE(fq.a_text, ''),
        COALESCE(fa.raw_content, ''),
        CONCAT_WS('\n', c.card_title, c.search_text, fq.q_text, fq.a_text, fa.raw_content)
      FROM knowledge_cards c
      JOIN tmp_card_refs t ON t.platform_id = c.platform_id AND t.card_id = c.card_id
      LEFT JOIN tmp_agg a ON a.platform_id = c.platform_id AND a.card_id = c.card_id
      LEFT JOIN tmp_first_qa fq ON fq.platform_id = c.platform_id AND fq.card_id = c.card_id
      LEFT JOIN tmp_first_any fa ON fa.platform_id = c.platform_id AND fa.card_id = c.card_id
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
    `);
    console.log("list cache done");

    console.log("search idx insert...");
    await conn.query(`
      INSERT INTO knowledge_search_idx
        (platform_id, card_id, platform_label, card_title, card_type, if_open, if_believable,
         labels_json, last_updated_at, deleted, sort_at, qa_count, non_qa_count, chunk_count,
         search_text)
      SELECT
        lc.platform_id, lc.card_id, lc.platform_label, lc.card_title, lc.card_type,
        lc.if_open, lc.if_believable, lc.labels_json, lc.last_updated_at, lc.deleted, lc.sort_at,
        lc.qa_count, lc.non_qa_count, lc.chunk_count,
        LEFT(CONCAT_WS('\n', COALESCE(kc.card_title, ''), COALESCE(kc.search_text, ''), COALESCE(rc.raw_text, '')), 2000)
      FROM knowledge_card_list_cache lc
      JOIN knowledge_cards kc ON kc.platform_id = lc.platform_id AND kc.card_id = lc.card_id
      JOIN tmp_card_refs t ON t.platform_id = lc.platform_id AND t.card_id = lc.card_id
      LEFT JOIN tmp_raw_concat rc ON rc.platform_id = lc.platform_id AND rc.card_id = lc.card_id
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
    `);
    console.log("search idx done");
    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_card_refs");
    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_agg");
    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_first_qa");
    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_first_any");
    await conn.query("DROP TEMPORARY TABLE IF EXISTS tmp_raw_concat");
  } finally {
    conn.release();
  }

  await refreshKnowledgePlatformStatsToMysql();
  console.log("platform stats refreshed");

  const [[v1]] = await db.query("SELECT COUNT(*) AS n FROM knowledge_chunks WHERE qa_status = 'qa' AND (q_text IS NULL OR q_text = '' OR a_text IS NULL OR a_text = '')");
  const [[v2]] = await db.query("SELECT COUNT(*) AS n FROM knowledge_card_list_cache WHERE qa_count > 0 AND (a_text IS NULL OR a_text = '')");
  console.log("VERIFY empty-qa chunks:", v1.n, "empty-a cached cards:", v2.n);
  console.log("DONE. cards refreshed:", refs.length);
  await closeMysqlPool();
}

main().catch((error) => { console.error(error); process.exit(1); });
