import fs from "node:fs";
import {
  mysqlPool,
  closeMysqlPool,
  upsertKnowledgeChunksToMysql,
  refreshKnowledgeListCacheToMysql,
  refreshKnowledgePlatformStatsToMysql,
} from "./mysql_db.mjs";

const BATCH = Number(process.env.BACKFILL_BATCH || 2000);
const log = (...args) => console.log(new Date().toISOString(), ...args);

function normalizeKnowledgeText(value) {
  return String(value ?? "")
    .replace(/\\\\\\n/g, "\n")
    .replace(/\\\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\+\n/g, "\n")
    .replace(/\\+$/gm, "")
    .replace(/\u00a0/g, " ")
    .replace(/\r\n/g, "\n")
    .trim();
}

function parseKnowledgeQA(raw) {
  const text = normalizeKnowledgeText(raw).replace(/\n{3,}/g, "\n\n");
  const aMatch = text.match(/(?:^|\n)\s*[AaＡａ]\s*[:：]\s*/);
  if (!aMatch) return null;
  const aStart = (aMatch.index ?? 0) + aMatch[0].length;
  const before = text.slice(0, aMatch.index).trim();
  const after = text.slice(aStart).trim();
  if (!after) return null;
  const q = before
    .replace(/^\s*[QqＱｑ]\s*[;:：]?\s*/gm, "")
    .replace(/^\s*Q\s*/gm, "")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[QqＱｑ]\s*[;:：]?\s*)+/, "")
        .replace(/^[-*]\s+/, "")
        .replace(/^\*+|\*+$/g, "")
        .trim(),
    )
    .filter(Boolean)
    .join("\n");
  return { q: q || before, a: after, text };
}

function rawChunks(card) {
  return (Array.isArray(card?.content) ? card.content : [])
    .map((chunk, index) => {
      const rawContent = normalizeKnowledgeText(chunk?.content);
      if (!rawContent && !chunk?.id) return null;
      const parsed = rawContent ? parseKnowledgeQA(rawContent) : null;
      return {
        platformId: card.platformId,
        cardId: card.id,
        chunkId: chunk?.id || `${card.id}:${chunk?.index ?? index + 1}`,
        chunkIndex: Number(chunk?.index ?? index + 1) || index + 1,
        cardTitle: card.title || "",
        rawContent,
        q: parsed?.q || "",
        a: parsed?.a || "",
      };
    })
    .filter(Boolean);
}

const db = await mysqlPool();
const [platRows] = await db.query(`
  SELECT DISTINCT platform_id AS platformId FROM knowledge_cards WHERE deleted = 0 ORDER BY platform_id
`);
log("platforms:", platRows.map((r) => r.platformId).join(","));

let totalMissing = 0;
let totalChunks = 0;
let totalScanned = 0;
const startAll = Date.now();

for (const { platformId } of platRows) {
  let lastCardId = "";
  let scanned = 0;
  let missing = 0;
  let chunksInserted = 0;
  let batchNo = 0;
  for (;;) {
    const [rows] = await db.query(`
      SELECT platform_id AS platformId, card_id AS cardId, card_title AS cardTitle, raw_json AS rawJson
      FROM knowledge_cards
      WHERE platform_id = ? AND deleted = 0 AND card_id > ?
        AND JSON_LENGTH(JSON_EXTRACT(raw_json, '$.content')) > 0
      ORDER BY card_id
      LIMIT ?
    `, [platformId, lastCardId, BATCH]);
    if (!rows.length) break;
    batchNo += 1;
    lastCardId = rows[rows.length - 1].cardId;
    scanned += rows.length;
    totalScanned += rows.length;

    const refs = rows.map((r) => [r.platformId, r.cardId]);
    const [existingRows] = await db.query(`
      SELECT DISTINCT platform_id AS platformId, card_id AS cardId
      FROM knowledge_chunks
      WHERE (platform_id, card_id) IN (${refs.map(() => "(?, ?)").join(",")})
    `, refs.flat());
    const existingSet = new Set(existingRows.map((r) => r.platformId + "\u0000" + r.cardId));

    const toBuild = rows.filter((r) => !existingSet.has(r.platformId + "\u0000" + r.cardId));
    if (toBuild.length) {
      const chunks = [];
      for (const row of toBuild) {
        let raw = {};
        try { raw = typeof row.rawJson === "string" ? JSON.parse(row.rawJson || "{}") : (row.rawJson || {}); } catch { raw = {}; }
        raw.platformId = row.platformId;
        raw.id = raw.id || row.cardId;
        raw.title = raw.title || row.cardTitle;
        chunks.push(...rawChunks(raw));
      }
      if (chunks.length) {
        await upsertKnowledgeChunksToMysql(chunks);
        chunksInserted += chunks.length;
      }
      missing += toBuild.length;
      totalMissing += toBuild.length;
      totalChunks += chunks.length;
    }

    if (batchNo % 10 === 0 || scanned % 20000 < BATCH) {
      log(`[${platformId}] batch=${batchNo} scanned=${scanned} missing=${missing} chunks=${chunksInserted} elapsed=${Math.round((Date.now() - startAll) / 1000)}s`);
    }
  }
  log(`[${platformId}] DONE scanned=${scanned} missing=${missing} chunks=${chunksInserted}`);
}

log(`=== chunk backfill done: missing=${totalMissing} chunks=${totalChunks} in ${Math.round((Date.now() - startAll) / 1000)}s ===`);

log("refreshing knowledge_card_list_cache + knowledge_search_idx (full)...");
const t0 = Date.now();
await refreshKnowledgeListCacheToMysql();
log(`cache+search_idx refresh done in ${Math.round((Date.now() - t0) / 1000)}s`);

log("refreshing platform stats...");
const t1 = Date.now();
await refreshKnowledgePlatformStatsToMysql();
log(`platform stats refresh done in ${Math.round((Date.now() - t1) / 1000)}s`);

await closeMysqlPool();
log("BACKFILL ALL DONE");
