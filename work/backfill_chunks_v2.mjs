import {
  mysqlPool,
  mysqlReady,
  ensureMysqlSchema,
  parseKnowledgeQA,
  rawContentChunks,
  replaceKnowledgeChunksForCardsInMysql,
  refreshKnowledgeListCacheToMysql,
  refreshKnowledgePlatformStatsToMysql,
  closeMysqlPool,
} from "./mysql_db.mjs";

async function countQa(db, platformId, cardId) {
  const [rows] = await db.query(
    "SELECT COUNT(*) AS n FROM knowledge_chunks WHERE platform_id = ? AND card_id = ? AND qa_status = 'qa'",
    [platformId, cardId],
  );
  return Number(rows[0]?.n || 0);
}

async function main() {
  if (!(await mysqlReady())) throw new Error("MySQL not ready");
  await ensureMysqlSchema();
  const db = await mysqlPool();
  const [cards] = await db.query(
    "SELECT platform_id, card_id, card_title, raw_json FROM knowledge_cards WHERE deleted = 0 ORDER BY platform_id, card_id",
  );
  let total = 0;
  let changed = 0;
  let skipped = 0;
  let failed = 0;
  let chunkTotal = 0;
  const changedExamples = [];
  for (const card of cards) {
    total++;
    let chunks = null;
    if (card.raw_json) {
      try {
        const raw = JSON.parse(card.raw_json);
        if (raw && Array.isArray(raw.content) && raw.content.length) {
          chunks = rawContentChunks(raw).map((ch) => ({
            platformId: card.platform_id,
            cardId: card.card_id,
            chunkId: ch.chunkId,
            chunkIndex: ch.chunkIndex,
            rawContent: ch.rawContent,
            q: ch.q,
            a: ch.a,
          }));
        }
      } catch (error) {
        // fall back to stored chunks below
      }
    }
    if (!chunks) {
      const [rows] = await db.query(
        "SELECT chunk_id, chunk_index, raw_content FROM knowledge_chunks WHERE platform_id = ? AND card_id = ? ORDER BY chunk_index, chunk_id",
        [card.platform_id, card.card_id],
      );
      chunks = rows
        .map((r) => {
          const parsed = r.raw_content ? parseKnowledgeQA(r.raw_content) : null;
          return {
            platformId: card.platform_id,
            cardId: card.card_id,
            chunkId: r.chunk_id,
            chunkIndex: r.chunk_index,
            rawContent: r.raw_content,
            q: parsed?.q || "",
            a: parsed?.a || "",
          };
        })
        .filter((c) => c.rawContent);
    }
    if (!chunks.length) {
      skipped++;
      continue;
    }
    chunkTotal += chunks.length;
    const before = await countQa(db, card.platform_id, card.card_id);
    try {
      await replaceKnowledgeChunksForCardsInMysql(
        [{ platformId: card.platform_id, cardId: card.card_id }],
        chunks,
      );
      await refreshKnowledgeListCacheToMysql([{ platformId: card.platform_id, cardId: card.card_id }]);
    } catch (error) {
      failed++;
      console.error("backfill failed for", card.platform_id, card.card_id, error.message);
      continue;
    }
    const after = await countQa(db, card.platform_id, card.card_id);
    if (before !== after) {
      changed++;
      if (changedExamples.length < 10) {
        changedExamples.push({ platformId: card.platform_id, cardId: card.card_id, before, after });
      }
    }
  }
  await refreshKnowledgePlatformStatsToMysql();
  console.log(JSON.stringify({ total, changed, skipped, failed, chunkTotal, changedExamples }, null, 2));
  await closeMysqlPool();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
