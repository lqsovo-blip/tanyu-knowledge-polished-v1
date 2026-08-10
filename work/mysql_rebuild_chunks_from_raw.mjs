import {
  closeMysqlPool,
  mysqlPool,
  upsertKnowledgeChunksToMysql,
} from "./mysql_db.mjs";

const batchSize = Number(process.env.REBUILD_CHUNK_BATCH_SIZE || 5000);
const platformIds = (process.env.REBUILD_PLATFORM_IDS || "")
  .split(",")
  .map((item) => item.trim())
  .filter(Boolean);

function cleanText(value) {
  return String(value ?? "").replace(/\u00a0/g, " ").trim();
}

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

function inferTitle(card, chunks) {
  const direct = cleanText(card?.title || card?.cardTitle || card?.knowledgeTitle || card?.knowledgeName || card?.cardName || card?.name);
  if (direct) return direct;
  for (const chunk of chunks.slice(0, 3)) {
    if (chunk.q) {
      const q = cleanText(String(chunk.q).split(/\n/).find(Boolean) || "");
      if (q) return q.slice(0, 80);
    }
    const text = normalizeKnowledgeText(chunk.rawContent);
    const heading = text.match(/^\s*#{1,6}\s*([^\n#]{2,80})/);
    if (heading?.[1]) return cleanText(heading[1]).replace(/[：:]\s*$/, "");
    const bracketTitle = text.match(/^\s*[【\[]([^】\]\n]{2,80})[】\]]/);
    if (bracketTitle?.[1]) return cleanText(bracketTitle[1]);
    const firstLine = text.split(/\n/).map((line) => cleanText(line)).find(Boolean);
    if (firstLine && firstLine.length <= 80) {
      return firstLine.replace(/^[-*]\s*/, "").replace(/[：:]\s*$/, "");
    }
  }
  return "";
}

async function rebuildPlatform(db, platformId) {
  let lastCardId = "";
  let processed = 0;
  let chunkCount = 0;
  let titleUpdated = 0;
  for (;;) {
    const [rows] = await db.query(`
      SELECT platform_id AS platformId, card_id AS cardId, card_title AS cardTitle, raw_json AS rawJson
      FROM knowledge_cards
      WHERE platform_id = ?
        AND deleted = 0
        AND card_id > ?
        AND JSON_LENGTH(JSON_EXTRACT(raw_json, '$.content')) > 0
      ORDER BY card_id
      LIMIT ?
    `, [platformId, lastCardId, batchSize]);
    if (!rows.length) break;

    const refs = [];
    const chunks = [];
    const titleUpdates = [];
    for (const row of rows) {
      lastCardId = row.cardId;
      const raw = typeof row.rawJson === "string" ? JSON.parse(row.rawJson || "{}") : (row.rawJson || {});
      raw.platformId = row.platformId;
      raw.id = raw.id || row.cardId;
      const cardChunks = rawChunks(raw);
      if (!cardChunks.length) continue;
      const title = inferTitle(raw, cardChunks);
      for (const chunk of cardChunks) chunk.cardTitle = title || row.cardTitle || "";
      refs.push([row.platformId, row.cardId]);
      chunks.push(...cardChunks);
      if (!cleanText(row.cardTitle) && title) {
        titleUpdates.push([title, row.platformId, row.cardId]);
      }
    }

    if (refs.length) {
      await db.query(`
        DELETE FROM knowledge_chunks
        WHERE (platform_id, card_id) IN (${refs.map(() => "(?, ?)").join(",")})
      `, refs.flat());
      await upsertKnowledgeChunksToMysql(chunks);
      chunkCount += chunks.length;
    }
    for (let i = 0; i < titleUpdates.length; i += 500) {
      const group = titleUpdates.slice(i, i + 500);
      if (!group.length) continue;
      const caseParts = [];
      const caseParams = [];
      const whereParts = [];
      const whereParams = [];
      for (const [title, updatePlatformId, updateCardId] of group) {
        caseParts.push("WHEN ? THEN ?");
        caseParams.push(`${updatePlatformId}:${updateCardId}`, title);
        whereParts.push("(?, ?)");
        whereParams.push(updatePlatformId, updateCardId);
      }
      await db.query(`
        UPDATE knowledge_cards
        SET card_title = CASE CONCAT(platform_id, ':', card_id)
          ${caseParts.join("\n")}
          ELSE card_title
        END
        WHERE (platform_id, card_id) IN (${whereParts.join(",")})
          AND (card_title IS NULL OR card_title = '')
      `, [...caseParams, ...whereParams]);
    }
    titleUpdated += titleUpdates.length;
    processed += rows.length;
    console.log(`[${platformId}] processed=${processed}, chunks=${chunkCount}, titles=${titleUpdated}`);
  }
  return { platformId, processed, chunkCount, titleUpdated };
}

const db = await mysqlPool();
const [platformRows] = platformIds.length
  ? [platformIds.map((platformId) => ({ platformId }))]
  : await db.query(`
      SELECT DISTINCT platform_id AS platformId
      FROM knowledge_cards
      WHERE deleted = 0
      ORDER BY platform_id
    `);

const summary = [];
for (const row of platformRows) {
  summary.push(await rebuildPlatform(db, row.platformId));
}

console.log("Rebuild chunks from raw complete:");
console.log(JSON.stringify(summary, null, 2));
await closeMysqlPool();
