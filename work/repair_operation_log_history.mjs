import path from "node:path";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const root = process.cwd();
const operationLogsPath = path.join(root, "work", "tanyu_operation_logs.local.json");
const dbPath = path.join(root, "work", "tanyu_realtime_sync.sqlite");

function sha256(value) {
  return createHash("sha256").update(String(value || "")).digest("hex");
}

function cleanText(value) {
  return String(value ?? "")
    .replace(/\u00a0/g, " ")
    .replace(/\\n/g, "\n")
    .replace(/\r\n/g, "\n")
    .trim();
}

function pickKnowledgeTitle(card) {
  return cleanText(card?.title || card?.cardTitle || card?.knowledgeTitle || card?.name || "");
}

function compact(value, limit = 6000) {
  const text = cleanText(value);
  return text.length > limit ? text.slice(0, limit) : text;
}

function labelsForKnowledgeCard(card) {
  return card?.labelInfos?.map((item) => item.label).filter(Boolean) || card?.labels || [];
}

function chunkKey(chunk, index) {
  const id = cleanText(chunk?.id);
  if (id) return `id:${id}`;
  const idx = chunk?.index ?? "";
  if (idx !== "" && idx != null) return `index:${idx}`;
  return `pos:${index}`;
}

function cardChunks(card) {
  return (Array.isArray(card?.content) ? card.content : [])
    .map((chunk, index) => ({
      key: chunkKey(chunk, index),
      id: cleanText(chunk?.id),
      index: chunk?.index ?? "",
      text: cleanText(chunk?.content),
    }))
    .filter((chunk) => chunk.id || chunk.text);
}

function qText(value) {
  const text = cleanText(value);
  const match = text.match(/^\s*[QqＱｑ]\s*[:：]?\s*([\s\S]*?)(?:\n\s*[AaＡａ]\s*[:：]|\n\n|$)/);
  return cleanText(match?.[1] || "");
}

function normalizeForScore(value) {
  return cleanText(value).replace(/\s+/g, "").slice(0, 800);
}

function similarity(a, b) {
  const x = normalizeForScore(a);
  const y = normalizeForScore(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  const grams = new Set();
  for (let i = 0; i < x.length - 1; i += 1) grams.add(x.slice(i, i + 2));
  if (!grams.size) return 0;
  let hit = 0;
  for (let i = 0; i < y.length - 1; i += 1) {
    if (grams.has(y.slice(i, i + 2))) hit += 1;
  }
  return hit / Math.max(grams.size, y.length - 1);
}

function diffCard(oldCard, newCard) {
  const oldChunks = cardChunks(oldCard);
  const newChunks = cardChunks(newCard);
  const oldByKey = new Map(oldChunks.map((chunk) => [chunk.key, chunk]));
  const newByKey = new Map(newChunks.map((chunk) => [chunk.key, chunk]));
  for (const next of newChunks) {
    const previous = oldByKey.get(next.key);
    if (!previous) return { before: "", after: next.text, chunkId: next.id, chunkIndex: next.index, status: "added_chunk" };
    if (previous.text !== next.text) return { before: previous.text, after: next.text, chunkId: next.id || previous.id, chunkIndex: next.index || previous.index, status: "changed_chunk" };
  }
  for (const previous of oldChunks) {
    if (!newByKey.has(previous.key)) return { before: previous.text, after: "", chunkId: previous.id, chunkIndex: previous.index, status: "deleted_chunk" };
  }
  const fields = [
    ["知识卡片名称", () => pickKnowledgeTitle(oldCard), () => pickKnowledgeTitle(newCard)],
    ["知识类型", () => oldCard?.type || "", () => newCard?.type || ""],
    ["标签", () => JSON.stringify(labelsForKnowledgeCard(oldCard)), () => JSON.stringify(labelsForKnowledgeCard(newCard))],
    ["包含条件", () => JSON.stringify(oldCard?.includeCondition || null), () => JSON.stringify(newCard?.includeCondition || null)],
    ["排除条件", () => JSON.stringify(oldCard?.excludeCondition || null), () => JSON.stringify(newCard?.excludeCondition || null)],
    ["生效时间", () => JSON.stringify(oldCard?.timeliness || null), () => JSON.stringify(newCard?.timeliness || null)],
    ["循环时效", () => JSON.stringify(oldCard?.cycleTimeliness || null), () => JSON.stringify(newCard?.cycleTimeliness || null)],
    ["订单状态限制", () => JSON.stringify(oldCard?.orderStatus || null), () => JSON.stringify(newCard?.orderStatus || null)],
  ];
  for (const [label, beforeGetter, afterGetter] of fields) {
    const before = cleanText(beforeGetter());
    const after = cleanText(afterGetter());
    if (before !== after) return { before: `${label}：${before || "空"}`, after: `${label}：${after || "空"}`, chunkId: "", chunkIndex: "", status: "metadata" };
  }
  return { before: "", after: "", chunkId: "", chunkIndex: "", status: "same" };
}

async function forEachJsonArrayObject(file, onObject) {
  const stream = createReadStream(file, { encoding: "utf8" });
  let depth = 0;
  let inString = false;
  let escaping = false;
  let started = false;
  let current = "";
  for await (const chunk of stream) {
    for (let index = 0; index < chunk.length; index += 1) {
      const char = chunk[index];
      if (!started) {
        if (char === "{") {
          started = true;
          depth = 1;
          current = "{";
        }
        continue;
      }
      current += char;
      if (inString) {
        if (escaping) escaping = false;
        else if (char === "\\") escaping = true;
        else if (char === "\"") inString = false;
        continue;
      }
      if (char === "\"") inString = true;
      else if (char === "{") depth += 1;
      else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          await onObject(JSON.parse(current));
          current = "";
          started = false;
        }
      }
    }
  }
}

function outputPrefixFor(platformId) {
  return platformId === "2605315603630915736"
    ? "tanyu_knowledge"
    : `tanyu_knowledge_platform_${platformId}`;
}

async function loadSnapshotCards(targets) {
  const byPlatform = new Map();
  for (const target of targets) {
    if (!target.platformId || !target.cardId) continue;
    if (!byPlatform.has(target.platformId)) byPlatform.set(target.platformId, new Set());
    byPlatform.get(target.platformId).add(target.cardId);
  }
  const snapshots = new Map();
  for (const [platformId, cardIds] of byPlatform.entries()) {
    const file = path.join(root, "outputs", `${outputPrefixFor(platformId)}_raw_cards.json`);
    try {
      await stat(file);
    } catch {
      continue;
    }
    await forEachJsonArrayObject(file, async (card) => {
      const cardId = cleanText(card?.id);
      if (!cardIds.has(cardId)) return;
      snapshots.set(`${platformId}:${cardId}`, card);
    });
  }
  return snapshots;
}

function currentCards(db, targets) {
  const result = new Map();
  const stmt = db.prepare("SELECT raw_json FROM cards WHERE platform_id = ? AND card_id = ?");
  for (const target of targets) {
    if (!target.platformId || !target.cardId) continue;
    const key = `${target.platformId}:${target.cardId}`;
    if (result.has(key)) continue;
    const row = stmt.get(target.platformId, target.cardId);
    if (!row?.raw_json) continue;
    try {
      result.set(key, JSON.parse(row.raw_json));
    } catch {
      // ignore malformed local row
    }
  }
  return result;
}

function isUpdatedLog(log) {
  const action = String(log?.action || "");
  const label = String(log?.actionLabel || "");
  return action.includes("updated")
    || action === "apply_tanyu_config"
    || action === "knowledge_updated"
    || label.includes("\u4fee\u6539")
    || label.includes("\u914d\u7f6e");
}

const weakTerms = [
  "\u7a7a\uff08\u672c\u6b21\u65b0\u589e\u7247\u6bb5\uff09",
  "\u7a7a\uff08\u672c\u6b21\u5220\u9664\u7247\u6bb5\uff09",
  "\u7cfb\u7edf\u672a\u8fd4\u56de",
  "\u672a\u8bb0\u5f55",
  "\u5361\u7247\u914d\u7f6e\u53d1\u751f\u53d8\u5316",
  "\u539f\u5386\u53f2\u7248\u672c\u4e2d\u65e0\u5bf9\u5e94\u7247\u6bb5",
  "\u5f53\u524d\u7248\u672c\u4e2d\u65e0\u5bf9\u5e94\u7247\u6bb5",
  "\u65e0\u6cd5\u627e\u5230\u5386\u53f2\u4fee\u6539\u524d\u7248\u672c",
  "\u65e0\u6cd5\u627e\u5230\u5386\u53f2\u4fee\u6539\u540e\u7248\u672c",
];

function isWeak(value) {
  const text = cleanText(value);
  return !text || weakTerms.some((term) => text.includes(term));
}

function findChunkById(card, chunkId) {
  if (!card || !chunkId) return null;
  return cardChunks(card).find((chunk) => chunk.id === chunkId) || null;
}

function findSimilarChunk(card, text) {
  const chunks = cardChunks(card);
  const q = qText(text);
  let best = null;
  let bestScore = 0;
  for (const chunk of chunks) {
    const score = q && qText(chunk.text) === q
      ? 0.98
      : similarity(chunk.text, text);
    if (score > bestScore) {
      best = chunk;
      bestScore = score;
    }
  }
  return bestScore >= 0.56 ? best : null;
}

function cardText(card) {
  return cardChunks(card).map((chunk) => chunk.text).filter(Boolean).join("\n\n");
}

function repairLog(log, snapshotCard, currentCard) {
  const before = cleanText(log.beforePreview);
  const after = cleanText(log.afterPreview);
  let nextBefore = before;
  let nextAfter = after;
  let note = "";
  let status = "unchanged";

  const snapshotChunk = findChunkById(snapshotCard, log.chunkId);
  const currentChunk = findChunkById(currentCard, log.chunkId);
  if (isWeak(before)) {
    if (snapshotChunk?.text) {
      nextBefore = snapshotChunk.text;
      note = "按片段ID从旧抓取快照恢复修改前";
      status = "repaired";
    } else if (snapshotCard && after) {
      const similar = findSimilarChunk(snapshotCard, after);
      if (similar?.text && cleanText(similar.text) !== after) {
        nextBefore = similar.text;
        note = "按内容相似度从旧抓取快照恢复修改前";
        status = "repaired";
      } else {
        nextBefore = "原历史版本中无对应片段（本次新增片段）";
        note = "旧抓取快照未找到对应片段，判定为新增片段";
        status = "verified_empty_before";
      }
    } else if (currentCard && isWeak(after)) {
      const currentText = cardText(currentCard);
      if (currentText) {
        nextBefore = currentText;
        note = "片段ID缺失，按当前实时库整张卡片正文补齐修改前";
        status = "repaired";
      }
    }
  }

  if (isWeak(after)) {
    if (currentChunk?.text) {
      nextAfter = currentChunk.text;
      note = note || "按片段ID从当前实时库恢复修改后";
      status = status === "unchanged" ? "repaired" : status;
    } else if (currentCard && before) {
      const similar = findSimilarChunk(currentCard, before);
      if (similar?.text && cleanText(similar.text) !== before) {
        nextAfter = similar.text;
        note = note || "按内容相似度从当前实时库恢复修改后";
        status = status === "unchanged" ? "repaired" : status;
      } else {
        const currentText = cardText(currentCard);
        if (currentText) {
          nextAfter = currentText;
          note = note || "片段ID缺失，按当前实时库整张卡片正文补齐修改后";
          status = status === "unchanged" ? "repaired" : status;
        } else {
          nextAfter = "当前版本中无对应片段（本次删除片段）";
          note = note || "当前实时库未找到对应片段，判定为删除片段";
          status = status === "unchanged" ? "verified_empty_after" : status;
        }
      }
    }
  }

  if ((isWeak(nextBefore) || isWeak(nextAfter)) && snapshotCard && currentCard) {
    const diff = diffCard(snapshotCard, currentCard);
    if (diff.status !== "same") {
      if (isWeak(nextBefore)) nextBefore = diff.before || "原历史版本中无对应片段（本次新增片段）";
      if (isWeak(nextAfter)) nextAfter = diff.after || "当前版本中无对应片段（本次删除片段）";
      if (!log.chunkId && diff.chunkId) log.chunkId = diff.chunkId;
      note = note || `按旧抓取快照与当前实时库对账恢复：${diff.status}`;
      status = status === "unchanged" ? "repaired_by_card_diff" : status;
    }
  }

  log.beforePreview = compact(nextBefore || "无法找到历史修改前版本", 6000);
  log.afterPreview = compact(nextAfter || "无法找到历史修改后版本", 6000);
  log.repairStatus = status;
  log.repairNote = note || (status === "unchanged" ? "原日志已有修改前/修改后" : "自动修复完成");
  log.repairedAt = new Date().toISOString();
  return status;
}

function ensureVersionTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'realtime',
      type TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      platform_label TEXT,
      card_id TEXT NOT NULL,
      card_title TEXT,
      chunk_id TEXT,
      chunk_index TEXT,
      before_text TEXT,
      after_text TEXT,
      before_hash TEXT,
      after_hash TEXT,
      before_raw_json TEXT,
      after_raw_json TEXT,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_card_versions_lookup ON card_versions(platform_id, card_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_card_versions_chunk ON card_versions(platform_id, card_id, chunk_id);
  `);
}

function seedVersionsFromLogs(db, logs) {
  db.prepare("DELETE FROM card_versions WHERE source = 'history-repair'").run();
  const stmt = db.prepare(`
    INSERT INTO card_versions
      (created_at, source, type, platform_id, platform_label, card_id, card_title, chunk_id, chunk_index,
       before_text, after_text, before_hash, after_hash, before_raw_json, after_raw_json, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.exec("BEGIN");
  let count = 0;
  try {
    for (const log of logs.filter(isUpdatedLog)) {
      const before = cleanText(log.beforePreview);
      const after = cleanText(log.afterPreview);
      stmt.run(
        log.at || new Date().toISOString(),
        "history-repair",
        "updated",
        log.platformId || "",
        log.platformLabel || "",
        log.cardId || "",
        log.cardTitle || "",
        log.chunkId || "",
        log.chunkIndex ?? "",
        before,
        after,
        before ? sha256(before) : "",
        after ? sha256(after) : "",
        "",
        "",
        log.repairNote || "历史日志导入版本库",
      );
      count += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return count;
}

const data = JSON.parse((await readFile(operationLogsPath, "utf8")).replace(/^\uFEFF/, ""));
const logs = Array.isArray(data) ? data : data.logs || [];
const updatedLogs = logs.filter(isUpdatedLog);
const targets = updatedLogs.map((log) => ({
  platformId: cleanText(log.platformId),
  cardId: cleanText(log.cardId),
}));

const db = new DatabaseSync(dbPath);
ensureVersionTable(db);
const snapshots = await loadSnapshotCards(targets);
const current = currentCards(db, targets);

const summary = {
  updatedLogs: updatedLogs.length,
  repaired: 0,
  verifiedEmptyBefore: 0,
  verifiedEmptyAfter: 0,
  unchanged: 0,
};

for (const log of updatedLogs) {
  const key = `${log.platformId || ""}:${log.cardId || ""}`;
  const status = repairLog(log, snapshots.get(key), current.get(key));
  if (status === "repaired" || status === "repaired_by_card_diff") summary.repaired += 1;
  else if (status === "verified_empty_before") summary.verifiedEmptyBefore += 1;
  else if (status === "verified_empty_after") summary.verifiedEmptyAfter += 1;
  else summary.unchanged += 1;
}

const versionRows = seedVersionsFromLogs(db, logs);
await writeFile(operationLogsPath, JSON.stringify({ logs }, null, 2), "utf8");
db.close();

console.log(JSON.stringify({ ok: true, ...summary, versionRows }, null, 2));
