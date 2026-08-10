import {
  closeMysqlPool,
  mysqlPool,
  refreshKnowledgePlatformStatsToMysql,
} from "./mysql_db.mjs";

const HTML_PATTERNS = [
  "%<!doctype%",
  "%<html%",
  "%no-js%ie6%oldie%",
  "%cloudflare%",
  "%cf-error%",
  "%just a moment%",
];
const CLEANED_TEXT = "[已清理：上游接口返回HTML错误页，非知识库内容]";

async function countWhere(db, table, whereSql) {
  const [[row]] = await db.query(`SELECT COUNT(*) AS count FROM ${table} WHERE ${whereSql}`, HTML_PATTERNS);
  return Number(row?.count || 0);
}

function htmlWhere(expression) {
  return HTML_PATTERNS.map(() => `LOWER(CONVERT(${expression} USING utf8mb4)) LIKE ?`).join(" OR ");
}

function htmlCase(expression, cleanSql = "''") {
  return `CASE WHEN ${htmlWhere(expression)} THEN ${cleanSql} ELSE ${expression} END`;
}

function patternParams(times = 1) {
  return Array.from({ length: times }, () => HTML_PATTERNS).flat();
}

async function run() {
  const db = await mysqlPool();
  if (!db) throw new Error("MySQL 未启用");

  const before = {
    knowledgeCards: await countWhere(db, "knowledge_cards", htmlWhere("CONCAT_WS('\\n', card_title, search_text)")),
    knowledgeChunks: await countWhere(db, "knowledge_chunks", htmlWhere("CONCAT_WS('\\n', raw_content, q_text, a_text, search_text)")),
    operationLogs: await countWhere(db, "operation_logs", htmlWhere("CONCAT_WS('\\n', before_text, after_text)")),
    cardVersions: await countWhere(db, "card_versions", htmlWhere("CONCAT_WS('\\n', before_text, after_text, note)")),
    syncLogs: 0,
  };

  const [chunkResult] = await db.query(`
    UPDATE knowledge_chunks
    SET
      raw_content = ${htmlCase("raw_content")},
      q_text = ${htmlCase("q_text")},
      a_text = ${htmlCase("a_text")},
      search_text = ${htmlCase("search_text")},
      qa_status = IF(
        NULLIF(TRIM(${htmlCase("q_text")}), '') IS NOT NULL
        OR NULLIF(TRIM(${htmlCase("a_text")}), '') IS NOT NULL,
        'qa',
        'non_qa'
      )
    WHERE ${htmlWhere("CONCAT_WS('\\n', raw_content, q_text, a_text, search_text)")}
  `, patternParams(7));

  const [cardResult] = await db.query(`
    UPDATE knowledge_cards
    SET
      card_title = ${htmlCase("card_title")},
      search_text = ${htmlCase("search_text")}
    WHERE ${htmlWhere("CONCAT_WS('\\n', card_title, search_text)")}
  `, patternParams(3));

  const [operationResult] = await db.query(`
    UPDATE operation_logs
    SET
      before_text = ${htmlCase("before_text", "?")},
      after_text = ${htmlCase("after_text", "?")}
    WHERE ${htmlWhere("CONCAT_WS('\\n', before_text, after_text)")}
  `, [
    ...patternParams(1), CLEANED_TEXT,
    ...patternParams(1), CLEANED_TEXT,
    ...patternParams(1),
  ]);

  const [versionResult] = await db.query(`
    UPDATE card_versions
    SET
      before_text = ${htmlCase("before_text", "?")},
      after_text = ${htmlCase("after_text", "?")},
      note = ${htmlCase("note", "?")}
    WHERE ${htmlWhere("CONCAT_WS('\\n', before_text, after_text, note)")}
  `, [
    ...patternParams(1), CLEANED_TEXT,
    ...patternParams(1), CLEANED_TEXT,
    ...patternParams(1), CLEANED_TEXT,
    ...patternParams(1),
  ]);

  const syncResult = { affectedRows: 0 };

  await refreshKnowledgePlatformStatsToMysql();

  const after = {
    knowledgeCards: await countWhere(db, "knowledge_cards", htmlWhere("CONCAT_WS('\\n', card_title, search_text)")),
    knowledgeChunks: await countWhere(db, "knowledge_chunks", htmlWhere("CONCAT_WS('\\n', raw_content, q_text, a_text, search_text)")),
    operationLogs: await countWhere(db, "operation_logs", htmlWhere("CONCAT_WS('\\n', before_text, after_text)")),
    cardVersions: await countWhere(db, "card_versions", htmlWhere("CONCAT_WS('\\n', before_text, after_text, note)")),
    syncLogs: 0,
  };

  console.log(JSON.stringify({
    ok: true,
    before,
    changedRows: {
      knowledgeCards: Number(cardResult.affectedRows || 0),
      knowledgeChunks: Number(chunkResult.affectedRows || 0),
      operationLogs: Number(operationResult.affectedRows || 0),
      cardVersions: Number(versionResult.affectedRows || 0),
      syncLogs: Number(syncResult.affectedRows || 0),
    },
    after,
  }, null, 2));
}

run()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closeMysqlPool();
  });
