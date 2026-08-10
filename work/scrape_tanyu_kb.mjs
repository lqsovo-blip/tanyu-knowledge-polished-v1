import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import path from "node:path";
import { finished } from "node:stream/promises";

const cookie = process.env.TANYU_COOKIE;
const rawCardsFile = process.env.RAW_CARDS_FILE;
const resumeRawCardsFile = process.env.RESUME_RAW_CARDS_FILE;
if (!cookie && !rawCardsFile) {
  throw new Error("Missing TANYU_COOKIE environment variable.");
}

const pageSize = Number(process.env.PAGE_SIZE || 100);
const maxPages = Number(process.env.MAX_PAGES || 5000);
const skipNonQaMarkdown = process.env.SKIP_NON_QA_MARKDOWN === "1";
const outDir = path.resolve("outputs");
const outputPrefix = process.env.OUTPUT_PREFIX || "tanyu_knowledge";
const platformLabel = process.env.PLATFORM_LABEL || "";
const platformId = process.env.PLATFORM_ID || "";

function parseShanghaiUnix(ts) {
  if (!ts) return undefined;
  const m = String(ts).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return Math.floor(Date.parse(ts) / 1000);
  const [, y, mo, d, h, mi, s] = m.map(Number);
  return Math.floor(Date.UTC(y, mo - 1, d, h - 8, mi, s) / 1000);
}

function normalizeText(value) {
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

function pickKnowledgeTitle(card) {
  const candidates = [
    card?.title,
    card?.cardTitle,
    card?.knowledgeTitle,
    card?.knowledgeName,
    card?.cardName,
    card?.name,
    card?.basicInfo?.title,
    card?.basicInfo?.name,
    card?.baseInfo?.title,
    card?.baseInfo?.name,
    card?.detail?.title,
    card?.detail?.name,
  ];
  for (const value of candidates) {
    const title = normalizeText(value);
    if (title) return title;
  }
  return "";
}

function parseQA(raw) {
  const text = normalizeText(raw).replace(/\n{3,}/g, "\n\n");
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

function csvEscape(value) {
  const s = String(value ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const apiBase = process.env.TANYU_BASE_URL || "https://agent.tanyuai.com";
const apiTimeoutMs = Number(process.env.API_TIMEOUT_MS || 15000);
const apiRetries = Number(process.env.API_RETRIES || 2);

async function api(pathname, { method = "GET", data, params } = {}) {
  const url = new URL(pathname, apiBase);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  }

  const headers = {
    cookie,
    "user-agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36",
    accept: "application/json, text/plain, */*",
    referer: "https://agent.tanyuai.com/v2/agent-builder/knowledge-base",
    origin: "https://agent.tanyuai.com",
  };
  if (data !== undefined) headers["content-type"] = "application/json";

  let lastError = null;
  for (let attempt = 0; attempt <= apiRetries; attempt++) {
    if (attempt > 0) {
      const delay = 800 * attempt;
      console.log(`  [api] retry ${attempt}/${apiRetries} after ${delay}ms: ${pathname}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), apiTimeoutMs);
    let resp;
    try {
      resp = await fetch(url, {
        method,
        headers,
        body: data !== undefined ? JSON.stringify(data) : undefined,
        signal: ctrl.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      lastError =
        error.name === "AbortError"
          ? new Error(`Request timeout after ${apiTimeoutMs}ms: ${pathname}`)
          : error;
      continue;
    }
    clearTimeout(timer);
    const text = await resp.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      lastError = new Error(`Non-JSON response ${resp.status}: ${text.slice(0, 500)}`);
      if (resp.ok) throw lastError;
      continue;
    }
    if (!resp.ok || !json?.success) {
      lastError = new Error(`API failed ${resp.status}: ${JSON.stringify(json).slice(0, 800)}`);
      if (resp.status >= 500 && attempt < apiRetries) continue;
      throw lastError;
    }
    return json.data;
  }
  throw lastError || new Error(`Request failed after ${apiRetries} retries: ${pathname}`);
}

async function fetchKnowledgePage(cursor) {
  const payload = {
    mode: "searchKnowledge",
    sortIfNew: true,
    searchView: "KNOWLEDGE",
    pageSize,
    spu: [],
  };
  if (cursor?.lastId) payload.lastId = cursor.lastId;
  if (cursor?.lastUpdatedAt) payload.lastUpdatedAt = parseShanghaiUnix(cursor.lastUpdatedAt);

  return api("/api/kbe/v1/knowledge-card/page", {
    method: "POST",
    data: payload,
  });
}

function chunkMeta(card, chunk) {
  return {
    platformLabel,
    platformId,
    cardId: card.id,
    chunkId: chunk.id,
    cardTitle: pickKnowledgeTitle(card),
    cardType: card.type || "",
    ifOpen: card.ifOpen,
    ifBelievable: card.ifBelievable,
    labels: card.labelInfos?.map((item) => item.label).filter(Boolean) || card.labels || [],
    lastUpdatedAt: card.lastUpdatedAt || "",
    chunkIndex: chunk.index ?? "",
    rawContent: normalizeText(chunk.content),
  };
}

function makeMarkdown(qaItems, stats) {
  const lines = [
    "# 探域知识库 Q/A 话术清单",
    "",
    `抓取时间：${stats.generatedAt}`,
    `知识卡片：${stats.cardCount} 张`,
    `Q/A 话术：${stats.qaCount} 条`,
    `非 Q/A 内容片段：${stats.nonQaCount} 条`,
    "",
    "你可以直接回复编号，例如：润色第 12 条。",
    "",
  ];

  for (const item of qaItems) {
    lines.push(`## ${item.no}. ${item.cardTitle || "未命名卡片"}`);
    lines.push("");
    lines.push(`- 卡片ID：${item.cardId}`);
    lines.push(`- 片段ID：${item.chunkId}`);
    lines.push(`- 类型：${item.cardType || "-"}`);
    lines.push(`- 标签：${item.labels.length ? item.labels.join("、") : "-"}`);
    lines.push(`- 启用：${item.ifOpen ? "是" : "否"}；可信：${item.ifBelievable ? "是" : "否"}`);
    lines.push("");
    lines.push("**Q 买家咨询意图**");
    lines.push("");
    lines.push(item.q || "-");
    lines.push("");
    lines.push("**A 当前回复话术**");
    lines.push("");
    lines.push(item.a || "-");
    lines.push("");
  }

  return lines.join("\n");
}

function makeNonQaMarkdown(nonQaChunks, stats) {
  const lines = [
    "# 探域知识库非 Q/A 内容片段",
    "",
    `抓取时间：${stats.generatedAt}`,
    `非 Q/A 内容片段：${stats.nonQaCount} 条`,
    "",
  ];

  for (const [index, item] of nonQaChunks.entries()) {
    lines.push(`## ${index + 1}. ${item.cardTitle || "未命名卡片"}`);
    lines.push("");
    lines.push(`- 卡片ID：${item.cardId}`);
    lines.push(`- 片段ID：${item.chunkId}`);
    lines.push(`- 类型：${item.cardType || "-"}`);
    lines.push(`- 标签：${item.labels.length ? item.labels.join("、") : "-"}`);
    lines.push("");
    lines.push(item.rawContent || "-");
    lines.push("");
  }

  return lines.join("\n");
}

async function writeJsonArray(file, items) {
  const stream = createWriteStream(file, { encoding: "utf8" });
  stream.write("[");
  for (const [index, item] of items.entries()) {
    if (index > 0) stream.write(",");
    stream.write(JSON.stringify(item));
  }
  stream.end("]\n");
  await finished(stream);
}

let allCards = [];
let pageNo = 0;
let fetchedPages = 0;
let stopReason = "";

if (rawCardsFile) {
  allCards = JSON.parse(await readFile(rawCardsFile, "utf8"));
  stopReason = "read from raw cards file";
} else {
  const seenCardIds = new Set();
  let cursor = null;

  if (resumeRawCardsFile) {
    allCards = JSON.parse(await readFile(resumeRawCardsFile, "utf8"));
    for (const card of allCards) {
      if (card?.id) seenCardIds.add(card.id);
    }
    const last = allCards.at(-1);
    if (!last?.id || !last?.lastUpdatedAt) {
      throw new Error(`Cannot resume from ${resumeRawCardsFile}: missing last card cursor.`);
    }
    cursor = { lastId: last.id, lastUpdatedAt: last.lastUpdatedAt };
    console.log(
      `resuming cards=${allCards.length} cursor=${cursor.lastUpdatedAt}/${cursor.lastId}`,
    );
  }

  // 与前端无限滚动一致：只有返回空 results 才算真正抓完。
  // 一整页都是已见过的卡片（抓取期间卡片被更新导致重复出现）时，
  // 只要游标仍在前进就继续，避免漏掉游标之后的卡片。
  const maxZeroAddedPages = Number(process.env.MAX_ZERO_ADDED_PAGES || 100);
  let zeroAddedStreak = 0;

  for (; pageNo < maxPages; pageNo += 1) {
    const page = await fetchKnowledgePage(cursor);
    fetchedPages += 1;
    const results = page.results || [];
    if (!results.length) {
      stopReason = "empty page";
      break;
    }

    let added = 0;
    for (const card of results) {
      if (!seenCardIds.has(card.id)) {
        seenCardIds.add(card.id);
        allCards.push(card);
        added += 1;
      }
    }

    const last = results[results.length - 1];
    const nextCursor = { lastId: last?.id, lastUpdatedAt: last?.lastUpdatedAt };
    if (!nextCursor.lastId || !nextCursor.lastUpdatedAt) {
      stopReason = "missing cursor";
      cursor = nextCursor;
      break;
    }
    const sameCursor =
      cursor?.lastId === nextCursor.lastId && cursor?.lastUpdatedAt === nextCursor.lastUpdatedAt;
    cursor = nextCursor;

    console.log(
      `page=${pageNo + 1} returned=${results.length} added=${added} cards=${allCards.length} cursor=${cursor.lastUpdatedAt}/${cursor.lastId}`,
    );

    if (sameCursor) {
      // 游标完全没动：接口没有按 lastId/lastUpdatedAt 推进，继续请求只会无限重复
      stopReason = "same cursor";
      break;
    }
    if (added === 0) {
      zeroAddedStreak += 1;
      if (zeroAddedStreak >= maxZeroAddedPages) {
        stopReason = "too many duplicate pages";
        break;
      }
      continue;
    }
    zeroAddedStreak = 0;
  }

  if (!stopReason && pageNo >= maxPages) stopReason = "max pages reached";
}

const qaItems = [];
const nonQaChunks = [];
for (const card of allCards) {
  for (const chunk of Array.isArray(card.content) ? card.content : []) {
    const meta = chunkMeta(card, chunk);
    const parsed = parseQA(chunk.content);
    if (parsed) {
      qaItems.push({
        no: qaItems.length + 1,
        ...meta,
        q: parsed.q,
        a: parsed.a,
      });
    } else {
      nonQaChunks.push(meta);
    }
  }
}

const generatedAt = new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC");
const stats = {
  generatedAt,
  platformLabel,
  platformId,
  pageSize,
  pagesFetched: rawCardsFile ? null : fetchedPages,
  stopReason,
  cardCount: allCards.length,
  qaCount: qaItems.length,
  nonQaCount: nonQaChunks.length,
};

await mkdir(outDir, { recursive: true });
await writeJsonArray(path.join(outDir, `${outputPrefix}_raw_cards.json`), allCards);
await writeFile(
  path.join(outDir, `${outputPrefix}_qa_items.json`),
  JSON.stringify({ stats, items: qaItems }, null, 2),
  "utf8",
);
await writeFile(path.join(outDir, `${outputPrefix}_qa_list.md`), makeMarkdown(qaItems, stats), "utf8");
if (!skipNonQaMarkdown && nonQaChunks.length <= 50000) {
  await writeFile(
    path.join(outDir, `${outputPrefix}_non_qa_chunks.md`),
    makeNonQaMarkdown(nonQaChunks, stats),
    "utf8",
  );
}

const csvRows = [
  [
    "编号",
    "卡片标题",
    "卡片ID",
    "片段ID",
    "类型",
    "标签",
    "启用",
    "可信",
    "更新时间",
    "Q 买家咨询意图",
    "A 当前回复话术",
  ],
  ...qaItems.map((item) => [
    item.no,
    item.cardTitle,
    item.cardId,
    item.chunkId,
    item.cardType,
    item.labels.join("、"),
    item.ifOpen ? "是" : "否",
    item.ifBelievable ? "是" : "否",
    item.lastUpdatedAt,
    item.q,
    item.a,
  ]),
];
await writeFile(
  path.join(outDir, `${outputPrefix}_qa_list.csv`),
  `\ufeff${csvRows.map((row) => row.map(csvEscape).join(",")).join("\n")}`,
  "utf8",
);

console.log(JSON.stringify(stats, null, 2));
