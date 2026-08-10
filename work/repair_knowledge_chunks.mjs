// One-time repair: re-parse all knowledge_chunks with the fixed parser,
// update stale q_text/a_text/qa_status, then refresh list/search cache for affected cards.
// Usage: node work/repair_knowledge_chunks.mjs [--dry-run] [--limit N]
import mysql from "mysql2/promise";
import {
  loadMysqlConfig,
  parseKnowledgeQA,
  extractBuyerQuestionLines,
  upsertKnowledgeChunksToMysql,
  refreshKnowledgeListCacheToMysql,
} from "./mysql_db.mjs";

const dryRun = process.argv.includes("--dry-run");
const limitArg = process.argv.find((a) => a.startsWith("--limit="));
const hardLimit = limitArg ? Number(limitArg.split("=")[1]) : 0;

const cfg = await loadMysqlConfig();
const conn = await mysql.createConnection({
  host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
  database: cfg.database, charset: "utf8mb4",
});

const BATCH = 5000;
let lastPlatform = "";
let lastCard = "";
let lastChunk = "";
let scanned = 0;
let changed = 0;
let qaChanged = 0;       // status flips non_qa -> qa
let cleanedChanged = 0;  // qa rows whose q/a text changed
let fallbackCount = 0;   // q-only fallback used
const affectedCards = new Set();
const rowsToUpsert = [];

const start = Date.now();
console.log("repair start, dryRun =", dryRun, "hardLimit =", hardLimit || "none");

async function flush() {
  if (!rowsToUpsert.length) return;
  if (dryRun) {
    rowsToUpsert.length = 0;
    return;
  }
  await upsertKnowledgeChunksToMysql(rowsToUpsert.splice(0));
}

while (true) {
  if (hardLimit && scanned >= hardLimit) break;
  let rows;
  if (!lastPlatform) {
    [rows] = await conn.query(
      "SELECT platform_id, card_id, chunk_id, chunk_index, raw_content, q_text, a_text, qa_status FROM knowledge_chunks ORDER BY platform_id, card_id, chunk_id LIMIT ?",
      [BATCH],
    );
  } else {
    [rows] = await conn.query(
      "SELECT platform_id, card_id, chunk_id, chunk_index, raw_content, q_text, a_text, qa_status FROM knowledge_chunks WHERE (platform_id, card_id, chunk_id) > (?, ?, ?) ORDER BY platform_id, card_id, chunk_id LIMIT ?",
      [lastPlatform, lastCard, lastChunk, BATCH],
    );
  }
  if (!rows.length) break;
  for (const r of rows) {
    lastPlatform = r.platform_id;
    lastCard = r.card_id;
    lastChunk = r.chunk_id;
    scanned++;
    const raw = String(r.raw_content || "");
    const oldQ = String(r.q_text || "");
    const oldA = String(r.a_text || "");
    const oldStatus = String(r.qa_status || "");

    let newQ = "";
    let newA = "";
    let newStatus = oldStatus;
    let usedFallback = false;

    const parsed = raw ? parseKnowledgeQA(raw) : null;
    if (parsed) {
      newQ = parsed.q || "";
      newA = parsed.a || "";
      newStatus = "qa";
    } else {
      const fallback = raw ? extractBuyerQuestionLines(raw) : "";
      if (fallback) {
        newQ = fallback;
        newA = oldA; // keep existing answer if any
        newStatus = "qa";
        usedFallback = true;
        fallbackCount++;
      }
    }

    if (newStatus === "qa") {
      if (oldStatus !== "qa") qaChanged++;
      else if (newQ !== oldQ || newA !== oldA) cleanedChanged++;
    }
    if (newStatus === oldStatus && newQ === oldQ && newA === oldA) continue;
    changed++;
    affectedCards.add(r.platform_id + "|" + r.card_id);
    if (dryRun) continue;
    rowsToUpsert.push({
      platformId: r.platform_id,
      cardId: r.card_id,
      chunkId: r.chunk_id,
      chunkIndex: Number(r.chunk_index || 0),
      rawContent: raw,
      q: newQ,
      a: newA,
      cardTitle: "",
    });
    if (rowsToUpsert.length >= 1000) await flush();
  }
  if (scanned % 50000 < BATCH) {
    console.log("scanned", scanned, "changed", changed, "affectedCards", affectedCards.size, "elapsed", Math.round((Date.now() - start) / 1000) + "s");
  }
}

await flush();
console.log("scan done: scanned", scanned, "changed", changed, "qaChanged", qaChanged, "cleanedChanged", cleanedChanged, "fallback", fallbackCount, "affectedCards", affectedCards.size, "elapsed", Math.round((Date.now() - start) / 1000) + "s");

if (!dryRun && affectedCards.size) {
  const refs = [...affectedCards].map((key) => {
    const [platformId, cardId] = key.split("|");
    return { platformId, cardId };
  });
  console.log("refreshing list/search cache for", refs.length, "cards...");
  for (let i = 0; i < refs.length; i += 500) {
    const slice = refs.slice(i, i + 500);
    const n = await refreshKnowledgeListCacheToMysql(slice);
    console.log("  refreshed", i + slice.length, "/", refs.length, "n =", n);
  }
  console.log("cache refresh done, elapsed", Math.round((Date.now() - start) / 1000) + "s");
}
await conn.end();
console.log("ALL DONE");
