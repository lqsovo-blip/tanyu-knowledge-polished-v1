import { createReadStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const defaultSources = [
  {
    file: "outputs/tanyu_knowledge_qa_items.json",
    label: "天猫1",
    id: "2605315603630915736",
  },
  {
    file: "outputs/tanyu_knowledge_platform_2605315603630915743_qa_items.json",
    label: "天猫2",
    id: "2605315603630915743",
  },
  {
    file: "outputs/tanyu_knowledge_platform_2605315603630915722_qa_items.json",
    label: "抖音",
    id: "2605315603630915722",
  },
  {
    file: "outputs/tanyu_knowledge_platform_2605315603630915729_qa_items.json",
    label: "京东",
    id: "2605315603630915729",
  },
  {
    file: "outputs/tanyu_knowledge_platform_1901419852011174006_qa_items.json",
    label: "拼多多",
    id: "1901419852011174006",
  },
];

async function loadSources() {
  const sourceMap = new Map();
  const ordered = [];
  const addSource = (source) => {
    if (!source?.file || !source?.id) return;
    const normalized = {
      file: source.file,
      label: source.label || source.id,
      id: String(source.id),
    };
    if (sourceMap.has(normalized.id)) {
      Object.assign(sourceMap.get(normalized.id), normalized);
      return;
    }
    sourceMap.set(normalized.id, normalized);
    ordered.push(normalized);
  };

  defaultSources.forEach(addSource);

  try {
    const manifest = JSON.parse(
      await readFile(path.resolve("outputs/tanyu_platform_sources.json"), "utf8"),
    );
    const extras = Array.isArray(manifest) ? manifest : manifest.sources || [];
    extras.forEach(addSource);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  return ordered;
}

const datasets = [];
const sources = await loadSources();
const mysqlRuntimeMode = process.env.TANYU_STATIC_DATA !== "1";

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

function compactText(value, limit = 900) {
  const text = normalizeText(value).replace(/\n{3,}/g, "\n\n");
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function labelsFor(card) {
  return card.labelInfos?.map((item) => item.label).filter(Boolean) || card.labels || [];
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

function inferBuyerIntent({ title, cardType, labels, chunks }) {
  const source = [title, cardType, ...(labels || []), ...(chunks || [])]
    .filter(Boolean)
    .join("\n")
    .slice(0, 2400);
  const rules = [
    [/发货|物流|快递|配送|到货|包邮|运费|次日达|现货/, "买家咨询发货、物流或配送时效"],
    [/价格|优惠|券|活动|便宜|差价|保价|价保|满减/, "买家咨询价格、优惠或价保"],
    [/售后|退换|退款|退货|换新|维修|质保|保修|不满意|试用/, "买家咨询售后、退换或质保政策"],
    [/尺寸|尺码|大小|规格|型号|容量|重量|长度|宽度|高度/, "买家咨询规格、尺寸或型号"],
    [/颜色|款式|外观|版本|新款|经典款/, "买家咨询颜色、款式或版本"],
    [/材质|面料|成分|皮质|金属|塑料|硅胶/, "买家咨询材质或产品成分"],
    [/安装|使用|操作|连接|蓝牙|配对|设置|教程|佩戴|清洗/, "买家咨询使用方法、安装或连接操作"],
    [/兼容|适用|通用|支持|苹果|安卓|华为|小米|电脑|手机/, "买家咨询兼容性或适用范围"],
    [/正品|授权|品牌|官方|原装|认证|3C|质检/, "买家咨询正品、认证或产品资质"],
    [/库存|有货|缺货|补货|预售/, "买家咨询库存或补货情况"],
    [/赠品|配件|包装|清单|包含|自带/, "买家咨询赠品、配件或包装清单"],
  ];
  for (const [pattern, intent] of rules) {
    if (pattern.test(source)) return intent;
  }
  if (title) return `买家咨询「${title}」相关信息`;
  return "买家咨询该知识卡片中的商品或服务信息";
}

function rawFileFor(sourceFile) {
  return sourceFile.replace(/_qa_items\.json$/, "_raw_cards.json");
}

function valueCount(value) {
  if (value == null) return 0;
  if (Array.isArray(value)) return value.length;
  if (typeof value === "object") return Object.values(value).some((item) => valueCount(item) > 0) ? 1 : 0;
  return value ? 1 : 0;
}

function conditionLabel(value) {
  const labels = {
    INCLUDE: "包含",
    EXCLUDE: "不包含",
    EQUAL: "等于",
    NOT_EQUAL: "不等于",
    CONTAINS: "包含",
    NOT_CONTAINS: "不包含",
  };
  return labels[value] || value || "-";
}

function orderStatusLabel(value) {
  const labels = {
    WAIT_PAY: "待付款",
    WAIT_SHIP: "待发货",
    WAIT_RECEIVE: "待收货",
    FINISHED: "交易完成",
    CLOSED: "交易关闭",
    PRE_SALE: "售前",
    SALE: "售中",
    AFTER_SALE: "售后中",
    REFUNDING: "退款中",
    REFUNDED: "已退款",
  };
  return labels[value] || value || "-";
}

function clippedList(values, formatter, limit = 3) {
  const list = Array.isArray(values) ? values.filter((item) => item != null) : [];
  if (!list.length) return "";
  const shown = list.slice(0, limit).map(formatter).filter(Boolean);
  const rest = list.length > limit ? `；等 ${list.length} 个` : "";
  return `${shown.join("；")}${rest}`;
}

function formatSpu(item) {
  const skuIds = Array.isArray(item?.skuIds) ? item.skuIds : [];
  const full = arguments[1]?.full === true;
  const shownSkuIds = full ? skuIds : skuIds.slice(0, 2);
  const skuText = skuIds.length ? `SKU ${shownSkuIds.join("、")}${!full && skuIds.length > 2 ? ` 等 ${skuIds.length} 个` : ""}` : "全部 SKU";
  return `店铺ID ${item?.thirdShopId || "-"} / 商品ID ${item?.spuId || "-"} / ${skuText}`;
}

function formatShop(item) {
  const cids = Array.isArray(item?.cids) ? item.cids : [];
  const full = arguments[1]?.full === true;
  const shownCids = full ? cids : cids.slice(0, 2);
  return `店铺ID ${item?.thirdShopId || item || "-"}${cids.length ? ` / 类目 ${shownCids.join("、")}${!full && cids.length > 2 ? ` 等 ${cids.length} 个` : ""}` : ""}`;
}

function formatRule(item) {
  const keywords = Array.isArray(item?.keywords) ? item.keywords.join("、") : "";
  return `${item?.field || "字段"} ${conditionLabel(item?.condition)} ${keywords || "-"}`;
}

function formatSimpleIds(values, prefix) {
  return clippedList(values, (item) => `${prefix} ${typeof item === "object" ? JSON.stringify(item) : item}`, 4);
}

function formatProductCondition(value) {
  if (!value || typeof value !== "object") return "";
  return formatSpu(value, arguments[1]);
}

function formatObject(value) {
  if (Array.isArray(value)) return clippedList(value, (item) => (typeof item === "object" ? JSON.stringify(item) : String(item)), 4);
  if (value && typeof value === "object") {
    const text = JSON.stringify(value);
    return arguments[1]?.full === true ? text : compactText(text, 260);
  }
  return value ? String(value) : "";
}

function conditionDetailList(value, formatter) {
  const list = Array.isArray(value) ? value.filter((item) => item != null) : [value].filter((item) => item != null);
  return list
    .map((item) => formatter(item, { full: true }))
    .map((item) => normalizeText(item))
    .filter(Boolean);
}

function summarizeConditionDetails(details, limit) {
  if (!details.length) return "";
  const safeLimit = Math.max(1, Number(limit || 3));
  const shown = details.slice(0, safeLimit);
  const rest = details.length > safeLimit ? `；等 ${details.length} 个` : "";
  return `${shown.join("；")}${rest}`;
}

function addConditionRow(rows, scope, type, value, formatter, limit) {
  const count = valueCount(value);
  if (!count) return;
  const details = conditionDetailList(value, formatter);
  const safeLimit = Math.max(1, Number(limit || 3));
  const fullInlineText = details.join("；");
  const needsFullText = details.length > safeLimit || fullInlineText.length > 180;
  const text = needsFullText ? summarizeConditionDetails(details, safeLimit) : fullInlineText;
  const fullText = needsFullText && scope === "in" ? details.join("\n") : "";
  rows.push([scope, type, count, compactText(text, 320), fullText]);
}

function addConditionBlock(rows, scope, condition) {
  if (!condition || typeof condition !== "object") return;
  addConditionRow(rows, scope, "spu", condition.spu, formatSpu, 3);
  addConditionRow(rows, scope, "group", condition.productGroupId, (item) => `分组ID ${item}`, 4);
  addConditionRow(rows, scope, "rule", condition.rules, formatRule, 3);
  addConditionRow(rows, scope, "seller", condition.sellerGroup, (item) => `客服组 ${typeof item === "object" ? JSON.stringify(item) : item}`, 3);
  addConditionRow(rows, scope, "shop", condition.shop, formatShop, 4);
  addConditionRow(rows, scope, "platform", condition.platform, (item) => `平台 ${typeof item === "object" ? JSON.stringify(item) : item}`, 4);
}

function summarizeCardConditions(card) {
  const rows = [];
  addConditionBlock(rows, "in", card.includeCondition);
  addConditionBlock(rows, "ex", card.excludeCondition);
  addConditionRow(rows, "pc", "product", card.productCondition, formatProductCondition, 1);
  addConditionRow(rows, "time", "time", card.timeliness, formatObject, 1);
  addConditionRow(rows, "cycle", "cycle", card.cycleTimeliness, formatObject, 1);
  addConditionRow(rows, "order", "order", card.orderStatus, (item) => orderStatusLabel(item), 6);
  return rows.length ? rows : 0;
}

async function forEachJsonArrayObject(file, onObject) {
  const stream = createReadStream(file, { encoding: "utf8", highWaterMark: 1024 * 1024 });
  let current = "";
  let depth = 0;
  let inString = false;
  let escaping = false;
  let started = false;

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
        if (escaping) {
          escaping = false;
        } else if (char === "\\") {
          escaping = true;
        } else if (char === "\"") {
          inString = false;
        }
        continue;
      }

      if (char === "\"") {
        inString = true;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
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

function buildCardItemFromRaw(card, datasetMeta, platformNo) {
  const chunks = Array.isArray(card.content) ? card.content : [];
  const labels = labelsFor(card);
  const qaPairs = [];
  const nonQaChunks = [];
  const sampleTexts = [];

  for (const chunk of chunks) {
    const rawContent = normalizeText(chunk.content);
    if (!rawContent) continue;
    if (sampleTexts.length < 3) sampleTexts.push(compactText(rawContent, 140));
    const parsed = parseQA(rawContent);
    if (parsed) {
      qaPairs.push({
        pairNo: qaPairs.length + 1,
        chunkId: chunk.id || "",
        chunkIndex: chunk.index ?? "",
        q: compactText(parsed.q, 1200),
        a: compactText(parsed.a, 1800),
        rawContent: compactText(parsed.text, 900),
      });
    } else {
      nonQaChunks.push({
        chunkNo: nonQaChunks.length + 1,
        chunkId: chunk.id || "",
        chunkIndex: chunk.index ?? "",
        rawContent: compactText(rawContent, 140),
      });
    }
  }

  const title = pickKnowledgeTitle(card);
  const inferredIntent = inferBuyerIntent({
    title,
    cardType: card.type || "",
    labels,
    chunks: nonQaChunks.length ? nonQaChunks.slice(0, 4).map((chunk) => chunk.rawContent) : sampleTexts,
  });
  const firstQa = qaPairs[0] || null;
  const firstNonQa = nonQaChunks[0] || null;
  const hasQa = qaPairs.length > 0;

  return {
    key: `${datasetMeta.platformId}:${card.id || platformNo}`,
    platformNo,
    platformId: datasetMeta.platformId,
    platformLabel: datasetMeta.platformLabel,
    cardId: card.id || "",
    cardTitle: title,
    cardType: card.type || "",
    ifOpen: card.ifOpen,
    ifBelievable: card.ifBelievable,
    labels,
    lastUpdatedAt: card.lastUpdatedAt || "",
    hasQa,
    qaCount: qaPairs.length,
    nonQaCount: nonQaChunks.length,
    chunkCount: chunks.length,
    inferredIntent,
    q: firstQa?.q || inferredIntent,
    a: firstQa?.a || "",
    preview: hasQa ? firstQa.q : firstNonQa?.rawContent || sampleTexts.join("\n"),
    qaPairs,
    nonQaChunks: nonQaChunks.slice(0, 4),
    conditionRows: summarizeCardConditions(card),
  };
}

async function buildCardItemsFromRawFile(rawPath, datasetMeta) {
  const items = [];
  let cardCount = 0;
  await forEachJsonArrayObject(rawPath, async (card) => {
    cardCount += 1;
    items.push(buildCardItemFromRaw(card, datasetMeta, cardCount));
  });
  return { items, cardCount };
}

function buildCardItemsFromQaItems(qaItems, datasetMeta) {
  const groups = new Map();
  for (const item of qaItems) {
    const cardId = item.cardId || `qa-${item.no}`;
    if (!groups.has(cardId)) {
      groups.set(cardId, {
        key: `${datasetMeta.platformId}:${cardId}`,
        platformNo: groups.size + 1,
        platformId: datasetMeta.platformId,
        platformLabel: datasetMeta.platformLabel,
        cardId,
        cardTitle: item.cardTitle || "",
        cardType: item.cardType || "",
        ifOpen: item.ifOpen,
        ifBelievable: item.ifBelievable,
        labels: item.labels || [],
        lastUpdatedAt: item.lastUpdatedAt || "",
        hasQa: true,
        qaCount: 0,
        nonQaCount: 0,
        chunkCount: 0,
        inferredIntent: item.q || "",
        q: item.q || "",
        a: item.a || "",
        preview: item.q || "",
        qaPairs: [],
        nonQaChunks: [],
        conditionRows: 0,
      });
    }
    const group = groups.get(cardId);
    group.qaPairs.push({
      pairNo: group.qaPairs.length + 1,
      chunkId: item.chunkId || "",
      chunkIndex: item.chunkIndex ?? "",
      q: compactText(item.q, 1600),
      a: compactText(item.a, 2200),
      rawContent: compactText(item.rawContent, 1200),
    });
    group.qaCount = group.qaPairs.length;
    group.chunkCount += 1;
  }
  return Array.from(groups.values()).map((item, index) => ({ ...item, platformNo: index + 1 }));
}

if (mysqlRuntimeMode) {
  for (const source of sources) {
    datasets.push({
      source,
      stats: {
        platformId: source.id,
        platformLabel: source.label || source.id,
        file: source.file,
        generatedAt: "MySQL runtime",
        cardCount: 0,
        knowledgeCount: 0,
        qaCount: 0,
        nonQaCount: 0,
        noQaCardCount: 0,
      },
      items: [],
    });
  }
} else {
  for (const source of sources) {
    const fullPath = path.resolve(source.file);
    const data = JSON.parse(await readFile(fullPath, "utf8"));
    const platformId = data.stats?.platformId || source.id;
    const platformLabel = source.label || data.stats?.platformLabel || source.id;
    const datasetMeta = { platformId, platformLabel };
    let cardItems = [];
    let rawCardCount = 0;

    try {
      const rawResult = await buildCardItemsFromRawFile(path.resolve(rawFileFor(source.file)), datasetMeta);
      rawCardCount = rawResult.cardCount;
      cardItems = rawResult.items;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      cardItems = buildCardItemsFromQaItems(data.items || [], datasetMeta);
      rawCardCount = cardItems.length;
    }

    const qaCount = cardItems.reduce((sum, item) => sum + item.qaCount, 0);
    const nonQaCount = cardItems.reduce((sum, item) => sum + item.nonQaCount, 0);
    const noQaCardCount = cardItems.filter((item) => !item.hasQa).length;
    datasets.push({
      source,
      stats: {
        ...data.stats,
        platformId,
        platformLabel,
        file: source.file,
        cardCount: rawCardCount || data.stats?.cardCount || cardItems.length,
        knowledgeCount: cardItems.length,
        qaCount,
        nonQaCount,
        noQaCardCount,
      },
      items: cardItems,
    });
  }
}

function sortCardItems(items) {
  return [...items].sort((left, right) => {
    const leftShop = left.cardType === "SHOP" ? 0 : 1;
    const rightShop = right.cardType === "SHOP" ? 0 : 1;
    if (leftShop !== rightShop) return leftShop - rightShop;
    return String(right.lastUpdatedAt || "").localeCompare(String(left.lastUpdatedAt || ""));
  });
}

for (const dataset of datasets) {
  dataset.items = sortCardItems(dataset.items);
}

let globalNo = 0;
const items = datasets.flatMap((dataset) =>
  dataset.items.map((item) => ({
    ...item,
    globalNo: ++globalNo,
  })),
);

const platformIndexById = new Map(datasets.map((dataset, index) => [dataset.stats.platformId, index]));

function packQaPairs(pairs) {
  if (!pairs?.length) return 0;
  return pairs.map((pair) => [
    pair.chunkId || "",
    pair.chunkIndex || "",
    pair.q || "",
    pair.a || "",
  ]);
}

function packNonQaChunks(chunks) {
  return 0;
}

function packConditionRows(rows) {
  return rows?.length ? rows : 0;
}

function packItem(item) {
  return [
    item.platformNo,
    platformIndexById.get(item.platformId) ?? 0,
    item.cardId || "",
    item.cardTitle || "",
    item.cardType || "",
    item.ifOpen ? 1 : 0,
    item.ifBelievable ? 1 : 0,
    (item.labels || []).join("\u001f"),
    item.lastUpdatedAt || "",
    item.hasQa ? 1 : 0,
    item.qaCount || 0,
    item.nonQaCount || 0,
    item.chunkCount || 0,
    item.inferredIntent || "",
    item.hasQa ? item.q || "" : "",
    item.hasQa ? item.a || "" : "",
    item.preview || "",
    item.globalNo,
    packQaPairs(item.qaPairs),
    packNonQaChunks(item.nonQaChunks),
    packConditionRows(item.conditionRows),
  ];
}

const payload = {
  runtime: mysqlRuntimeMode ? "mysql" : "static",
  generatedAt: new Date().toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC"),
  platforms: datasets.map((dataset) => ({
    platformId: dataset.stats.platformId,
    platformLabel: dataset.stats.platformLabel,
    generatedAt: dataset.stats.generatedAt,
    cardCount: dataset.stats.cardCount || 0,
    knowledgeCount: dataset.stats.knowledgeCount || dataset.items.length,
    qaCount: dataset.stats.qaCount || 0,
    nonQaCount: dataset.stats.nonQaCount || 0,
    noQaCardCount: dataset.stats.noQaCardCount || 0,
  })),
  totals: {
    knowledgeCount: items.length,
    qaCount: datasets.reduce((sum, dataset) => sum + Number(dataset.stats.qaCount || 0), 0),
    cardCount: datasets.reduce((sum, dataset) => sum + Number(dataset.stats.cardCount || 0), 0),
    nonQaCount: datasets.reduce((sum, dataset) => sum + Number(dataset.stats.nonQaCount || 0), 0),
    noQaCardCount: datasets.reduce((sum, dataset) => sum + Number(dataset.stats.noQaCardCount || 0), 0),
  },
  items: items.map(packItem),
};

const dataJson = JSON.stringify(payload)
  .replace(/</g, "\\u003c")
  .replace(/>/g, "\\u003e")
  .replace(/&/g, "\\u0026")
  .replace(/\u2028/g, "\\u2028")
  .replace(/\u2029/g, "\\u2029");

const htmlBody = await readFile(path.resolve("work/knowledge_qa_browser_body.html"), "utf8");
const html = htmlBody.replace("${dataJson}", dataJson);

const outputPath = path.resolve("outputs/tanyu_knowledge_qa_browser.html");
await writeFile(outputPath, html, "utf8");
console.log(outputPath);
