import fs from "node:fs";

const file = "F:/codex/https-agent-tanyuai-com-v2-agent/work/mysql_db.mjs";
let src = fs.readFileSync(file, "utf8");

function replaceOnce(from, to, label) {
  const idx = src.indexOf(from);
  if (idx < 0) throw new Error("ANCHOR NOT FOUND: " + label);
  src = src.slice(0, idx) + to + src.slice(idx + from.length);
  console.log("OK: " + label);
}

// ===== Edit 1: schema — add knowledge_search_idx table after ft_list_search_ngram alter =====
replaceOnce(
  `  await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD FULLTEXT KEY ft_list_search_ngram (search_text) WITH PARSER ngram");`,
  `  await runCompatibleAlter(db, "ALTER TABLE knowledge_card_list_cache ADD FULLTEXT KEY ft_list_search_ngram (search_text) WITH PARSER ngram");
  await db.query(\`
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
  \`);
  await runCompatibleAlter(db, "ALTER TABLE knowledge_search_idx ADD FULLTEXT KEY ft_si_ngram (search_text) WITH PARSER ngram");`,
  "schema insert"
);

// ===== Edit 2: refreshKnowledgeListCacheToMysql — sync search_idx =====
replaceOnce(
  `  if (refs.length) {
    for (const [platformId, cardId] of refs) {
      await db.query(\`
        INSERT INTO knowledge_card_list_cache`,
  `  const siWhereSql = refs.length
    ? \`WHERE (lc.platform_id, lc.card_id) IN (\${refs.map(() => "(?, ?)").join(",")})\`
    : "";
  const siInsertSql = \`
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
      LEFT(CONCAT_WS('\\n',
        COALESCE(kc.card_title, ''),
        COALESCE(kc.search_text, ''),
        (SELECT GROUP_CONCAT(k.raw_content SEPARATOR '\\n')
           FROM knowledge_chunks k
          WHERE k.platform_id = lc.platform_id AND k.card_id = lc.card_id
          ORDER BY k.chunk_index, k.chunk_id)
      ), 2000) AS search_text
    FROM knowledge_card_list_cache lc
    JOIN knowledge_cards kc ON kc.platform_id = lc.platform_id AND kc.card_id = lc.card_id
    \${siWhereSql}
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
  \`;
  if (refs.length) {
    for (const [platformId, cardId] of refs) {
      await db.query(\`
        INSERT INTO knowledge_card_list_cache`,
  "refresh refs path start"
);

// after the refs loop: add search_idx sync before `return refs.length;`
replaceOnce(
  `      \`, [platformId, cardId]);
    }
    return refs.length;
  }`,
  `      \`, [platformId, cardId]);
    }
    await db.query(siInsertSql, params);
    return refs.length;
  }`,
  "refresh refs sync"
);

// full path: after cache INSERT ... ON DUPLICATE (the big one), before orphan delete, add search_idx sync
replaceOnce(
  `      search_text = VALUES(search_text)
  \`, params);
  if (!refs.length) {
    await db.query(\`
      DELETE l
      FROM knowledge_card_list_cache l
      LEFT JOIN knowledge_cards c
        ON c.platform_id = l.platform_id AND c.card_id = l.card_id
      WHERE c.card_id IS NULL
    \`);
  }
  return refs.length || 1;
}`,
  `      search_text = VALUES(search_text)
  \`, params);
  await db.query(siInsertSql, params);
  if (!refs.length) {
    await db.query(\`
      DELETE l
      FROM knowledge_card_list_cache l
      LEFT JOIN knowledge_cards c
        ON c.platform_id = l.platform_id AND c.card_id = l.card_id
      WHERE c.card_id IS NULL
    \`);
    await db.query(\`
      DELETE l
      FROM knowledge_search_idx l
      LEFT JOIN knowledge_cards c
        ON c.platform_id = l.platform_id AND c.card_id = l.card_id
      WHERE c.card_id IS NULL
    \`);
  }
  return refs.length || 1;
}`,
  "refresh full path sync"
);

// ===== Edit 3: queryKnowledgeCardsFromMysql =====
replaceOnce(
  `  const useLikeSearch = Boolean(term && !useNgramSearch && term.length <= 2);
  const searchLike = term ? mysqlLikePattern(term) : "";`,
  `  const useLikeSearch = Boolean(term && !useNgramSearch && term.length <= 2);
  const useSearchIdx = useNgramSearch;
  const searchFrom = useSearchIdx ? "knowledge_search_idx c" : "knowledge_card_list_cache c";
  const searchLike = term ? mysqlLikePattern(term) : "";`,
  "query useSearchIdx"
);

replaceOnce(
  `  const useSearchScore = Boolean(term);
  if (useSearchScore) {
    scoreSql = \`(CASE
      WHEN c.card_title = ? THEN 100000
      WHEN c.card_title LIKE ? THEN 90000
      WHEN c.q_text LIKE ? THEN 70000
      WHEN c.a_text LIKE ? THEN 50000
      WHEN c.preview_text LIKE ? THEN 30000
      ELSE 0
    END)\`;
    const prefixLike = mysqlLikePattern(term, { prefixOnly: true });
    scoreParams = [term, prefixLike, prefixLike, prefixLike, prefixLike];
  }`,
  `  const useSearchScore = Boolean(term);
  if (useSearchScore) {
    if (useSearchIdx) {
      scoreSql = \`(CASE
        WHEN c.card_title = ? THEN 100000
        WHEN c.card_title LIKE ? THEN 90000
        WHEN c.search_text LIKE ? THEN 50000
        ELSE 0
      END)\`;
      const prefixLike = mysqlLikePattern(term, { prefixOnly: true });
      scoreParams = [term, prefixLike, prefixLike];
    } else {
      scoreSql = \`(CASE
        WHEN c.card_title = ? THEN 100000
        WHEN c.card_title LIKE ? THEN 90000
        WHEN c.q_text LIKE ? THEN 70000
        WHEN c.a_text LIKE ? THEN 50000
        WHEN c.preview_text LIKE ? THEN 30000
        ELSE 0
      END)\`;
      const prefixLike = mysqlLikePattern(term, { prefixOnly: true });
      scoreParams = [term, prefixLike, prefixLike, prefixLike, prefixLike];
    }
  }`,
  "query scoreSql"
);

replaceOnce(
  `      FROM knowledge_card_list_cache c\${indexHint}
      WHERE \${statsWhereSql} AND c.platform_id = ?`,
  `      FROM \${searchFrom}\${indexHint}
      WHERE \${statsWhereSql} AND c.platform_id = ?`,
  "query grouped stats from"
);

replaceOnce(
  `      [[countRow]] = await db.query(\`SELECT COUNT(*) AS total FROM knowledge_card_list_cache c WHERE \${whereSql}\`, params);`,
  `      [[countRow]] = await db.query(\`SELECT COUNT(*) AS total FROM \${searchFrom} WHERE \${whereSql}\`, params);`,
  "query count from"
);

// list SELECT: replace full column list with conditional
replaceOnce(
  `  const [rows] = await db.query(\`
    SELECT c.platform_id AS platformId, c.platform_label AS platformLabel, c.card_id AS cardId,
           c.card_title AS cardTitle, c.card_type AS cardType, c.if_open AS ifOpen,
           c.if_believable AS ifBelievable, c.labels_json AS labelsJson,
           c.last_updated_at AS lastUpdatedAt, c.sort_at AS sortAt,
           c.qa_count AS qaCount, c.non_qa_count AS nonQaCount, c.chunk_count AS chunkCount,
           c.q_text AS q, c.a_text AS a, c.preview_text AS preview
    FROM knowledge_card_list_cache c
    WHERE \${whereSql}
    \${orderClause}
    LIMIT ? OFFSET ?
  \`, [...params, ...scoreParams, safePageSize, offset]);`,
  `  const listSelectCols = useSearchIdx
    ? \`c.platform_id AS platformId, c.platform_label AS platformLabel, c.card_id AS cardId,
       c.card_title AS cardTitle, c.card_type AS cardType, c.if_open AS ifOpen,
       c.if_believable AS ifBelievable, c.labels_json AS labelsJson,
       c.last_updated_at AS lastUpdatedAt, c.sort_at AS sortAt,
       c.qa_count AS qaCount, c.non_qa_count AS nonQaCount, c.chunk_count AS chunkCount\`
    : \`c.platform_id AS platformId, c.platform_label AS platformLabel, c.card_id AS cardId,
       c.card_title AS cardTitle, c.card_type AS cardType, c.if_open AS ifOpen,
       c.if_believable AS ifBelievable, c.labels_json AS labelsJson,
       c.last_updated_at AS lastUpdatedAt, c.sort_at AS sortAt,
       c.qa_count AS qaCount, c.non_qa_count AS nonQaCount, c.chunk_count AS chunkCount,
       c.q_text AS q, c.a_text AS a, c.preview_text AS preview\`;
  const [rows] = await db.query(\`
    SELECT \${listSelectCols}
    FROM \${searchFrom}
    WHERE \${whereSql}
    \${orderClause}
    LIMIT ? OFFSET ?
  \`, [...params, ...scoreParams, safePageSize, offset]);
  if (useSearchIdx && rows.length) {
    const refs = rows.map((row) => [row.platformId, row.cardId]);
    const [detailRows] = await db.query(\`
      SELECT platform_id AS platformId, card_id AS cardId,
             q_text AS q, a_text AS a, preview_text AS preview
      FROM knowledge_card_list_cache
      WHERE (platform_id, card_id) IN (\${refs.map(() => "(?, ?)").join(",")})
    \`, refs.flat());
    const detailMap = new Map(detailRows.map((row) => [row.platformId + "\\u0000" + row.cardId, row]));
    for (const row of rows) {
      const detail = detailMap.get(row.platformId + "\\u0000" + row.cardId);
      row.q = detail?.q || "";
      row.a = detail?.a || "";
      row.preview = detail?.preview || "";
    }
  }`,
  "query list select"
);

fs.writeFileSync(file, src, "utf8");
console.log("ALL PATCHES APPLIED");
