// Full rebuild of knowledge_card_list_cache + knowledge_search_idx from current chunks.
import { refreshKnowledgeListCacheToMysql } from "./mysql_db.mjs";
const start = Date.now();
console.log("full cache refresh start", new Date().toISOString());
const n = await refreshKnowledgeListCacheToMysql([]);
console.log("full cache refresh done n =", n, "elapsed", Math.round((Date.now() - start) / 1000) + "s");
