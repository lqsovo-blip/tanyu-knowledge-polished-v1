import {
  closeMysqlPool,
  mysqlPool,
  mysqlStatus,
  refreshKnowledgeListCacheToMysql,
  refreshKnowledgePlatformStatsToMysql,
} from "./mysql_db.mjs";

const db = await mysqlPool();

console.log("Rebuilding knowledge_card_list_cache ...");
const t0 = Date.now();
await refreshKnowledgeListCacheToMysql();
console.log(`Rebuilding knowledge_card_list_cache ... done in ${Math.round((Date.now() - t0) / 1000)}s`);

const addIndex = async (sql) => {
  try {
    await db.query(sql);
    console.log("Re-added index:", sql);
  } catch (error) {
    console.log("Skip re-add index:", sql, error?.code || error?.message || "");
  }
};
await addIndex("ALTER TABLE knowledge_card_list_cache ADD FULLTEXT INDEX ft_list_search (card_title, search_text, q_text, a_text, preview_text)");
await addIndex("ALTER TABLE knowledge_cards ADD FULLTEXT INDEX ft_cards_search (card_title, search_text)");
await addIndex("ALTER TABLE knowledge_chunks ADD FULLTEXT INDEX ft_chunks_search (q_text, a_text, raw_content)");

console.log("Refreshing knowledge_platform_stats ...");
const t1 = Date.now();
await refreshKnowledgePlatformStatsToMysql();
console.log(`Refreshing knowledge_platform_stats ... done in ${Math.round((Date.now() - t1) / 1000)}s`);

console.log("Final MySQL status:");
console.log(JSON.stringify(await mysqlStatus(), null, 2));
await closeMysqlPool();
console.log("Finish script complete.");
