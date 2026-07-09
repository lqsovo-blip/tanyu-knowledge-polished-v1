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

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>探域知识库话术工作台</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f4f6f9;
      --panel: #ffffff;
      --panel-soft: #f8fafc;
      --line: #d8e0ea;
      --line-strong: #b8c5d4;
      --text: #16202a;
      --muted: #5f6d7b;
      --faint: #8895a4;
      --blue: #1769e0;
      --blue-soft: #e8f1ff;
      --green: #127a52;
      --green-soft: #e7f5ee;
      --amber: #8a6200;
      --amber-soft: #fff3d6;
      --red: #b3261e;
      --red-soft: #fff0ed;
      --focus: 0 0 0 3px rgba(23, 105, 224, 0.16);
    }

    * {
      box-sizing: border-box;
    }

    html,
    body {
      height: 100%;
    }

    body {
      margin: 0;
      overflow: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: "Microsoft YaHei", "PingFang SC", "Segoe UI", Arial, sans-serif;
      font-size: 14px;
      line-height: 1.5;
    }

    button,
    input,
    select,
    textarea {
      font: inherit;
    }

    button {
      min-height: 34px;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      background: var(--panel);
      color: var(--text);
      cursor: pointer;
      padding: 6px 10px;
    }

    button:hover {
      border-color: var(--blue);
      color: var(--blue);
    }

    button.primary {
      border-color: var(--blue);
      background: var(--blue);
      color: #fff;
    }

    button.primary:hover {
      border-color: #1058c3;
      background: #1058c3;
      color: #fff;
    }

    button.danger {
      border-color: #dc2626;
      background: #fff7f7;
      color: #b42318;
    }

    button.danger:hover {
      border-color: #b42318;
      background: #fee2e2;
      color: #991b1b;
    }

    button:disabled {
      cursor: not-allowed;
      opacity: 0.6;
    }

    .actionTriggerInput {
      position: absolute;
      width: 1px;
      height: 1px;
      opacity: 0;
      pointer-events: none;
    }

    .actionButton {
      display: inline-grid;
      place-items: center;
      min-height: 34px;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      background: var(--panel);
      color: var(--text);
      cursor: pointer;
      padding: 6px 10px;
      text-align: center;
      user-select: none;
    }

    .actionButton:hover,
    .actionButton:focus {
      border-color: var(--blue);
      color: var(--blue);
      outline: none;
    }

    .actionButton.primary {
      border-color: var(--blue);
      background: var(--blue);
      color: #fff;
    }

    .actionButton.primary:hover,
    .actionButton.primary:focus {
      border-color: #1058c3;
      background: #1058c3;
      color: #fff;
    }

    .actionButton.disabled,
    .actionButton:disabled,
    .actionTriggerInput:disabled + .actionButton {
      cursor: not-allowed;
      opacity: 0.68;
      pointer-events: none;
    }

    .shell {
      display: grid;
      grid-template-rows: auto auto minmax(0, 1fr);
      height: 100vh;
    }

    .topbar {
      display: grid;
      grid-template-columns: minmax(280px, 1fr) auto;
      align-items: center;
      gap: 18px;
      border-bottom: 1px solid var(--line);
      background: var(--panel);
      padding: 12px 16px;
    }

    .topRight {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 12px;
      min-width: 0;
    }

    .userBar {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 4px;
    }

    .userBar[hidden],
    .adminOnly[hidden] {
      display: none;
    }

    .userName {
      max-width: 160px;
      overflow: hidden;
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
      padding: 0 6px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .syncButton {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      min-height: 34px;
      border-color: #d7e4f5;
      background: #fff;
      color: var(--text);
      font-weight: 800;
    }

    .syncButton::before {
      width: 8px;
      height: 8px;
      border-radius: 999px;
      background: var(--muted);
      content: "";
    }

    .syncButton.ok::before {
      background: var(--green);
      box-shadow: 0 0 0 3px rgba(43, 138, 62, .12);
    }

    .syncButton.error::before {
      background: var(--red);
      box-shadow: 0 0 0 3px rgba(197, 48, 48, .12);
    }

    .realtimeDialog {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      width: min(920px, calc(100vw - 36px));
      max-height: min(780px, calc(100vh - 36px));
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      box-shadow: var(--shadow);
    }

    .realtimeBody {
      display: grid;
      gap: 12px;
      min-height: 0;
      overflow: auto;
      padding: 14px;
    }

    .syncOverview {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 10px;
    }

    .syncMetric {
      display: grid;
      gap: 4px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 10px;
    }

    .syncMetric span {
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
    }

    .syncMetric b {
      color: var(--text);
      font-size: 14px;
      overflow-wrap: anywhere;
    }

    .syncInfo {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      min-width: 0;
      color: var(--muted);
      font-size: 12px;
    }

    .syncPill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      border: 1px solid #d7e4f5;
      border-radius: 999px;
      background: #fff;
      padding: 4px 8px;
      white-space: nowrap;
    }

    .syncPill strong {
      color: var(--text);
    }

    .syncPill.ok strong {
      color: var(--green);
    }

    .syncPill.error strong {
      color: var(--red);
    }

    .syncActions {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
    }

    .syncDeleteProgress {
      min-height: 38px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      color: var(--muted);
      padding: 9px 10px;
      font-size: 12px;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }

    .syncLogList {
      display: grid;
      gap: 8px;
      min-height: 120px;
    }

    .syncLogItem {
      display: grid;
      gap: 7px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      padding: 10px;
    }

    .syncLogHead {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      color: var(--text);
      font-size: 13px;
      font-weight: 800;
    }

    .syncLogCards {
      display: grid;
      gap: 6px;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.55;
    }

    .manualDialog {
      width: min(1080px, calc(100vw - 36px));
    }

    .manualToolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 10px;
    }

    .manualHint {
      color: var(--muted);
      font-size: 12px;
      line-height: 1.55;
    }

    .manualTabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .manualTab {
      border-color: #d7e4f5;
      background: #fff;
      color: var(--muted);
      font-weight: 800;
    }

    .manualTab.active {
      border-color: var(--blue);
      background: var(--blue-soft);
      color: var(--blue);
    }

    .manualLogCard {
      display: block;
      width: 100%;
      border: 1px solid transparent;
      border-radius: 8px;
      background: #fff;
      color: inherit;
      cursor: pointer;
      padding: 7px 8px;
      text-align: left;
    }

    .manualLogCard:hover {
      border-color: #c8d7ef;
      background: #f8fbff;
    }

    .manualLogCard.deleted {
      cursor: default;
    }

    .syncChangeTag {
      display: inline-flex;
      align-items: center;
      border-radius: 999px;
      padding: 2px 7px;
      font-size: 12px;
      font-weight: 800;
    }

    .syncChangeTag.added {
      background: var(--green-soft);
      color: var(--green);
    }

    .syncChangeTag.updated {
      background: var(--blue-soft);
      color: var(--blue);
    }

    .syncChangeTag.deleted {
      background: var(--red-soft);
      color: var(--red);
    }

    h1,
    h2,
    h3 {
      margin: 0;
      line-height: 1.25;
    }

    h1 {
      font-size: 20px;
      font-weight: 700;
    }

    .subtitle {
      margin-top: 3px;
      color: var(--muted);
      font-size: 12px;
    }

    .stats {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 8px;
    }

    .stat {
      min-width: 94px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 6px 10px;
      text-align: right;
    }

    .stat b {
      display: block;
      font-size: 16px;
    }

    .stat span {
      color: var(--muted);
      font-size: 12px;
    }

    .workspace {
      display: grid;
      grid-template-columns: 282px minmax(360px, 430px) minmax(520px, 1fr);
      min-height: 0;
      border-top: 0;
    }

    .panel {
      min-width: 0;
      min-height: 0;
      border-right: 1px solid var(--line);
      background: var(--panel);
    }

    .filterPanel {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
    }

    .filterBlock {
      display: grid;
      gap: 10px;
      border-bottom: 1px solid var(--line);
      padding: 14px;
    }

    .field {
      display: grid;
      gap: 5px;
      min-width: 0;
    }

    .field span {
      color: var(--muted);
      font-size: 12px;
    }

    .searchBox {
      position: relative;
      display: grid;
      min-width: 0;
    }

    .searchBox input {
      padding-right: 38px;
    }

    .searchClearBtn {
      position: absolute;
      right: 7px;
      top: 50%;
      display: grid;
      place-items: center;
      width: 24px;
      height: 24px;
      border: 0;
      border-radius: 50%;
      background: #edf1f4;
      color: var(--muted);
      font-size: 18px;
      line-height: 1;
      cursor: pointer;
    }

    .searchClearBtn:hover {
      background: #dce5ec;
      color: var(--text);
    }

    .searchClearBtn[hidden] {
      display: none;
    }

    input,
    select,
    textarea {
      width: 100%;
      min-width: 0;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      background: #fff;
      color: var(--text);
      outline: none;
      padding: 8px 10px;
    }

    input:focus,
    select:focus,
    textarea:focus {
      border-color: var(--blue);
      box-shadow: var(--focus);
    }

    textarea {
      resize: none;
      line-height: 1.65;
    }

    .platforms {
      overflow: auto;
      padding: 12px;
    }

    .modalBackdrop {
      position: fixed;
      inset: 0;
      display: grid;
      place-items: center;
      background: rgba(15, 23, 32, 0.38);
      padding: 20px;
      z-index: 50;
    }

    .modalBackdrop[hidden] {
      display: none;
    }

    .scrapeDialog {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      width: min(1180px, 96vw);
      max-height: min(760px, 92vh);
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      box-shadow: 0 20px 60px rgba(15, 23, 32, 0.22);
    }

    .adminDialog {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      width: min(940px, 94vw);
      max-height: min(680px, 90vh);
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      box-shadow: 0 20px 60px rgba(15, 23, 32, 0.22);
    }

    .adminSubDialog {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      width: min(1180px, 96vw);
      max-height: min(820px, 94vh);
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      box-shadow: 0 20px 60px rgba(15, 23, 32, 0.22);
    }

    .adminBody {
      display: grid;
      gap: 12px;
      min-height: 0;
      overflow: auto;
      padding: 14px;
    }

    .adminHome {
      display: grid;
      gap: 12px;
      min-width: 0;
    }

    .adminHero {
      display: grid;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 12px;
      align-items: end;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 14px;
    }

    .adminHero p {
      margin: 4px 0 0;
      color: var(--muted);
      font-size: 13px;
      line-height: 1.55;
    }

    .adminMetricGrid {
      display: grid;
      grid-template-columns: repeat(3, minmax(120px, 1fr));
      gap: 8px;
    }

    .adminMetric {
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      padding: 10px 12px;
    }

    .adminMetric b {
      display: block;
      font-size: 20px;
      line-height: 1.2;
    }

    .adminMetric span {
      color: var(--muted);
      font-size: 12px;
    }

    .adminCards {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 12px;
    }

    .adminActionCard {
      display: grid;
      align-content: space-between;
      gap: 14px;
      min-height: 190px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      padding: 14px;
      text-align: left;
    }

    .adminActionCard:hover {
      border-color: var(--blue);
      color: var(--text);
      box-shadow: 0 8px 22px rgba(23, 105, 224, 0.12);
    }

    .adminActionCard strong {
      display: block;
      margin-bottom: 6px;
      font-size: 16px;
    }

    .adminActionCard span {
      color: var(--muted);
      font-size: 12px;
      line-height: 1.6;
    }

    .adminSubBody {
      display: grid;
      align-content: start;
      gap: 12px;
      min-height: 0;
      overflow: auto;
      padding: 14px;
    }

    .adminSection {
      display: grid;
      gap: 10px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      padding: 12px;
    }

    .adminSection h3 {
      font-size: 14px;
    }

    .adminToolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .adminToolbar .field {
      width: min(360px, 100%);
    }

    .logFilterGrid {
      display: grid;
      grid-template-columns: minmax(0, 1.2fr) minmax(180px, .8fr) minmax(180px, .8fr) auto;
      gap: 10px;
      align-items: end;
      width: 100%;
    }

    .syncLogControls {
      grid-template-columns: minmax(0, 1.2fr) minmax(180px, .8fr) auto;
    }

    .logActionTabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .logActionTab {
      border-color: #d7e4f5;
      background: #fff;
      color: var(--muted);
      font-weight: 800;
    }

    .logActionTab.active {
      border-color: var(--blue);
      background: var(--blue-soft);
      color: var(--blue);
    }

    .operationSummary {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 10px;
    }

    .operationSummary span {
      display: grid;
      gap: 2px;
      color: var(--muted);
      font-size: 12px;
    }

    .operationSummary b {
      color: var(--text);
      font-size: 18px;
    }

    .adminTableWrap {
      overflow: auto;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
    }

    .adminTable {
      width: 100%;
      min-width: 900px;
      border-collapse: collapse;
      font-size: 13px;
    }

    .adminTable th,
    .adminTable td {
      border-bottom: 1px solid var(--line);
      padding: 9px 10px;
      text-align: left;
      vertical-align: top;
    }

    .adminTable th {
      position: sticky;
      top: 0;
      z-index: 1;
      background: var(--panel-soft);
      color: var(--muted);
      font-size: 12px;
      font-weight: 700;
    }

    .adminTable tr:last-child td {
      border-bottom: 0;
    }

    .adminTable code {
      color: var(--text);
      font-family: Consolas, "Courier New", monospace;
      font-size: 12px;
      overflow-wrap: anywhere;
    }

    .rolePill {
      display: inline-flex;
      align-items: center;
      min-height: 24px;
      border-radius: 999px;
      background: var(--blue-soft);
      color: var(--blue);
      padding: 2px 8px;
      font-size: 12px;
      font-weight: 700;
    }

    .rolePill.admin {
      background: var(--amber-soft);
      color: var(--amber);
    }

    .passwordCell {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 220px;
    }

    .passwordCell code {
      flex: 1;
    }

    .logItem {
      display: grid;
      gap: 4px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 8px 10px;
    }

    .logItem strong {
      overflow-wrap: anywhere;
    }

    .logMeta {
      color: var(--muted);
      font-size: 12px;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }

    .logList {
      display: grid;
      gap: 8px;
      min-width: 0;
    }

    .pager {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
    }

    .pagerInfo {
      color: var(--muted);
      font-size: 12px;
    }

    .adminStatus {
      min-height: 24px;
      color: var(--muted);
      font-size: 12px;
      line-height: 1.5;
    }

    .adminStatus.ok {
      color: var(--green);
    }

    .adminStatus.error {
      color: var(--red);
    }

    .modalHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      border-bottom: 1px solid var(--line);
      padding: 12px 14px;
    }

    .modalHeader h2 {
      font-size: 17px;
    }

    .scrapeBody {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(320px, 380px);
      gap: 10px;
      min-height: 0;
      overflow: auto;
      padding: 14px;
    }

    #scrapeCookieInput {
      height: 150px;
      font-size: 12px;
      line-height: 1.45;
    }

    .scrapeForm,
    .scrapeRuntime {
      display: grid;
      align-content: start;
      gap: 10px;
      min-width: 0;
    }

    .scrapeForm {
      grid-template-columns: repeat(2, minmax(0, 1fr));
      align-items: start;
    }

    .scrapeSection {
      display: grid;
      gap: 10px;
      min-width: 0;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      padding: 10px;
    }

    .scrapeSection.wide {
      grid-column: 1 / -1;
    }

    .scrapeSectionHeader {
      display: grid;
      gap: 4px;
      min-width: 0;
    }

    .scrapeSectionHeader h3 {
      color: var(--text);
      font-size: 14px;
      line-height: 1.35;
    }

    .scrapeSectionHeader p {
      color: var(--muted);
      font-size: 12px;
      line-height: 1.55;
    }

    .presetRow {
      display: grid;
      align-items: stretch;
      gap: 8px;
      min-width: 0;
    }

    .presetRow .field {
      margin: 0;
    }

    .scrapeNote {
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      color: var(--muted);
      padding: 8px 10px;
      font-size: 12px;
      line-height: 1.55;
    }

    .scrapeActions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .multiPlatformList {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      min-height: 32px;
    }

    .multiPlatformItem {
      display: inline-flex;
      align-items: center;
      min-height: 30px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      color: var(--text);
      padding: 5px 9px;
      font-size: 12px;
      font-weight: 700;
    }

    .multiPlatformItem.running {
      border-color: #9fbbe7;
      background: var(--blue-soft);
      color: var(--blue);
    }

    .multiPlatformItem.completed {
      border-color: #b9dfc9;
      background: var(--green-soft);
      color: var(--green);
    }

    .multiPlatformItem.failed {
      border-color: #f0c0b8;
      background: var(--red-soft);
      color: var(--red);
    }

    .scheduleSummary {
      min-height: 38px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      color: var(--muted);
      padding: 8px 10px;
      font-size: 12px;
      line-height: 1.55;
      overflow-wrap: anywhere;
    }

    .scheduleSummary.active {
      border-color: #b9dfc9;
      background: var(--green-soft);
      color: var(--green);
    }

    .scheduleSummary.error {
      border-color: #f0c0b8;
      background: var(--red-soft);
      color: var(--red);
    }

    .scrapeStatus {
      min-height: 34px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      color: var(--muted);
      padding: 7px 10px;
      font-size: 12px;
      overflow-wrap: anywhere;
    }

    .scrapeStatus.ok {
      border-color: #b9dfc9;
      background: var(--green-soft);
      color: var(--green);
    }

    .scrapeStatus.error {
      border-color: #f0c0b8;
      background: var(--red-soft);
      color: var(--red);
    }

    .scrapeLogs {
      width: 100%;
      min-height: 320px;
      max-height: calc(92vh - 270px);
      margin: 0;
      overflow: auto;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #0f1720;
      color: #dbe7f3;
      padding: 8px;
      font-family: Consolas, "Courier New", monospace;
      font-size: 11px;
      line-height: 1.45;
      white-space: pre-wrap;
    }

    .platformButton {
      display: grid;
      width: 100%;
      gap: 4px;
      margin-bottom: 8px;
      border-color: var(--line);
      background: var(--panel-soft);
      text-align: left;
    }

    .platformButton.active {
      border-color: var(--blue);
      background: var(--blue-soft);
      box-shadow: inset 3px 0 0 var(--blue);
      color: var(--text);
    }

    .platformButton b {
      font-size: 13px;
      overflow-wrap: anywhere;
    }

    .platformButton span {
      color: var(--muted);
      font-size: 12px;
    }

    .taskPanel {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      background: #fff;
    }

    .taskTools {
      display: grid;
      gap: 8px;
      border-bottom: 1px solid var(--line);
      padding: 10px;
    }

    .taskToolsTop {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }

    .resultCount {
      color: var(--muted);
      white-space: nowrap;
      font-size: 13px;
    }

    .taskPager {
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      align-items: center;
      gap: 8px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--panel-soft);
      padding: 7px;
    }

    .taskPager button {
      min-height: 30px;
      padding: 5px 9px;
      white-space: nowrap;
    }

    .taskPageMiddle {
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-width: 0;
      color: var(--muted);
      font-size: 12px;
    }

    .taskPageMiddle input {
      width: 64px;
      padding: 5px 8px;
      text-align: center;
    }

    .taskPageSize {
      color: var(--muted);
      font-size: 12px;
      white-space: nowrap;
    }

    .taskList {
      position: relative;
      overflow: auto;
      overscroll-behavior: contain;
      overflow-anchor: none;
      scrollbar-gutter: stable;
    }

    .taskSpacer {
      position: relative;
      width: 100%;
      min-height: 100%;
      overflow-anchor: none;
    }

    .taskRowsLayer {
      position: absolute;
      inset: 0 0 auto;
      height: 0;
      overflow: visible;
      overflow-anchor: none;
    }

    .taskRow {
      display: grid;
      position: absolute;
      left: 0;
      right: 0;
      width: 100%;
      height: 148px;
      gap: 6px;
      border: 0;
      border-bottom: 1px solid var(--line);
      border-radius: 0;
      background: #fff;
      padding: 11px 12px;
      text-align: left;
      overflow-anchor: none;
      will-change: transform;
    }

    .taskRow:hover {
      background: #f7fbff;
    }

    .taskRow.active {
      background: var(--blue-soft);
      box-shadow: inset 3px 0 0 var(--blue);
    }

    .taskTop {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .taskNo {
      min-width: 62px;
      color: var(--blue);
      font-weight: 700;
    }

    .taskTitle {
      overflow: hidden;
      font-weight: 650;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .badges {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }

    .badge {
      display: inline-flex;
      align-items: center;
      min-height: 21px;
      border-radius: 999px;
      padding: 2px 8px;
      font-size: 12px;
      white-space: nowrap;
    }

    .badge.blue {
      background: var(--blue-soft);
      color: #174ea6;
    }

    .badge.green {
      background: var(--green-soft);
      color: var(--green);
    }

    .badge.amber {
      background: var(--amber-soft);
      color: var(--amber);
    }

    .badge.red {
      background: var(--red-soft);
      color: var(--red);
    }

    .badge.liveAdded {
      background: var(--green-soft);
      color: var(--green);
      font-weight: 800;
    }

    .badge.liveUpdated {
      background: var(--blue-soft);
      color: var(--blue);
      font-weight: 800;
    }

    .preview {
      display: -webkit-box;
      overflow: hidden;
      color: var(--muted);
      font-size: 13px;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      white-space: normal;
    }

    .detailPanel {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      min-width: 0;
      min-height: 0;
      background: var(--bg);
    }

    .detailHeader {
      display: grid;
      gap: 9px;
      border-bottom: 1px solid var(--line);
      background: #fff;
      padding: 12px 14px;
    }

    .detailTitle {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      min-width: 0;
    }

    .detailTitle h2 {
      min-width: 0;
      overflow: hidden;
      font-size: 18px;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .detailActions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      justify-content: flex-end;
    }

    .detailBody {
      display: grid;
      grid-template-columns: minmax(320px, 1fr) minmax(330px, 40%);
      min-width: 0;
      min-height: 0;
    }

    .contextColumn,
    .polishColumn {
      min-width: 0;
      min-height: 0;
      overflow: auto;
    }

    .contextColumn {
      border-right: 1px solid var(--line);
      background: #fff;
    }

    .polishColumn {
      background: #fbfcfe;
      height: 100%;
      max-height: 100%;
      overflow-y: auto;
      overscroll-behavior: contain;
      overflow-anchor: none;
      scrollbar-gutter: stable;
      touch-action: pan-y;
    }

    .section {
      border-bottom: 1px solid var(--line);
    }

    .sectionHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      min-height: 42px;
      background: var(--panel-soft);
      padding: 9px 14px;
    }

    .sectionHeader h3 {
      font-size: 14px;
      font-weight: 700;
    }

    .textBlock {
      margin: 0;
      padding: 14px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
      font-family: inherit;
      font-size: 15px;
      line-height: 1.75;
    }

    .pairList {
      display: grid;
      gap: 10px;
      padding: 12px 14px 14px;
    }

    .pairCard {
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
    }

    .pairCardHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      background: var(--panel-soft);
      padding: 8px 10px;
      color: var(--muted);
      font-size: 12px;
    }

    .pairCard .textBlock {
      padding: 10px 12px;
      font-size: 14px;
      line-height: 1.65;
    }

    .conditionList {
      display: grid;
      gap: 10px;
      padding: 12px 14px 14px;
    }

    .conditionGroup {
      display: grid;
      grid-template-columns: 92px minmax(0, 1fr);
      gap: 10px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      padding: 10px;
    }

    .conditionScope {
      color: var(--text);
      font-weight: 700;
      font-size: 13px;
      line-height: 1.6;
    }

    .conditionItems {
      display: grid;
      gap: 8px;
      min-width: 0;
    }

    .conditionItem {
      display: grid;
      grid-template-columns: 112px minmax(0, 1fr);
      gap: 8px;
      align-items: start;
      color: var(--muted);
      font-size: 13px;
      line-height: 1.55;
    }

    .conditionItem b {
      color: var(--text);
      font-weight: 650;
    }

    .conditionItem span {
      overflow-wrap: anywhere;
    }

    .conditionTextWrap {
      display: grid;
      gap: 6px;
      min-width: 0;
    }

    .conditionSummary {
      display: -webkit-box;
      overflow: hidden;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      color: var(--muted);
      overflow-wrap: anywhere;
    }

    .conditionMoreBtn {
      width: fit-content;
      border-color: #b7cff5;
      background: #f5f9ff;
      color: #1d4ed8;
      font-size: 12px;
      padding: 5px 8px;
    }

    .conditionDialog {
      display: grid;
      grid-template-rows: auto minmax(0, 1fr);
      width: min(760px, 92vw);
      max-height: min(720px, 88vh);
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      box-shadow: 0 20px 60px rgba(15, 23, 32, 0.22);
    }

    .conditionModalBody {
      display: grid;
      gap: 10px;
      min-height: 0;
      overflow: auto;
      padding: 14px;
    }

    .conditionModalMeta {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      color: var(--muted);
      font-size: 13px;
    }

    .conditionFullText {
      max-height: min(560px, 68vh);
      overflow: auto;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #f8fafc;
      color: var(--text);
      font-size: 13px;
      line-height: 1.7;
      padding: 12px;
      white-space: pre-wrap;
      overflow-wrap: anywhere;
    }

    .metaGrid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 14px;
      padding: 12px 14px;
      color: var(--muted);
      font-size: 13px;
    }

    .metaGrid span {
      overflow-wrap: anywhere;
    }

    .polishInner {
      display: grid;
      gap: 12px;
      padding: 14px;
      overflow-anchor: none;
    }

    .polishToolbar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }

    .polishToolbar button[disabled] {
      cursor: not-allowed;
      opacity: 0.68;
    }

    .polishGrid {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      gap: 10px;
    }

    .styleChoiceGrid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px;
    }

    .styleChoiceWrap {
      position: relative;
      min-width: 0;
    }

    .styleChoiceInput {
      position: absolute;
      width: 1px;
      height: 1px;
      opacity: 0;
      pointer-events: none;
    }

    .styleChoice {
      display: grid;
      place-items: center;
      min-height: 34px;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      border-color: var(--line-strong);
      background: #fff;
      color: var(--text);
      cursor: pointer;
      padding: 6px 10px;
      text-align: center;
      user-select: none;
    }

    .styleChoice:hover,
    .styleChoiceInput:focus + .styleChoice {
      border-color: var(--blue);
      color: var(--blue);
    }

    .styleChoice.active,
    .styleChoiceInput:checked + .styleChoice {
      border-color: var(--blue);
      background: var(--blue-soft);
      color: var(--blue);
      font-weight: 700;
    }

    .textAreaGroup {
      display: grid;
      gap: 6px;
    }

    .textAreaGroup label {
      color: var(--muted);
      font-size: 12px;
    }

    #briefInput {
      height: 112px;
    }

    #resultInput {
      min-height: 280px;
      height: calc(100vh - 500px);
      overflow-y: auto;
      overscroll-behavior: contain;
      scrollbar-gutter: stable;
    }

    .polishStatus {
      min-height: 34px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      color: var(--muted);
      padding: 7px 10px;
      font-size: 13px;
    }

    .polishStatus.ok {
      border-color: #b9dfc9;
      background: var(--green-soft);
      color: var(--green);
    }

    .polishStatus.error {
      border-color: #f0c0b8;
      background: var(--red-soft);
      color: var(--red);
    }

    .polishHint {
      color: var(--muted);
      font-size: 12px;
      line-height: 1.55;
    }

    .polishLoading {
      position: sticky;
      top: 0;
      z-index: 6;
      display: flex;
      align-items: center;
      gap: 8px;
      border: 1px solid #b9d0ff;
      border-radius: 8px;
      background: #eef5ff;
      color: var(--blue);
      padding: 8px 10px;
      font-weight: 700;
      box-shadow: 0 8px 20px rgba(24, 92, 180, 0.12);
      opacity: 0;
      pointer-events: none;
      visibility: hidden;
      transition: opacity 0.12s ease;
    }

    .polishLoading.show {
      opacity: 1;
      pointer-events: auto;
      visibility: visible;
    }

    .polishSpinner {
      width: 16px;
      height: 16px;
      border: 2px solid #b8cdf7;
      border-top-color: var(--blue);
      border-radius: 999px;
      animation: spin 0.8s linear infinite;
      flex: 0 0 auto;
    }

    @keyframes spin {
      to {
        transform: rotate(360deg);
      }
    }

    .modelConfig {
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
      padding: 10px 12px;
    }

    .modelConfig summary {
      cursor: pointer;
      font-weight: 700;
    }

    .modelConfigBody {
      display: grid;
      gap: 10px;
      margin-top: 10px;
    }

    .tanyuConfig {
      border: 1px solid #cfe0ff;
      border-radius: 8px;
      background: #f7fbff;
      padding: 10px 12px;
      display: grid;
      gap: 8px;
    }

    .tanyuConfigHeader {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      font-weight: 700;
    }

    .configMeta {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 6px;
      color: var(--muted);
      font-size: 12px;
    }

    .configMeta span {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .empty {
      display: grid;
      min-height: 240px;
      place-items: center;
      color: var(--muted);
      padding: 20px;
      text-align: center;
    }

    .toast {
      position: fixed;
      left: 50%;
      bottom: 20px;
      transform: translateX(-50%);
      border-radius: 8px;
      background: #17202a;
      color: #fff;
      opacity: 0;
      padding: 9px 14px;
      pointer-events: none;
      transition: opacity 160ms ease;
      z-index: 30;
    }

    .toast.show {
      opacity: 1;
    }

    @media (max-width: 1180px) {
      body {
        overflow: auto;
      }

      .shell {
        min-height: 100vh;
        height: auto;
      }

      .workspace {
        grid-template-columns: 260px minmax(340px, 40%) minmax(420px, 1fr);
        min-height: calc(100vh - 88px);
      }
    }

    @media (min-width: 981px) and (max-width: 1180px) {
      body {
        overflow: hidden;
      }

      .shell {
        height: 100vh;
        min-height: 0;
      }

      .workspace {
        min-height: 0;
      }
    }

    @media (max-width: 980px) {
      .topbar {
        grid-template-columns: 1fr;
      }

      .topRight {
        align-items: flex-start;
        flex-direction: column;
      }

      .stats {
        justify-content: flex-start;
      }

      .workspace {
        grid-template-columns: 1fr;
      }

      .panel {
        border-right: 0;
        border-bottom: 1px solid var(--line);
      }

      .filterPanel {
        display: block;
      }

      .platforms {
        display: flex;
        gap: 8px;
        overflow-x: auto;
        padding: 10px 12px;
      }

      .platformButton {
        min-width: 220px;
        margin-bottom: 0;
      }

      .scrapeBody {
        grid-template-columns: 1fr;
      }

      .adminBody {
        overflow: auto;
      }

      .adminHero,
      .adminCards,
      .adminMetricGrid,
      .logFilterGrid,
      .operationSummary {
        grid-template-columns: 1fr;
      }

      .scrapeForm,
      .presetRow {
        grid-template-columns: 1fr;
      }

      .scrapeLogs {
        min-height: 220px;
      }

      .taskPanel {
        height: 58vh;
        min-height: 360px;
        max-height: 620px;
      }

      .detailBody {
        grid-template-columns: 1fr;
        grid-template-rows: minmax(420px, min(72vh, 680px)) minmax(0, auto);
      }

      .contextColumn {
        border-right: 0;
      }

      .polishColumn {
        height: min(72vh, 680px);
        min-height: 420px;
        order: -1;
        overflow: auto;
      }

      #resultInput {
        height: 300px;
      }

      .polishGrid {
        grid-template-columns: 1fr;
      }
    }

    @media (max-width: 560px) {
      .topbar,
      .filterBlock,
      .detailHeader {
        padding-left: 10px;
        padding-right: 10px;
      }

      .detailTitle {
        align-items: flex-start;
        flex-direction: column;
      }

      .detailActions {
        justify-content: flex-start;
      }

      .syncActions {
        justify-content: flex-start;
      }

      .syncOverview {
        grid-template-columns: 1fr;
      }

      .metaGrid {
        grid-template-columns: 1fr;
      }

      .conditionGroup,
      .conditionItem {
        grid-template-columns: 1fr;
      }
    }
      .permCheck {display:inline-flex;align-items:center;gap:4px;margin-right:10px;font-size:13px;cursor:pointer;white-space:nowrap;}
    .permCheck input[type=checkbox] {width:15px;height:15px;cursor:pointer;accent-color:#2563eb;}
    .permCheckGroup {display:flex;flex-wrap:wrap;gap:5px;padding:6px 0;}
    .permHint {font-size:12px;color:#6b7280;margin-left:4px;}
    .permCell {display:flex;flex-wrap:wrap;gap:3px;max-width:260px;}
    .permActionLink {cursor:pointer;font-size:12px;user-select:none;}
    .permActionLink:hover {text-decoration:underline;}
  </style>
</head>
<body>
  <div class="shell">
    <header class="topbar">
      <div>
        <h1>探域知识库话术工作台</h1>
        <div class="subtitle" id="generatedAt"></div>
      </div>
      <div class="topRight">
        <button class="syncButton" id="openRealtimeBtn" type="button" hidden>实时同步</button>
        <button class="syncButton" id="openManualReconcileBtn" type="button" hidden>手工对账</button>
        <button class="primary" id="openScrapeBtn" type="button">抓取控制台</button>
        <div class="userBar" id="userBar" hidden>
          <span class="userName" id="currentUserLabel"></span>
          <button class="adminOnly" id="adminPanelBtn" type="button" hidden>账号与记录</button>
          <button id="logoutBtn" type="button">退出</button>
        </div>
        <div class="stats">
          <div class="stat"><b id="statQa">0</b><span>Q/A 话术</span></div>
          <div class="stat"><b id="statCards">0</b><span>知识卡片</span></div>
          <div class="stat"><b id="statPlatforms">0</b><span>平台</span></div>
          <div class="stat"><b id="statNonQa">0</b><span>未写QA卡片</span></div>
        </div>
      </div>
    </header>

    <main class="workspace">
      <aside class="panel filterPanel">
        <div class="filterBlock">
          <label class="field">
            <span>搜索</span>
            <div class="searchBox">
              <input id="searchInput" name="tanyu-kb-search-no-autofill" type="text" inputmode="search" placeholder="编号、标题、Q、A、推断意图、原文摘要、标签" autocomplete="off" autocapitalize="off" data-lpignore="true" data-1p-ignore="true" spellcheck="false">
              <button class="searchClearBtn" id="clearSearchBtn" type="button" title="清空搜索" aria-label="清空搜索" hidden>×</button>
            </div>
          </label>
          <label class="field">
            <span>知识类型</span>
            <select id="typeFilter"></select>
          </label>
          <label class="field">
            <span>QA状态</span>
            <select id="qaFilter">
              <option value="all">全部知识卡片</option>
              <option value="has">已写 Q/A</option>
              <option value="missing">未写 Q/A</option>
            </select>
          </label>
          <label class="field">
            <span>状态</span>
            <select id="openFilter">
              <option value="all">全部启用状态</option>
              <option value="open">已启用</option>
              <option value="closed">未启用</option>
            </select>
          </label>
          <label class="field">
            <span>可信</span>
            <select id="trustFilter">
              <option value="all">全部可信状态</option>
              <option value="trusted">可信</option>
              <option value="untrusted">非可信</option>
            </select>
          </label>
          <button id="resetBtn" type="button">重置筛选</button>
        </div>
        <div class="platforms" id="platforms"></div>
      </aside>

      <section class="panel taskPanel">
        <div class="taskTools">
          <div class="taskToolsTop">
            <strong>任务列表</strong>
            <span class="resultCount" id="resultCount">0 张</span>
          </div>
          <select id="jumpSelect"></select>
          <div class="taskPager" id="taskPager">
            <button id="prevTaskPageBtn" type="button">上一页</button>
            <div class="taskPageMiddle">
              <span id="taskPageInfo">第 1 / 1 页</span>
              <input id="taskPageInput" type="number" min="1" value="1" aria-label="任务页码">
              <span class="taskPageSize">每页 200 条</span>
            </div>
            <button id="nextTaskPageBtn" type="button">下一页</button>
          </div>
        </div>
        <div class="taskList" id="taskList"></div>
      </section>

      <section class="detailPanel">
        <div class="detailHeader" id="detailHeader"></div>
        <div class="detailBody" id="detailBody"></div>
      </section>
    </main>
  </div>

  <div class="modalBackdrop" id="realtimeModal" hidden>
    <section class="realtimeDialog" role="dialog" aria-modal="true" aria-labelledby="realtimeDialogTitle">
      <div class="modalHeader">
        <h2 id="realtimeDialogTitle">实时同步</h2>
        <div class="scrapeActions">
          <button class="primary" id="syncToggleBtn" type="button">开启实时同步</button>
          <button id="closeRealtimeBtn" type="button">关闭</button>
        </div>
      </div>
      <div class="realtimeBody">
        <div class="syncOverview">
          <div class="syncMetric"><span>同步状态</span><b id="syncStatusPill">读取中</b></div>
          <div class="syncMetric"><span>上次同步</span><b id="syncLastAt">-</b></div>
          <div class="syncMetric"><span>本轮变化</span><b id="syncRound">新增 0 / 修改 0 / 删除 0</b></div>
          <div class="syncMetric"><span>当前平台</span><b id="syncPlatforms">-</b></div>
        </div>
        <div class="syncDeleteProgress" id="syncDeleteProgress">删除同步：全部平台最新页实时快检；旧卡片删除由后台低频对账兜底，也可以手动触发一次。</div>
        <section class="scrapeSection wide">
          <div class="scrapeSectionHeader">
            <h3>同步日志</h3>
            <p>检测到新增、修改或删除时，会记录时间、数量和知识卡片内容；主界面仍会短暂提示。</p>
          </div>
          <div class="logFilterGrid syncLogControls">
            <div class="field">
              <span>动作分类</span>
              <div class="logActionTabs" id="syncLogActionTabs">
                <button class="logActionTab active" type="button" data-action="">全部</button>
                <button class="logActionTab" type="button" data-action="added">新增</button>
                <button class="logActionTab" type="button" data-action="updated">修改</button>
                <button class="logActionTab" type="button" data-action="deleted">删除</button>
              </div>
            </div>
            <label class="field">
              <span>平台</span>
              <select id="syncLogPlatformFilter">
                <option value="">全部平台</option>
              </select>
            </label>
            <button id="exportSyncLogsBtn" type="button">导出日志</button>
          </div>
          <div class="pager">
            <button id="syncLogsPrevBtn" type="button">上一页</button>
            <span class="pagerInfo" id="syncLogsPagerInfo">第 1 / 1 页</span>
            <button id="syncLogsNextBtn" type="button">下一页</button>
          </div>
          <div class="adminStatus" id="syncLogsStatus">仅保留近 3 天日志，每页显示 20 条记录。</div>
          <div class="syncLogList" id="syncLogList">
            <div class="adminStatus">暂无同步日志。</div>
          </div>
          <div class="operationSummary" id="syncLogSummary">
            <span>今日新增<b>0</b></span>
            <span>今日修改<b>0</b></span>
            <span>今日删除<b>0</b></span>
          </div>
        </section>
      </div>
    </section>
  </div>

  <div class="modalBackdrop" id="manualReconcileModal" hidden>
    <section class="realtimeDialog manualDialog" role="dialog" aria-modal="true" aria-labelledby="manualReconcileDialogTitle">
      <div class="modalHeader">
        <h2 id="manualReconcileDialogTitle">手工实时对账</h2>
        <div class="scrapeActions">
          <button class="primary" id="manualReconcileToggleBtn" type="button">开启手工实时对账</button>
          <button id="closeManualReconcileBtn" type="button">关闭</button>
        </div>
      </div>
      <div class="realtimeBody">
        <div class="syncOverview">
          <div class="syncMetric"><span>对账状态</span><b id="manualStatusPill">读取中</b></div>
          <div class="syncMetric"><span>上次对账</span><b id="manualLastAt">-</b></div>
          <div class="syncMetric"><span>本轮变化</span><b id="manualRound">新增 0 / 修改 0 / 删除 0</b></div>
          <div class="syncMetric"><span>下次对账</span><b id="manualNextAt">-</b></div>
        </div>
        <div class="manualToolbar">
          <div class="manualHint" id="manualReconcileHint">开启后会在后台持续抓取新增、修改、删除变化，并静默同步到知识卡片列表；不会自动跳转当前正在查看的卡片。</div>
          <div class="manualTabs" id="manualReconcileTabs" role="tablist" aria-label="手工对账日志筛选">
            <button class="manualTab logActionTab active" type="button" data-action="">全部</button>
            <button class="manualTab logActionTab" type="button" data-action="added">新增</button>
            <button class="manualTab logActionTab" type="button" data-action="updated">修改</button>
            <button class="manualTab logActionTab" type="button" data-action="deleted">删除</button>
          </div>
        </div>
        <section class="scrapeSection wide">
          <div class="scrapeSectionHeader">
            <h3>对账日志</h3>
            <p>按时间记录本地同步到的知识卡片变化；点击新增或修改记录可定位到对应知识卡片。</p>
          </div>
          <div class="logFilterGrid syncLogControls">
            <label class="field">
              <span>平台</span>
              <select id="manualLogPlatformFilter">
                <option value="">全部平台</option>
              </select>
            </label>
            <button id="exportManualLogsBtn" type="button">导出日志</button>
          </div>
          <div class="pager">
            <button id="manualLogsPrevBtn" type="button">上一页</button>
            <span class="pagerInfo" id="manualLogsPagerInfo">第 1 / 1 页</span>
            <button id="manualLogsNextBtn" type="button">下一页</button>
          </div>
          <div class="adminStatus" id="manualLogsStatus">仅保留近 3 天日志，每页显示 20 条记录。</div>
          <div class="syncLogList" id="manualReconcileLogList">
            <div class="adminStatus">暂无手工对账日志。</div>
          </div>
          <div class="operationSummary" id="manualLogSummary">
            <span>今日新增<b>0</b></span>
            <span>今日修改<b>0</b></span>
            <span>今日删除<b>0</b></span>
          </div>
        </section>
      </div>
    </section>
  </div>

  <div class="modalBackdrop" id="scrapeModal" hidden>
    <section class="scrapeDialog" role="dialog" aria-modal="true" aria-labelledby="scrapeDialogTitle">
      <div class="modalHeader">
        <h2 id="scrapeDialogTitle">抓取控制台</h2>
        <button id="closeScrapeBtn" type="button">关闭</button>
      </div>
      <div class="scrapeBody">
        <div class="scrapeForm">
          <section class="scrapeSection wide">
            <div class="scrapeSectionHeader">
              <h3>多平台手动抓取</h3>
              <p>打开这个面板不会自动抓取；只有点击按钮并确认后，才会使用已保存的 Cookie 依次抓取全部平台。</p>
            </div>
            <div class="multiPlatformList" id="multiScrapePlatformList">
              <span class="multiPlatformItem">正在读取平台...</span>
            </div>
            <div class="scheduleSummary" id="multiScrapeSummary">请选择操作；打开本面板不会自动抓取。</div>
            <div class="scrapeActions">
              <button class="primary" id="scrapeMultiStartBtn" type="button">确认后抓取全部平台一次</button>
              <button id="scrapeMultiScheduleStartBtn" type="button">确认后开启多平台每10分钟定时</button>
              <button class="danger" id="scrapeMultiCancelBtn" type="button" disabled>取消全部抓取</button>
            </div>
          </section>

          <section class="scrapeSection">
            <div class="scrapeSectionHeader">
              <h3>单平台手动抓取 / 定时</h3>
              <p>选择平台后，可手动抓取一次，也可以在确认后开启每 10 分钟定时抓取；不会调用润色模型。</p>
            </div>
            <div class="presetRow">
              <label class="field">
                <span>选择平台</span>
                <select id="scrapePresetSelect">
                  <option value="">正在读取平台预设...</option>
                </select>
              </label>
              <button class="primary" id="scrapePresetStartBtn" type="button">确认后抓取所选平台一次</button>
            </div>
            <div class="scheduleSummary" id="scrapeScheduleSummary">定时抓取未开启。</div>
            <div class="scrapeActions">
              <button id="scrapeScheduleStartBtn" type="button">确认后开启所选平台每10分钟定时</button>
              <button id="scrapeScheduleStopBtn" type="button">停止定时</button>
            </div>
          </section>

          <section class="scrapeSection">
            <div class="scrapeSectionHeader">
              <h3>手动抓取</h3>
              <p>粘贴新的 Cookie 后抓取；也可以直接把 Cookie 发给我，我会用同一套后台接口代抓。</p>
            </div>
            <label class="field">
              <span>平台名称</span>
              <input id="scrapePlatformLabel" type="text" placeholder="可留空，已知平台会自动命名">
            </label>
            <label class="field">
              <span>平台 ID</span>
              <input id="scrapePlatformId" type="text" placeholder="可留空，从 Cookie 的 tanyu-group-id 识别">
            </label>
            <label class="field">
              <span>Cookie</span>
              <textarea id="scrapeCookieInput" placeholder="粘贴浏览器 Cookie 表格或 name=value; 格式"></textarea>
            </label>
            <div class="scrapeActions">
              <button id="scrapeStartBtn" type="button">手动抓取</button>
              <button id="scrapeCancelBtn" type="button">取消当前抓取</button>
            </div>
          </section>
        </div>
        <div class="scrapeRuntime">
            <div class="scrapeStatus" id="scrapeStatus">请选择操作；打开抓取控制台不会自动执行抓取。</div>
            <pre class="scrapeLogs" id="scrapeLogs"></pre>
        </div>
      </div>
    </section>
  </div>

  <div class="modalBackdrop" id="adminModal" hidden>
    <section class="adminDialog" role="dialog" aria-modal="true" aria-labelledby="adminDialogTitle">
      <div class="modalHeader">
        <h2 id="adminDialogTitle">管理员中心</h2>
        <button id="closeAdminBtn" type="button">关闭</button>
      </div>
      <div class="adminBody">
        <div class="adminHome">
          <section class="adminHero">
            <div>
              <h3>账号、注册、操作记录分开管理</h3>
              <p>密码留档仅本地管理员可见；操作记录仅保留近 3 天，支持新增/修改/删除、平台筛选和导出。</p>
            </div>
            <div class="adminMetricGrid">
              <div class="adminMetric"><b id="adminUserCount">0</b><span>已注册账号</span></div>
              <div class="adminMetric"><b id="adminAdminCount">0</b><span>管理员账号</span></div>
              <div class="adminMetric"><b id="adminLogCount">0</b><span>操作记录</span></div>
            </div>
          </section>
          <div class="adminCards">
            <button class="adminActionCard" id="openAdminUsersWindowBtn" type="button">
              <span><strong>已注册账号</strong>查看所有账户、账号类型、密码留档、创建时间，并可重置密码。</span>
              <b>打开账号列表</b>
            </button>
            <button class="adminActionCard" id="openRegisterWindowBtn" type="button">
              <span><strong>注册账号</strong>由管理员创建实名 ID，选择平台账号或管理员账号，密码格式不限。</span>
              <b>打开注册窗口</b>
            </button>
            <button class="adminActionCard" id="openLogsWindowBtn" type="button">
              <span><strong>操作记录</strong>按新增、修改、删除和平台追踪知识卡片变化，支持分页和导出。</span>
              <b>打开操作记录</b>
            </button>
          </div>
          <div class="adminStatus" id="adminHomeStatus">正在读取管理员数据...</div>
        </div>
      </div>
    </section>
  </div>

  <div class="modalBackdrop" id="adminUsersModal" hidden>
    <section class="adminSubDialog" role="dialog" aria-modal="true" aria-labelledby="adminUsersTitle">
      <div class="modalHeader">
        <h2 id="adminUsersTitle">已注册账号</h2>
        <div class="scrapeActions">
          <button id="refreshUsersBtn" type="button">刷新账号</button>
          <button id="closeAdminUsersBtn" type="button">关闭</button>
        </div>
      </div>
      <div class="adminSubBody">
        <div class="adminToolbar">
          <label class="field">
            <span>搜索账号</span>
            <input id="adminUserSearchInput" type="search" placeholder="实名 ID、角色、创建人、密码">
          </label>
          <div class="adminStatus" id="adminUsersStatus"></div>
        </div>
        <div class="adminTableWrap">
          <table class="adminTable">
            <thead>
              <tr>
                <th>实名 ID / 名称</th>
                <th>账号类型</th>
                <th>密码</th>
                <th>注册时间</th>
                <th>创建人</th>
                <th>平台权限</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody id="adminUsersTableBody"></tbody>
          </table>
        </div>
      </div>
    </section>
  </div>

  <div class="modalBackdrop" id="adminRegisterModal" hidden>
    <section class="adminSubDialog" role="dialog" aria-modal="true" aria-labelledby="adminRegisterTitle">
      <div class="modalHeader">
        <h2 id="adminRegisterTitle">注册账号</h2>
        <button id="closeRegisterBtn" type="button">关闭</button>
      </div>
      <div class="adminSubBody">
        <section class="adminSection">
          <h3>创建新账号</h3>
          <label class="field">
            <span>实名 ID</span>
            <input id="registerUserId" type="text" autocomplete="off" placeholder="例如：张三">
          </label>
          <label class="field">
            <span>密码</span>
            <input id="registerPassword" type="text" autocomplete="new-password" placeholder="密码格式不限">
          </label>
          <label class="field">
            <span>账号类型</span>
            <select id="registerRole">
              <option value="platform">平台账号</option>
              <option value="admin">管理员账号</option>
            </select>
          </label>
          <div class="field" id="registerPermsField">
            <span>平台权限</span>
            <div class="permCheckGroup" id="registerPermsGroup">
              <label class="permCheck"><input type="checkbox" value="2605315603630915736" checked><span>天猫1</span></label>
              <label class="permCheck"><input type="checkbox" value="2605315603630915743" checked><span>天猫2</span></label>
              <label class="permCheck"><input type="checkbox" value="2605315603630915722" checked><span>抖音</span></label>
              <label class="permCheck"><input type="checkbox" value="2605315603630915729" checked><span>京东</span></label>
              <label class="permCheck"><input type="checkbox" value="1901419852011174006" checked><span>拼多多</span></label>
            </div>
            <span class="permActionLink" id="registerSelectAllPerms" style="cursor:pointer;color:#2563eb;font-size:12px;">全选</span>
            <span class="permActionLink" id="registerClearPerms" style="cursor:pointer;color:#6b7280;font-size:12px;margin-left:8px;">取消全选</span>
          </div>
          <div class="scrapeActions">
            <button class="primary" id="registerUserBtn" type="button">注册账号</button>
            <button id="clearRegisterBtn" type="button">清空</button>
          </div>
          <div class="adminStatus" id="registerStatus"></div>
        </section>
      </div>
    </section>
  </div>

  <div class="modalBackdrop" id="adminLogsModal" hidden>
    <section class="adminSubDialog" role="dialog" aria-modal="true" aria-labelledby="adminLogsTitle">
      <div class="modalHeader">
        <h2 id="adminLogsTitle">操作记录</h2>
        <div class="scrapeActions">
          <button id="refreshLogsBtn" type="button">刷新记录</button>
          <button id="closeLogsBtn" type="button">关闭</button>
        </div>
      </div>
      <div class="adminSubBody">
        <div class="adminToolbar">
          <div class="logFilterGrid">
            <div class="field">
              <span>动作分类</span>
              <div class="logActionTabs" id="operationLogActionTabs">
                <button class="logActionTab active" type="button" data-action="">全部</button>
                <button class="logActionTab" type="button" data-action="added">新增</button>
                <button class="logActionTab" type="button" data-action="updated">修改</button>
                <button class="logActionTab" type="button" data-action="deleted">删除</button>
              </div>
            </div>
            <label class="field">
              <span>平台</span>
              <select id="operationLogPlatformFilter">
                <option value="">全部平台</option>
              </select>
            </label>
            <label class="field">
              <span>实名 ID</span>
              <select id="operationLogUserFilter">
                <option value="">全部账号</option>
              </select>
            </label>
            <button id="exportLogsBtn" type="button">导出日志</button>
          </div>
          <div class="pager">
            <button id="logsPrevBtn" type="button">上一页</button>
            <span class="pagerInfo" id="logsPagerInfo">第 1 / 1 页</span>
            <button id="logsNextBtn" type="button">下一页</button>
          </div>
        </div>
        <div class="adminStatus" id="operationLogsStatus">仅保留近 3 天日志，每页显示 20 条记录。</div>
        <div class="logList" id="operationLogsList"></div>
        <div class="operationSummary" id="operationLogSummary">
          <span>今日新增<b>0</b></span>
          <span>今日修改<b>0</b></span>
          <span>今日删除<b>0</b></span>
        </div>
      </div>
    </section>
  </div>

  <div class="modalBackdrop" id="conditionModal" hidden>
    <section class="conditionDialog" role="dialog" aria-modal="true" aria-labelledby="conditionModalTitle">
      <div class="modalHeader">
        <h2 id="conditionModalTitle">条件详情</h2>
        <button id="closeConditionBtn" type="button">关闭</button>
      </div>
      <div class="conditionModalBody">
        <div class="conditionModalMeta" id="conditionModalMeta"></div>
        <pre class="conditionFullText" id="conditionModalText"></pre>
      </div>
    </section>
  </div>

  <div class="toast" id="toast"></div>
  <script id="qa-data" type="application/json">${dataJson}</script>
  <script>
    window.__tanyuInitState = { phase: "parsing-data", at: new Date().toISOString() };
    const dataset = JSON.parse(document.getElementById("qa-data").textContent);
    const platforms = dataset.platforms;
    const rawRows = dataset.items || [];

    function splitLabels(raw) {
      return raw ? String(raw).split("\\u001f").filter(Boolean) : [];
    }

    function rowToListItem(row, index) {
      const platform = platforms[row[1]] || {};
      const hasQa = Boolean(row[9]);
      const inferredIntent = row[13] || "";
      const q = row[14] || inferredIntent;
      const a = row[15] || "";
      return {
        row,
        index,
        platformNo: row[0],
        platformId: platform.platformId || "",
        platformLabel: platform.platformLabel || "",
        cardId: row[2] || "",
        cardTitle: row[3] || "",
        cardType: row[4] || "",
        ifOpen: Boolean(row[5]),
        ifBelievable: Boolean(row[6]),
        labels: null,
        labelsRaw: row[7] || "",
        lastUpdatedAt: row[8] || "",
        hasQa,
        qaCount: row[10] || 0,
        nonQaCount: row[11] || 0,
        chunkCount: row[12] || 0,
        inferredIntent,
        q,
        a,
        preview: row[16] || "",
        globalNo: row[17],
        qaPairs: null,
        nonQaChunks: null,
        conditionRows: null,
        liveChangeType: "",
        liveChangedAt: "",
        key: String(index),
      };
    }

    window.__tanyuInitState = { phase: "building-list-index", at: new Date().toISOString(), rows: rawRows.length };
    let items = rawRows.map(rowToListItem);
    let itemsByPlatform = new Map();
    const itemMapByKey = new Map();
    const itemMapByIdentity = new Map();

    function rebuildItemIndexes() {
      itemsByPlatform = new Map();
      itemMapByKey.clear();
      itemMapByIdentity.clear();
      const platformCounters = new Map();
      items.forEach((item, index) => {
        const platformId = String(item.platformId || "");
        const platformNo = (platformCounters.get(platformId) || 0) + 1;
        platformCounters.set(platformId, platformNo);
        item.index = index;
        if (!item.key) item.key = "rt:" + platformId + ":" + (item.cardId || index);
        item.platformNo = platformNo;
        item.globalNo = index + 1;
        if (Array.isArray(item.row)) {
          item.row[0] = platformNo;
          item.row[17] = item.globalNo;
        }
        if (!itemsByPlatform.has(platformId)) itemsByPlatform.set(platformId, []);
        itemsByPlatform.get(platformId).push(item);
        itemMapByKey.set(String(item.key), item);
        if (item.cardId) itemMapByIdentity.set(realtimeIdentity(platformId, item.cardId), item);
      });
    }

    rebuildItemIndexes();

    let activePlatform = "all";
    let filtered = items;
    let currentPage = 1;
    let selectedKey = items[0]?.key || null;
    let selectedPolishStyle = localStorage.getItem("tanyuPolishStyle") || "natural";
    let lastPolishTriggerAt = 0;
    let polishBusy = false;
    const polishResultCacheByKey = new Map();
    const selectedQaIndexByKey = new Map();
    const rowHeight = 148;
    const overscan = 8;
    const taskPageSize = 200;
    const maxVirtualListHeight = 16000000;
    let listRenderFrame = 0;
    let suppressTaskListScroll = false;
    let taskSpacer = null;
    let taskRowsLayer = null;
    let scrapePollTimer = 0;
    let scrapePresets = [];
    let scrapeScheduleState = null;
    let currentScrapeJob = null;
    let realtimeSyncState = null;
    let manualReconcileState = null;
    let realtimeEventSource = null;
    let realtimeClockTimer = 0;
    let realtimeLogSignature = "";
    let manualReconcileLogSignature = "";
    let manualReconcileFilter = "all";
    let manualReconcileClockTimer = 0;
    let syncLogPage = 1;
    let syncLogTotalPages = 1;
    let syncLogTotal = 0;
    let syncLogAction = "";
    let syncLogPlatformId = "";
    let syncLogTodaySummary = { added: 0, updated: 0, deleted: 0 };
    let manualLogPage = 1;
    let manualLogTotalPages = 1;
    let manualLogTotal = 0;
    let manualLogAction = "";
    let manualLogPlatformId = "";
    let manualLogTodaySummary = { added: 0, updated: 0, deleted: 0 };
    let observedRunningScrapeJobId = sessionStorage.getItem("observedRunningScrapeJobId") || "";
    let autoReloadingAfterScrape = false;
    let filterTimer = 0;
    let currentUser = null;
    let searchTouched = false;
    let searchFocused = false;
    let lastSearchValue = "";
    let searchLastUserInputAt = 0;
    let searchAutofillTimer = 0;
    let searchAutofillStopTimer = 0;
    let adminUsers = [];
    let operationLogPage = 1;
    let operationLogTotalPages = 1;
    let operationLogTotal = 0;
    let operationLogAction = "";
    let operationLogPlatformId = "";
    let operationLogTodaySummary = { added: 0, updated: 0, deleted: 0 };
    const operationLogPageSize = 20;
    const itemByKey = {
      get(key) {
        return hydrateItem(itemMapByKey.get(String(key)) || null);
      },
    };

    const typeLabels = {
      SHOP: "全店知识",
      PRODUCT: "商品知识",
      CHAT: "聊天知识",
    };

    const el = {
      generatedAt: document.getElementById("generatedAt"),
      statQa: document.getElementById("statQa"),
      statCards: document.getElementById("statCards"),
      statPlatforms: document.getElementById("statPlatforms"),
      statNonQa: document.getElementById("statNonQa"),
      openRealtimeBtn: document.getElementById("openRealtimeBtn"),
      openManualReconcileBtn: document.getElementById("openManualReconcileBtn"),
      realtimeModal: document.getElementById("realtimeModal"),
      closeRealtimeBtn: document.getElementById("closeRealtimeBtn"),
      syncStatusPill: document.getElementById("syncStatusPill"),
      syncLastAt: document.getElementById("syncLastAt"),
      syncRound: document.getElementById("syncRound"),
      syncPlatforms: document.getElementById("syncPlatforms"),
      syncToggleBtn: document.getElementById("syncToggleBtn"),
      syncReconcileBtn: document.getElementById("syncReconcileBtn"),
      syncDeleteProgress: document.getElementById("syncDeleteProgress"),
      syncLogList: document.getElementById("syncLogList"),
      syncLogActionTabs: document.getElementById("syncLogActionTabs"),
      syncLogPlatformFilter: document.getElementById("syncLogPlatformFilter"),
      syncLogsStatus: document.getElementById("syncLogsStatus"),
      syncLogsPrevBtn: document.getElementById("syncLogsPrevBtn"),
      syncLogsNextBtn: document.getElementById("syncLogsNextBtn"),
      syncLogsPagerInfo: document.getElementById("syncLogsPagerInfo"),
      syncLogSummary: document.getElementById("syncLogSummary"),
      exportSyncLogsBtn: document.getElementById("exportSyncLogsBtn"),
      manualReconcileModal: document.getElementById("manualReconcileModal"),
      closeManualReconcileBtn: document.getElementById("closeManualReconcileBtn"),
      manualReconcileToggleBtn: document.getElementById("manualReconcileToggleBtn"),
      manualStatusPill: document.getElementById("manualStatusPill"),
      manualLastAt: document.getElementById("manualLastAt"),
      manualRound: document.getElementById("manualRound"),
      manualNextAt: document.getElementById("manualNextAt"),
      manualReconcileHint: document.getElementById("manualReconcileHint"),
      manualReconcileTabs: document.getElementById("manualReconcileTabs"),
      manualReconcileLogList: document.getElementById("manualReconcileLogList"),
      manualLogPlatformFilter: document.getElementById("manualLogPlatformFilter"),
      manualLogsStatus: document.getElementById("manualLogsStatus"),
      manualLogsPrevBtn: document.getElementById("manualLogsPrevBtn"),
      manualLogsNextBtn: document.getElementById("manualLogsNextBtn"),
      manualLogsPagerInfo: document.getElementById("manualLogsPagerInfo"),
      manualLogSummary: document.getElementById("manualLogSummary"),
      exportManualLogsBtn: document.getElementById("exportManualLogsBtn"),
      platforms: document.getElementById("platforms"),
      searchInput: document.getElementById("searchInput"),
      clearSearchBtn: document.getElementById("clearSearchBtn"),
      typeFilter: document.getElementById("typeFilter"),
      qaFilter: document.getElementById("qaFilter"),
      openFilter: document.getElementById("openFilter"),
      trustFilter: document.getElementById("trustFilter"),
      resetBtn: document.getElementById("resetBtn"),
      resultCount: document.getElementById("resultCount"),
      jumpSelect: document.getElementById("jumpSelect"),
      taskPageInfo: document.getElementById("taskPageInfo"),
      taskPageInput: document.getElementById("taskPageInput"),
      prevTaskPageBtn: document.getElementById("prevTaskPageBtn"),
      nextTaskPageBtn: document.getElementById("nextTaskPageBtn"),
      taskList: document.getElementById("taskList"),
      detailHeader: document.getElementById("detailHeader"),
      detailBody: document.getElementById("detailBody"),
      conditionModal: document.getElementById("conditionModal"),
      conditionModalTitle: document.getElementById("conditionModalTitle"),
      conditionModalMeta: document.getElementById("conditionModalMeta"),
      conditionModalText: document.getElementById("conditionModalText"),
      toast: document.getElementById("toast"),
    };

    function number(value) {
      return Number(value || 0).toLocaleString("zh-CN");
    }

    function escapeHtml(value) {
      return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function short(value, length = 92) {
      const text = String(value || "").replace(/\\s+/g, " ").trim();
      return text.length > length ? text.slice(0, length) + "..." : text;
    }

    function formatDateTime(value) {
      if (!value) return "-";
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return "-";
      return date.toLocaleString("zh-CN", { hour12: false });
    }

    function relativeTime(value) {
      if (!value) return "-";
      const time = new Date(value).getTime();
      if (Number.isNaN(time)) return "-";
      const diff = Math.max(0, Date.now() - time);
      const seconds = Math.floor(diff / 1000);
      if (seconds < 60) return seconds + " 秒前";
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return minutes + " 分钟前";
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return hours + " 小时前";
      return Math.floor(hours / 24) + " 天前";
    }

    function ensureLabels(item) {
      if (!item) return [];
      if (!item.labels) item.labels = splitLabels(item.labelsRaw);
      return item.labels;
    }

    function hydrateItem(item) {
      if (!item || item.hydrated) return item;
      const row = item.row || [];
      item.labels = ensureLabels(item);
      item.qaPairs = Array.isArray(row[18]) ? row[18].map((pair, index) => ({
        pairNo: index + 1,
        chunkId: pair[0] || "",
        chunkIndex: pair[1] || "",
        q: pair[2] || "",
        a: pair[3] || "",
      })) : [];
      item.nonQaChunks = Array.isArray(row[19]) ? row[19].map((chunk, index) => ({
        chunkNo: index + 1,
        chunkId: chunk[0] || "",
        chunkIndex: chunk[1] || "",
        rawContent: chunk[2] || "",
      })) : [];
      item.conditionRows = Array.isArray(row[20]) ? row[20].map((condition) => ({
        scope: condition[0] || "",
        type: condition[1] || "",
        count: condition[2] || 0,
        text: condition[3] || "",
        fullText: condition[4] || condition[3] || "",
      })) : [];
      item.hydrated = true;
      return item;
    }

    function itemSearchText(item) {
      if (item.searchText) return item.searchText;
      const row = item.row || [];
      const qaPairs = Array.isArray(row[18])
        ? row[18].map((pair) => ({ q: pair[2], a: pair[3] }))
        : (Array.isArray(item.qaPairs) ? item.qaPairs : []);
      const nonQaChunks = Array.isArray(row[19])
        ? row[19].map((chunk) => ({ rawContent: chunk[2] }))
        : (Array.isArray(item.nonQaChunks) ? item.nonQaChunks : []);
      const conditionRows = Array.isArray(row[20])
        ? row[20].map((condition) => ({ text: condition[3] }))
        : (Array.isArray(item.conditionRows) ? item.conditionRows : []);
      item.searchText = [
        item.globalNo,
        item.platformNo,
        "P" + item.platformNo,
        item.platformLabel,
        item.platformId,
        item.cardTitle,
        item.cardId,
        item.cardType,
        item.inferredIntent,
        item.preview,
        ...ensureLabels(item),
        item.q,
        item.a,
        ...qaPairs.flatMap((pair) => [pair.q, pair.a]),
        ...nonQaChunks.map((chunk) => chunk.rawContent),
        ...conditionRows.map((condition) => condition.text),
      ].join("\\n").toLowerCase();
      return item.searchText;
    }

    function normalizeSearchValue(value) {
      return String(value ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    }

    function compactSearchValue(value) {
      return normalizeSearchValue(value).replace(/\s+/g, "");
    }

    function isSearchBoundaryChar(char) {
      return !char || /[\s,.;:，。；：、/\\|()[\]{}<>《》"'“”‘’!?！？+=*_#-]/.test(char);
    }

    function boundaryScore(text, index, length) {
      const before = text[index - 1] || "";
      const after = text[index + length] || "";
      const startsAtBoundary = index === 0 || isSearchBoundaryChar(before);
      const endsAtBoundary = !after || isSearchBoundaryChar(after);
      if (startsAtBoundary && endsAtBoundary) return 9000;
      if (startsAtBoundary) return 6000;
      return 0;
    }

    function candidateSearchScore(value, query, queryCompact, weight) {
      const text = normalizeSearchValue(value);
      if (!text) return -1;
      const compactText = text.replace(/\s+/g, "");
      if (text === query) return 3000000 + weight * 1000 - Math.min(text.length, 500);
      if (compactText === queryCompact) return 2900000 + weight * 1000 - Math.min(compactText.length, 500);

      const index = text.indexOf(query);
      if (index >= 0) {
        const tier = index === 0 ? 2000000 : 1000000;
        return tier + boundaryScore(text, index, query.length) + weight * 1000 - index * 20 - Math.min(text.length, 500);
      }

      if (queryCompact !== query) {
        const compactIndex = compactText.indexOf(queryCompact);
        if (compactIndex >= 0) {
          const tier = compactIndex === 0 ? 1800000 : 900000;
          return tier + weight * 1000 - compactIndex * 20 - Math.min(compactText.length, 500);
        }
      }

      return -1;
    }

    function itemSearchRank(item, rawQuery) {
      const query = normalizeSearchValue(rawQuery);
      const queryCompact = compactSearchValue(rawQuery);
      if (!query) return 0;
      const row = item.row || [];
      const qaPairs = Array.isArray(row[18])
        ? row[18].map((pair) => ({ q: pair[2], a: pair[3] }))
        : (Array.isArray(item.qaPairs) ? item.qaPairs : []);
      const nonQaChunks = Array.isArray(row[19])
        ? row[19].map((chunk) => ({ rawContent: chunk[2] }))
        : (Array.isArray(item.nonQaChunks) ? item.nonQaChunks : []);
      const conditionRows = Array.isArray(row[20])
        ? row[20].map((condition) => ({ text: condition[3] }))
        : (Array.isArray(item.conditionRows) ? item.conditionRows : []);
      let best = -1;
      const add = (value, weight) => {
        const score = candidateSearchScore(value, query, queryCompact, weight);
        if (score > best) best = score;
      };

      add("P" + item.platformNo, 120);
      add(item.platformNo, 118);
      add(item.cardTitle, 110);
      add(item.cardId, 106);
      ensureLabels(item).forEach((label) => add(label, 100));
      add(item.inferredIntent, 92);
      add(item.q, 88);
      add(item.a, 84);
      add(item.preview, 72);
      add(item.platformLabel, 60);
      add(item.cardType, 50);
      add(item.globalNo, 44);
      qaPairs.forEach((pair) => {
        add(pair.q, 82);
        add(pair.a, 78);
      });
      nonQaChunks.forEach((chunk) => add(chunk.rawContent, 70));
      conditionRows.forEach((condition) => add(condition.text, 66));

      if (best >= 0) return best;
      const fallbackIndex = itemSearchText(item).indexOf(query);
      return fallbackIndex >= 0 ? 100000 - fallbackIndex : 0;
    }

    function sortSearchResults(results, query) {
      if (!query || results.length <= 1) return results;
      return results
        .map((item) => ({ item, score: itemSearchRank(item, query) }))
        .sort((left, right) => {
          if (right.score !== left.score) return right.score - left.score;
          return left.item.index - right.item.index;
        })
        .map((entry) => entry.item);
    }

    function scheduleFilters() {
      clearTimeout(filterTimer);
      filterTimer = setTimeout(applyFilters, 140);
    }

    function searchAutofillNames() {
      return [
        currentUser?.id,
        currentUser?.name,
        "吕青山",
      ].filter(Boolean).map((item) => String(item).trim().toLowerCase());
    }

    function isLoginAutofillSearchValue(value = el.searchInput?.value || "") {
      const normalized = String(value || "").trim().toLowerCase();
      return Boolean(normalized) && searchAutofillNames().includes(normalized);
    }

    function syncSearchClearButton() {
      if (el.clearSearchBtn) el.clearSearchBtn.hidden = !Boolean(el.searchInput?.value);
    }

    function clearSearchInput({ schedule = true } = {}) {
      if (!el.searchInput) return;
      el.searchInput.value = "";
      lastSearchValue = "";
      searchTouched = true;
      searchLastUserInputAt = Date.now();
      syncSearchClearButton();
      if (schedule) scheduleFilters();
    }

    function clearBrowserAutofillSearch({ force = false, allowFocused = false } = {}) {
      if (!el.searchInput) return false;
      const value = el.searchInput.value.trim();
      if (!value) {
        syncSearchClearButton();
        return false;
      }
      const looksLikeLoginAutofill = isLoginAutofillSearchValue(value);
      if (!force && !looksLikeLoginAutofill) return false;
      if (!force && !allowFocused && document.activeElement === el.searchInput) return false;
      el.searchInput.value = "";
      lastSearchValue = "";
      searchTouched = false;
      syncSearchClearButton();
      clearTimeout(filterTimer);
      return true;
    }

    function clearUnexpectedSearchAutofill({ allowFocused = false } = {}) {
      if (!el.searchInput) return false;
      const value = el.searchInput.value;
      if (!value || lastSearchValue) {
        syncSearchClearButton();
        return false;
      }
      const focused = document.activeElement === el.searchInput;
      if (focused && !allowFocused) return false;
      if (focused && Date.now() - searchLastUserInputAt < 320) return false;
      el.searchInput.value = "";
      lastSearchValue = "";
      searchTouched = false;
      syncSearchClearButton();
      clearTimeout(filterTimer);
      return true;
    }

    function startSearchAutofillGuard(duration = 2600) {
      clearInterval(searchAutofillTimer);
      clearTimeout(searchAutofillStopTimer);
      const startedAt = Date.now();
      searchAutofillTimer = setInterval(() => {
        if (!el.searchInput || Date.now() - startedAt > duration) {
          clearInterval(searchAutofillTimer);
          return;
        }
        if (clearUnexpectedSearchAutofill({ allowFocused: true })) scheduleFilters();
      }, 160);
      searchAutofillStopTimer = setTimeout(() => clearInterval(searchAutofillTimer), duration + 80);
    }

    function toast(message) {
      el.toast.textContent = message;
      el.toast.classList.add("show");
      clearTimeout(toast.timer);
      toast.timer = setTimeout(() => el.toast.classList.remove("show"), 1400);
    }

    async function copy(text, message) {
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const area = document.createElement("textarea");
        area.value = text;
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        area.remove();
      }
      toast(message);
    }

    function handleUnauthorized(response) {
      if (response.status !== 401) return false;
      toast("登录已失效，请重新登录");
      setTimeout(() => location.replace("/"), 500);
      return true;
    }

    async function readApiJson(response, fallbackMessage) {
      const text = await response.text();
      let data = {};
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(text.slice(0, 300) || fallbackMessage);
      }
      if (!response.ok || !data.ok) throw new Error(data.error || fallbackMessage);
      return data;
    }

    function roleLabel(role) {
      if (role === "system") return "系统同步";
      return role === "admin" ? "管理员账号" : "平台账号";
    }

    function isAdminUser() {
      return currentUser?.role === "admin";
    }

    function ensureRealtimeAdmin() {
      if (isAdminUser()) return true;
      toast("仅管理员可使用实时同步和深度对账");
      return false;
    }

    function adminNodes() {
      return {
        modal: document.getElementById("adminModal"),
        usersModal: document.getElementById("adminUsersModal"),
        registerModal: document.getElementById("adminRegisterModal"),
        logsModal: document.getElementById("adminLogsModal"),
        open: document.getElementById("adminPanelBtn"),
        close: document.getElementById("closeAdminBtn"),
        userBar: document.getElementById("userBar"),
        currentUserLabel: document.getElementById("currentUserLabel"),
        logout: document.getElementById("logoutBtn"),
        homeStatus: document.getElementById("adminHomeStatus"),
        userCount: document.getElementById("adminUserCount"),
        adminCount: document.getElementById("adminAdminCount"),
        logCount: document.getElementById("adminLogCount"),
        openUsersWindow: document.getElementById("openAdminUsersWindowBtn"),
        openRegisterWindow: document.getElementById("openRegisterWindowBtn"),
        openLogsWindow: document.getElementById("openLogsWindowBtn"),
        closeUsers: document.getElementById("closeAdminUsersBtn"),
        closeRegister: document.getElementById("closeRegisterBtn"),
        closeLogs: document.getElementById("closeLogsBtn"),
        registerUserId: document.getElementById("registerUserId"),
        registerPassword: document.getElementById("registerPassword"),
        registerRole: document.getElementById("registerRole"),
        registerUserBtn: document.getElementById("registerUserBtn"),
        clearRegisterBtn: document.getElementById("clearRegisterBtn"),
        refreshUsersBtn: document.getElementById("refreshUsersBtn"),
        refreshLogsBtn: document.getElementById("refreshLogsBtn"),
        registerStatus: document.getElementById("registerStatus"),
        userSearch: document.getElementById("adminUserSearchInput"),
        usersStatus: document.getElementById("adminUsersStatus"),
        usersTableBody: document.getElementById("adminUsersTableBody"),
        logActionTabs: document.getElementById("operationLogActionTabs"),
        logPlatformFilter: document.getElementById("operationLogPlatformFilter"),
        logUserFilter: document.getElementById("operationLogUserFilter"),
        logsStatus: document.getElementById("operationLogsStatus"),
        logsList: document.getElementById("operationLogsList"),
        logsSummary: document.getElementById("operationLogSummary"),
        exportLogs: document.getElementById("exportLogsBtn"),
        logsPrev: document.getElementById("logsPrevBtn"),
        logsNext: document.getElementById("logsNextBtn"),
        logsPagerInfo: document.getElementById("logsPagerInfo"),
      };
    }

    function setAdminStatus(node, message, type = "") {
      if (!node) return;
      node.className = "adminStatus" + (type ? " " + type : "");
      node.textContent = message || "";
    }

    function setRegisterStatus(message, type = "") {
      setAdminStatus(adminNodes().registerStatus, message, type);
    }

    function renderCurrentUser() {
      const nodes = adminNodes();
      if (!currentUser) {
        nodes.userBar.hidden = true;
        if (el.openRealtimeBtn) el.openRealtimeBtn.hidden = true;
        if (el.openManualReconcileBtn) el.openManualReconcileBtn.hidden = true;
        return;
      }
      nodes.userBar.hidden = false;
      nodes.currentUserLabel.textContent = currentUser.name + " · " + roleLabel(currentUser.role);
      nodes.open.hidden = currentUser.role !== "admin";
      if (el.openRealtimeBtn) el.openRealtimeBtn.hidden = currentUser.role !== "admin";
      if (el.openManualReconcileBtn) el.openManualReconcileBtn.hidden = currentUser.role !== "admin";
      if (currentUser.role !== "admin") {
        if (el.realtimeModal) el.realtimeModal.hidden = true;
        if (el.manualReconcileModal) el.manualReconcileModal.hidden = true;
      }
    }

    async function loadCurrentUser() {
      try {
        const response = await fetch("/api/auth/me");
        const data = await response.json();
        if (!response.ok || !data.ok || !data.authenticated) {
          location.replace("/");
          return;
        }
        currentUser = data.user;
        renderCurrentUser();
        if (currentUser.role !== "admin") {
          var userPerms = Array.isArray(currentUser.permissions) ? currentUser.permissions.map(String) : [];
          if (userPerms.length) {
            items = items.filter(function(item) { return userPerms.includes(String(item.platformId)); });
          } else {
            items = [];
          }
          rebuildItemIndexes();
          renderTypeFilterOptions();
          updateDashboardStats();
          selectedKey = items[0]?.key || null;
          renderPlatforms();
          applyFilters();
        }
        if (clearBrowserAutofillSearch({ allowFocused: true })) scheduleFilters();
        startSearchAutofillGuard();
        [350, 1000, 2200].forEach((delay) => {
          setTimeout(() => {
            if (clearBrowserAutofillSearch({ allowFocused: true })) scheduleFilters();
          }, delay);
        });
      } catch {
        location.replace("/");
      }
    }

    async function logout() {
      try {
        await fetch("/api/auth/logout", { method: "POST" });
      } finally {
        location.replace("/");
      }
    }

    function renderAdminHome() {
      const nodes = adminNodes();
      const totalUsers = adminUsers.length;
      const adminCount = adminUsers.filter((user) => user.role === "admin").length;
      if (nodes.userCount) nodes.userCount.textContent = number(totalUsers);
      if (nodes.adminCount) nodes.adminCount.textContent = number(adminCount);
      if (nodes.logCount) nodes.logCount.textContent = number(operationLogTotal);
      setAdminStatus(nodes.homeStatus, "管理员数据已同步。账号密码仅在本地留档，只有管理员可见。", "ok");
    }

    async function refreshAdminHome() {
      const nodes = adminNodes();
      setAdminStatus(nodes.homeStatus, "正在读取管理员数据...");
      await loadAdminUsers({ silent: true });
      await loadOperationLogs(1, { silent: true });
      renderAdminHome();
    }

    function openAdminModal() {
      if (!currentUser || currentUser.role !== "admin") {
        toast("需要管理员权限");
        return;
      }
      adminNodes().modal.hidden = false;
      refreshAdminHome();
    }

    function closeAdminModal() {
      adminNodes().modal.hidden = true;
    }

    function openAdminUsersModal() {
      const nodes = adminNodes();
      nodes.usersModal.hidden = false;
      loadAdminUsers();
      setTimeout(() => nodes.userSearch?.focus(), 0);
    }

    function closeAdminUsersModal() {
      adminNodes().usersModal.hidden = true;
    }

    function openRegisterModal() {
      const nodes = adminNodes();
      nodes.registerModal.hidden = false;
      setRegisterStatus("");
      setTimeout(() => nodes.registerUserId?.focus(), 0);
    }

    function closeRegisterModal() {
      adminNodes().registerModal.hidden = true;
    }

    function openLogsModal() {
      const nodes = adminNodes();
      nodes.logsModal.hidden = false;
      if (!adminUsers.length) loadAdminUsers({ silent: true });
      renderLogPlatformFilter();
      renderOperationLogTabs();
      renderOperationLogSummary();
      operationLogPage = 1;
      loadOperationLogs(1);
    }

    function closeLogsModal() {
      adminNodes().logsModal.hidden = true;
    }

    function renderLogUserFilter() {
      const node = adminNodes().logUserFilter;
      if (!node) return;
      const current = node.value;
      node.innerHTML = '<option value="">全部账号</option>' + adminUsers.map((user) =>
        '<option value="' + escapeHtml(user.id) + '">' + escapeHtml(user.name || user.id) + '（' + roleLabel(user.role) + '）</option>'
      ).join("");
      node.value = adminUsers.some((user) => user.id === current) ? current : "";
    }

    function renderLogPlatformFilter() {
      const node = adminNodes().logPlatformFilter;
      if (!node) return;
      const current = node.value;
      node.innerHTML = '<option value="">全部平台</option>' + platforms.map((platform) =>
        '<option value="' + escapeHtml(platform.platformId) + '">' + escapeHtml(platform.platformLabel || platform.platformId) + '</option>'
      ).join("");
      node.value = platforms.some((platform) => platform.platformId === current) ? current : "";
      operationLogPlatformId = node.value;
    }

    function renderOperationLogTabs() {
      const node = adminNodes().logActionTabs;
      if (!node) return;
      node.querySelectorAll(".logActionTab").forEach((button) => {
        button.classList.toggle("active", (button.dataset.action || "") === operationLogAction);
      });
    }

    function renderOperationLogSummary() {
      const node = adminNodes().logsSummary;
      if (!node) return;
      const summary = operationLogTodaySummary || {};
      node.innerHTML =
        '<span>今日新增<b>' + number(summary.added || 0) + '</b></span>' +
        '<span>今日修改<b>' + number(summary.updated || 0) + '</b></span>' +
        '<span>今日删除<b>' + number(summary.deleted || 0) + '</b></span>';
    }

    function filteredAdminUsers() {
      const query = (adminNodes().userSearch?.value || "").trim().toLowerCase();
      if (!query) return adminUsers;
      return adminUsers.filter((user) => [
        user.id,
        user.name,
        roleLabel(user.role),
        user.createdBy,
        user.password || "",
        user.hasPasswordRecord ? "有密码" : "未留档",
      ].join("\\n").toLowerCase().includes(query));
    }

    function platformPermOptions(user) {
      const perms = Array.isArray(user.permissions) ? user.permissions.map(String) : [];
      var html = "";
      var labelMap = { "2605315603630915736": "天猫1", "2605315603630915743": "天猫2", "2605315603630915722": "抖音", "2605315603630915729": "京东", "1901419852011174006": "拼多多" };
      for (var pid in labelMap) {
        var checked = perms.includes(pid) ? " checked" : "";
        if (user.role === "admin") checked = " checked disabled";
        html += '<label class="permCheck"><input type="checkbox" value="' + pid + '"' + checked + '><span>' + labelMap[pid] + '</span></label>';
      }
      if (user.role === "admin") html += '<span class="permHint">（全平台）</span>';
      return html;
    }

    async function updateUserPermissions(userId) {
      var cell = document.querySelector('.permCell[data-perm-user="' + userId + '"]');
      if (!cell) return;
      var checks = cell.querySelectorAll('input[type="checkbox"]:checked');
      var permissions = Array.from(checks).map(function(cb) { return cb.value; });
      try {
        var response = await fetch("/api/auth/users/permissions", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: userId, permissions: permissions }),
        });
        if (handleUnauthorized(response)) return;
        await readApiJson(response, "更新权限失败");
        toast("平台权限已更新");
        await loadAdminUsers({ silent: true });
      } catch (error) {
        toast(error.message || "更新权限失败");
      }
    }

    function renderAdminUsers() {
      const nodes = adminNodes();
      const body = nodes.usersTableBody;
      if (!body) return;
      const users = filteredAdminUsers();
      if (nodes.usersStatus) {
        setAdminStatus(nodes.usersStatus, "共 " + number(adminUsers.length) + " 个账号，当前显示 " + number(users.length) + " 个。");
      }
      if (!users.length) {
        body.innerHTML = '<tr><td colspan="7"><div class="adminStatus">暂无匹配账号</div></td></tr>';
        return;
      }
      body.innerHTML = users.map((user) => {
        const roleClass = user.role === "admin" ? " admin" : "";
        const passwordText = user.hasPasswordRecord ? user.password : "未留档，可重置";
        const passwordClass = user.hasPasswordRecord ? "" : " adminStatus error";
        return '<tr>' +
          '<td><strong>' + escapeHtml(user.name || user.id) + '</strong><br><code>' + escapeHtml(user.id) + '</code></td>' +
          '<td><span class="rolePill' + roleClass + '">' + roleLabel(user.role) + '</span></td>' +
          '<td><div class="passwordCell"><code class="' + passwordClass + '">' + escapeHtml(passwordText) + '</code>' +
            (user.hasPasswordRecord ? '<button type="button" data-copy-password="' + escapeHtml(user.id) + '">复制</button>' : '') +
          '</div></td>' +
          '<td>' + escapeHtml(formatDateTime(user.createdAt)) + '</td>' +
          '<td>' + escapeHtml(user.createdBy || "-") + '</td>' +
          '<td><div class="permCell" data-perm-user="' + escapeHtml(user.id) + '">' + platformPermOptions(user) + '</div></td>' +
          '<td><button type="button" data-reset-password="' + escapeHtml(user.id) + '">重置密码</button> <button type="button" data-delete-user="' + escapeHtml(user.id) + '" style="color:#b42318;border-color:#b42318;">删除</button></td>' +
        '</tr>';
      }).join("");
      body.querySelectorAll("[data-copy-password]").forEach((button) => {
        button.addEventListener("click", () => {
          const user = adminUsers.find((item) => item.id === button.dataset.copyPassword);
          if (!user?.password) return;
          copy(user.password, "已复制账号密码");
        });
      });
      body.querySelectorAll("[data-delete-user]").forEach((button) => {
        button.addEventListener("click", () => deleteUser(button.dataset.deleteUser));
      });
      body.querySelectorAll("[data-reset-password]").forEach((button) => {
        button.addEventListener("click", () => resetUserPassword(button.dataset.resetPassword));
      });
    }

    async function loadAdminUsers({ silent = false } = {}) {
      const nodes = adminNodes();
      if (!silent) setAdminStatus(nodes.usersStatus, "正在读取账号...");
      try {
        const response = await fetch("/api/auth/users");
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "读取账号失败");
        adminUsers = data.users || [];
        renderAdminUsers();
        renderLogUserFilter();
        renderLogPlatformFilter();
        renderAdminHome();
      } catch (error) {
        if (!silent) setAdminStatus(nodes.usersStatus, error.message || "读取账号失败", "error");
      }
    }

    async function resetUserPassword(userId) {
      const user = adminUsers.find((item) => item.id === userId);
      if (!user) return;
      const password = window.prompt("请输入「" + (user.name || user.id) + "」的新密码：", user.password || "");
      if (password == null) return;
      if (!password) {
        toast("新密码不能为空");
        return;
      }
      try {
        const response = await fetch("/api/auth/users/password", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: user.id, password }),
        });
        if (handleUnauthorized(response)) return;
        await readApiJson(response, "重置密码失败");
        toast("密码已重置");
        await loadAdminUsers({ silent: true });
      } catch (error) {
        toast(error.message || "重置密码失败");
      }
    }

    async function deleteUser(userId) {
      const user = adminUsers.find((item) => item.id === userId);
      if (!user) return;
      if (!window.confirm("确定要删除账号「" + (user.name || user.id) + "」吗？此操作不可撤销。")) return;
      try {
        const response = await fetch("/api/auth/users", {
          method: "DELETE",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id: user.id }),
        });
        if (handleUnauthorized(response)) return;
        await readApiJson(response, "删除账号失败");
        toast("账号已删除");
        await loadAdminUsers({ silent: true });
      } catch (error) {
        toast(error.message || "删除账号失败");
      }
    }

    function clearRegisterForm() {
      const nodes = adminNodes();
      nodes.registerUserId.value = "";
      nodes.registerPassword.value = "";
      nodes.registerRole.value = "platform";
      setRegisterStatus("");
      nodes.registerUserId.focus();
    }

    async function registerUser() {
      const nodes = adminNodes();
      const id = nodes.registerUserId.value.trim();
      const password = nodes.registerPassword.value;
      const role = nodes.registerRole.value;
      if (!id) {
        setRegisterStatus("请填写实名 ID。", "error");
        return;
      }
      if (!password) {
        setRegisterStatus("请填写密码。", "error");
        return;
      }
      nodes.registerUserBtn.disabled = true;
      nodes.registerUserBtn.textContent = "注册中...";
      setRegisterStatus("");
      try {
        const response = await fetch("/api/auth/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, password, role, permissions: (function() { var cbs = document.querySelectorAll("#registerPermsGroup input[type=checkbox]:checked"); return Array.from(cbs).map(function(cb) { return cb.value; }); })() }),
        });
        if (handleUnauthorized(response)) return;
        await readApiJson(response, "注册失败");
        nodes.registerPassword.value = "";
        setRegisterStatus("注册成功：" + id + "（" + roleLabel(role) + "）", "ok");
        toast("账号已注册");
        await loadAdminUsers({ silent: true });
      } catch (error) {
        setRegisterStatus(error.message || "注册失败", "error");
      } finally {
        nodes.registerUserBtn.disabled = false;
        nodes.registerUserBtn.textContent = "注册账号";
      }
    }

    function renderLogsPager() {
      const nodes = adminNodes();
      renderOperationLogTabs();
      renderOperationLogSummary();
      if (nodes.logsPagerInfo) {
        nodes.logsPagerInfo.textContent = "第 " + number(operationLogPage) + " / " + number(operationLogTotalPages) + " 页，共 " + number(operationLogTotal) + " 条";
      }
      if (nodes.logsPrev) nodes.logsPrev.disabled = operationLogPage <= 1;
      if (nodes.logsNext) nodes.logsNext.disabled = operationLogPage >= operationLogTotalPages;
      if (nodes.logCount) nodes.logCount.textContent = number(operationLogTotal);
    }

    function renderOperationLogs(logs) {
      const node = adminNodes().logsList;
      if (!node) return;
      if (!logs.length) {
        node.innerHTML = '<div class="adminStatus">暂无操作记录</div>';
        return;
      }
      node.innerHTML = logs.map((log) => {
        const title = log.cardTitle || log.cardId || "-";
        const platform = log.platformLabel || log.platformId || "-";
        const actionLabel = log.actionLabel || (log.action === "knowledge_added" ? "新增知识卡片" : (log.action === "knowledge_deleted" ? "删除知识卡片" : "修改知识卡片"));
        const sourceLabel = log.sourceLabel || (log.source ? log.source : "");
        const summary = log.summary || ((log.name || log.userId || "-") + " " + actionLabel + " " + title);
        const type = syncLogKind(log);
        const previewHtml = type === "updated"
          ? [
              '<div class="logMeta">修改前：' + escapeHtml(short(log.beforePreview || "空（本次新增片段）", 220)) + '</div>',
              '<div class="logMeta">修改后：' + escapeHtml(short(log.afterPreview || "空（本次删除片段）", 220)) + '</div>',
            ].join("")
          : (type === "deleted"
            ? '<div class="logMeta">删除前：' + escapeHtml(short(log.beforePreview || log.afterPreview || "未记录", 220)) + '</div>'
            : (log.afterPreview
              ? '<div class="logMeta">内容：' + escapeHtml(short(log.afterPreview, 220)) + '</div>'
              : ""));
        return '<div class="logItem">' +
          '<strong>' + escapeHtml(actionLabel) + ' · ' + escapeHtml(title) + '</strong>' +
          '<div class="logMeta">' + escapeHtml(summary) + '</div>' +
          '<div class="logMeta">实名 ID：' + escapeHtml(log.userId || "-") + ' · 类型：' + roleLabel(log.role) + ' · 来源：' + escapeHtml(sourceLabel || "-") + ' · 时间：' + escapeHtml(formatDateTime(log.at)) + '</div>' +
          '<div class="logMeta">平台：' + escapeHtml(platform) + ' · 知识ID：' + escapeHtml(log.cardId || "-") + ' · 片段ID：' + escapeHtml(log.chunkId || "-") + '</div>' +
          previewHtml +
        '</div>';
      }).join("");
    }

    async function loadOperationLogs(page = operationLogPage, { silent = false } = {}) {
      const nodes = adminNodes();
      if (!silent) setAdminStatus(nodes.logsStatus, "正在读取操作记录...");
      try {
        const userId = nodes.logUserFilter?.value || "";
        const params = new URLSearchParams({
          page: String(page),
          pageSize: String(operationLogPageSize),
        });
        if (userId) params.set("userId", userId);
        if (operationLogAction) params.set("action", operationLogAction);
        if (operationLogPlatformId) params.set("platformId", operationLogPlatformId);
        const response = await fetch("/api/operation-logs?" + params.toString());
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "读取操作记录失败");
        operationLogPage = data.page || 1;
        operationLogTotalPages = data.totalPages || 1;
        operationLogTotal = data.total || 0;
        operationLogTodaySummary = data.todaySummary || { added: 0, updated: 0, deleted: 0 };
        renderOperationLogs(data.logs || []);
        renderLogsPager();
        setAdminStatus(nodes.logsStatus, "仅保留近 3 天日志，每页显示 20 条记录。");
      } catch (error) {
        if (!silent) setAdminStatus(nodes.logsStatus, error.message || "读取操作记录失败", "error");
      }
    }

    function changeOperationLogPage(delta) {
      const next = Math.min(operationLogTotalPages, Math.max(1, operationLogPage + delta));
      if (next === operationLogPage) return;
      loadOperationLogs(next);
    }

    function setOperationLogAction(action) {
      operationLogAction = action === "added" || action === "updated" || action === "deleted" ? action : "";
      operationLogPage = 1;
      renderOperationLogTabs();
      loadOperationLogs(1);
    }

    function setOperationLogPlatform(platformId) {
      operationLogPlatformId = String(platformId || "");
      operationLogPage = 1;
      loadOperationLogs(1);
    }

    function exportOperationLogs() {
      const nodes = adminNodes();
      const params = new URLSearchParams();
      const userId = nodes.logUserFilter?.value || "";
      if (userId) params.set("userId", userId);
      if (operationLogAction) params.set("action", operationLogAction);
      if (operationLogPlatformId) {
        params.set("platformId", operationLogPlatformId);
        const label = platforms.find((platform) => platform.platformId === operationLogPlatformId)?.platformLabel || "";
        if (label) params.set("platformLabel", label);
      }
      const url = "/api/operation-logs/export" + (params.toString() ? "?" + params.toString() : "");
      window.open(url, "_blank", "noopener");
    }

    function operationLogDeltaFromSync(data) {
      if (Number(data?.operationLogCount || 0) > 0) return Number(data.operationLogCount || 0);
      const round = data?.round || {};
      return Number(round.added || 0) + Number(round.updated || 0) + Number(round.deleted || 0);
    }

    function handleOperationLogsChanged(data) {
      if (!isAdminUser()) return;
      const delta = operationLogDeltaFromSync(data);
      if (delta > 0) {
        operationLogTotal += delta;
        operationLogTotalPages = Math.max(1, Math.ceil(operationLogTotal / operationLogPageSize));
        renderLogsPager();
        renderAdminHome();
      }
      const nodes = adminNodes();
      if (nodes.logsModal && !nodes.logsModal.hidden) {
        loadOperationLogs(operationLogPage, { silent: true });
      }
    }

    function selectedItem() {
      return itemByKey.get(selectedKey) || hydrateItem(filtered[0]) || null;
    }

    function renderRealtimeLogs(logs = []) {
      if (!el.syncLogList) return;
      const signature = JSON.stringify(logs.map((log) => [
        log.id,
        log.createdAt,
        log.added,
        log.updated,
        log.deleted,
        Array.isArray(log.items) ? log.items.length : 0,
      ]));
      if (signature === realtimeLogSignature) return;
      realtimeLogSignature = signature;
      if (!logs.length) {
        el.syncLogList.innerHTML = '<div class="adminStatus">暂无同步日志。</div>';
        return;
      }
      el.syncLogList.innerHTML = logs.map((log) => {
        const items = Array.isArray(log.items) ? log.items : [];
        const totalChanges = Number(log.added || 0) + Number(log.updated || 0) + Number(log.deleted || 0);
        const itemHtml = items.length
          ? items.map((item) => {
              const typeClass = item.type === "deleted" ? "deleted" : (item.type === "updated" ? "updated" : "added");
              const typeText = item.type === "deleted" ? "删除" : (item.type === "updated" ? "修改" : "新增");
              const title = item.cardTitle || item.q || item.preview || "未命名知识卡片";
              const content = item.a || item.preview || item.q || "";
              return '<div>' +
                '<span class="syncChangeTag ' + typeClass + '">' + typeText + '</span> ' +
                escapeHtml(item.platformLabel || "-") + ' · ' +
                escapeHtml(title) +
                (item.cardId ? ' <span class="logMeta">ID：' + escapeHtml(item.cardId) + '</span>' : '') +
                (content ? '<div class="logMeta">' + escapeHtml(short(content, 180)) + '</div>' : '') +
              '</div>';
            }).join("")
          : (totalChanges > 0
            ? '<div class="adminStatus">本轮有变化，但日志内容已被截断。</div>'
            : '<div class="adminStatus">本轮未发现新增、修改或删除。</div>');
        return '<div class="syncLogItem">' +
          '<div class="syncLogHead">' +
            '<span>' + escapeHtml(formatDateTime(log.createdAt)) + '</span>' +
            '<span class="syncChangeTag added">新增 ' + number(log.added || 0) + '</span>' +
            '<span class="syncChangeTag updated">修改 ' + number(log.updated || 0) + '</span>' +
            '<span class="syncChangeTag deleted">删除 ' + number(log.deleted || 0) + '</span>' +
          '</div>' +
          '<div class="syncLogCards">' + itemHtml + '</div>' +
        '</div>';
      }).join("");
    }

    function futureRelativeTime(value) {
      if (!value) return "-";
      const time = new Date(value).getTime();
      if (Number.isNaN(time)) return "-";
      const diff = Math.max(0, time - Date.now());
      const seconds = Math.ceil(diff / 1000);
      if (seconds <= 1) return "即将开始";
      if (seconds < 60) return seconds + " 秒后";
      const minutes = Math.ceil(seconds / 60);
      if (minutes < 60) return minutes + " 分钟后";
      return Math.ceil(minutes / 60) + " 小时后";
    }

    function syncChangeLabel(type) {
      if (type === "deleted") return "删除";
      if (type === "updated") return "修改";
      return "新增";
    }

    function syncChangeClass(type) {
      if (type === "deleted") return "deleted";
      if (type === "updated") return "updated";
      return "added";
    }

    function syncLogKind(log) {
      const action = String(log?.action || "");
      const label = String(log?.actionLabel || "");
      if (action.includes("deleted") || label.includes("删除")) return "deleted";
      if (action.includes("updated") || action.includes("config") || label.includes("修改") || label.includes("配置")) return "updated";
      if (action.includes("added") || label.includes("新增")) return "added";
      return "";
    }

    function syncPanelElements(source) {
      const manual = source === "manual";
      return {
        source: manual ? "manual" : "realtime",
        list: manual ? el.manualReconcileLogList : el.syncLogList,
        tabs: manual ? el.manualReconcileTabs : el.syncLogActionTabs,
        platformFilter: manual ? el.manualLogPlatformFilter : el.syncLogPlatformFilter,
        status: manual ? el.manualLogsStatus : el.syncLogsStatus,
        prev: manual ? el.manualLogsPrevBtn : el.syncLogsPrevBtn,
        next: manual ? el.manualLogsNextBtn : el.syncLogsNextBtn,
        pager: manual ? el.manualLogsPagerInfo : el.syncLogsPagerInfo,
        summary: manual ? el.manualLogSummary : el.syncLogSummary,
      };
    }

    function syncPanelStateValue(source, key) {
      const manual = source === "manual";
      if (key === "page") return manual ? manualLogPage : syncLogPage;
      if (key === "totalPages") return manual ? manualLogTotalPages : syncLogTotalPages;
      if (key === "total") return manual ? manualLogTotal : syncLogTotal;
      if (key === "action") return manual ? manualLogAction : syncLogAction;
      if (key === "platformId") return manual ? manualLogPlatformId : syncLogPlatformId;
      if (key === "summary") return manual ? manualLogTodaySummary : syncLogTodaySummary;
      return "";
    }

    function setSyncPanelState(source, patch) {
      const manual = source === "manual";
      if (manual) {
        if ("page" in patch) manualLogPage = patch.page;
        if ("totalPages" in patch) manualLogTotalPages = patch.totalPages;
        if ("total" in patch) manualLogTotal = patch.total;
        if ("action" in patch) manualLogAction = patch.action;
        if ("platformId" in patch) manualLogPlatformId = patch.platformId;
        if ("summary" in patch) manualLogTodaySummary = patch.summary;
      } else {
        if ("page" in patch) syncLogPage = patch.page;
        if ("totalPages" in patch) syncLogTotalPages = patch.totalPages;
        if ("total" in patch) syncLogTotal = patch.total;
        if ("action" in patch) syncLogAction = patch.action;
        if ("platformId" in patch) syncLogPlatformId = patch.platformId;
        if ("summary" in patch) syncLogTodaySummary = patch.summary;
      }
    }

    function renderSyncPanelFilters(source) {
      const nodes = syncPanelElements(source);
      const action = syncPanelStateValue(source, "action");
      const platformId = syncPanelStateValue(source, "platformId");
      if (nodes.tabs) {
        nodes.tabs.querySelectorAll("[data-action]").forEach((button) => {
          button.classList.toggle("active", (button.dataset.action || "") === action);
        });
      }
      if (nodes.platformFilter) {
        const options = ['<option value="">全部平台</option>'].concat(
          platforms
            .filter((platform) => platform?.platformId)
            .map((platform) =>
              '<option value="' + escapeHtml(platform.platformId) + '">' +
              escapeHtml(platform.platformLabel || platform.platformId) +
              '</option>',
            ),
        ).join("");
        if (nodes.platformFilter.dataset.optionsSignature !== options) {
          nodes.platformFilter.innerHTML = options;
          nodes.platformFilter.dataset.optionsSignature = options;
        }
        nodes.platformFilter.value = platformId;
      }
    }

    function renderSyncPanelSummary(source) {
      const node = syncPanelElements(source).summary;
      if (!node) return;
      const summary = syncPanelStateValue(source, "summary") || {};
      node.innerHTML =
        '<span>今日新增<b>' + number(summary.added || 0) + '</b></span>' +
        '<span>今日修改<b>' + number(summary.updated || 0) + '</b></span>' +
        '<span>今日删除<b>' + number(summary.deleted || 0) + '</b></span>';
    }

    function renderSyncPanelPager(source) {
      const nodes = syncPanelElements(source);
      renderSyncPanelFilters(source);
      renderSyncPanelSummary(source);
      const page = syncPanelStateValue(source, "page");
      const totalPages = syncPanelStateValue(source, "totalPages");
      const total = syncPanelStateValue(source, "total");
      if (nodes.pager) {
        nodes.pager.textContent = "第 " + number(page) + " / " + number(totalPages) + " 页，共 " + number(total) + " 条";
      }
      if (nodes.prev) nodes.prev.disabled = page <= 1;
      if (nodes.next) nodes.next.disabled = page >= totalPages;
    }

    function renderSyncDetailLogs(source, logs = []) {
      const list = syncPanelElements(source).list;
      if (!list) return;
      renderSyncPanelPager(source);
      if (!logs.length) {
        list.innerHTML = '<div class="adminStatus">当前筛选下暂无日志。</div>';
        return;
      }
      list.innerHTML = logs.map((log) => {
        const type = syncLogKind(log);
        const typeClass = syncChangeClass(type);
        const typeText = syncChangeLabel(type);
        const title = log.cardTitle || log.cardId || "未命名知识卡片";
        const platform = log.platformLabel || log.platformId || "-";
        const sourceLabel = log.sourceLabel || (log.source === "manual" ? "手工实时对账" : "实时同步");
        let detailHtml = "";
        if (type === "updated") {
          detailHtml =
            '<div class="logMeta">修改前：' + escapeHtml(short(log.beforePreview || "空（本次新增片段）", 260)) + '</div>' +
            '<div class="logMeta">修改后：' + escapeHtml(short(log.afterPreview || "空（本次删除片段）", 260)) + '</div>';
        } else if (type === "deleted") {
          detailHtml = '<div class="logMeta">删除前：' + escapeHtml(short(log.beforePreview || log.afterPreview || "未记录", 260)) + '</div>';
        } else if (type === "added") {
          detailHtml = '<div class="logMeta">内容：' + escapeHtml(short(log.afterPreview || log.beforePreview || "未记录", 260)) + '</div>';
        }
        return '<button class="manualLogCard ' + typeClass + '" type="button" data-type="' + escapeHtml(type) + '" data-platform-id="' + escapeHtml(log.platformId || "") + '" data-card-id="' + escapeHtml(log.cardId || "") + '">' +
          '<span class="syncChangeTag ' + typeClass + '">' + typeText + '</span> ' +
          '<strong>' + escapeHtml(title) + '</strong>' +
          '<div class="logMeta">平台：' + escapeHtml(platform) + ' · 知识ID：' + escapeHtml(log.cardId || "-") + (log.chunkId ? ' · 片段ID：' + escapeHtml(log.chunkId) : '') + ' · 来源：' + escapeHtml(sourceLabel) + '</div>' +
          '<div class="logMeta">时间：' + escapeHtml(formatDateTime(log.at)) + '</div>' +
          detailHtml +
        '</button>';
      }).join("");
    }

    async function loadSyncPanelLogs(source = "realtime", page = syncPanelStateValue(source, "page"), { silent = false } = {}) {
      if (location.protocol === "file:") return;
      if (!isAdminUser()) return;
      const normalizedSource = source === "manual" ? "manual" : "realtime";
      const nodes = syncPanelElements(normalizedSource);
      if (!nodes.list) return;
      renderSyncPanelFilters(normalizedSource);
      if (!silent && nodes.status) nodes.status.textContent = "正在读取日志...";
      try {
        const params = new URLSearchParams({
          source: normalizedSource,
          page: String(page || 1),
        });
        const action = syncPanelStateValue(normalizedSource, "action");
        const platformId = syncPanelStateValue(normalizedSource, "platformId");
        if (action) params.set("action", action);
        if (platformId) params.set("platformId", platformId);
        const response = await fetch("/api/sync-logs?" + params.toString());
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "读取日志失败");
        setSyncPanelState(normalizedSource, {
          page: data.page || 1,
          totalPages: data.totalPages || 1,
          total: data.total || 0,
          summary: data.todaySummary || { added: 0, updated: 0, deleted: 0 },
        });
        renderSyncDetailLogs(normalizedSource, data.logs || []);
        if (nodes.status) nodes.status.textContent = "仅保留近 3 天日志，每页显示 20 条记录。";
      } catch (error) {
        if (!silent && nodes.status) nodes.status.textContent = error.message || "读取日志失败";
      }
    }

    function setSyncPanelLogAction(source, action) {
      const next = action === "added" || action === "updated" || action === "deleted" ? action : "";
      setSyncPanelState(source, { action: next, page: 1 });
      loadSyncPanelLogs(source, 1);
    }

    function setSyncPanelPlatform(source, platformId) {
      setSyncPanelState(source, { platformId: String(platformId || ""), page: 1 });
      loadSyncPanelLogs(source, 1);
    }

    function changeSyncPanelPage(source, delta) {
      const page = syncPanelStateValue(source, "page");
      const totalPages = syncPanelStateValue(source, "totalPages");
      const next = Math.min(totalPages, Math.max(1, page + delta));
      if (next === page) return;
      loadSyncPanelLogs(source, next);
    }

    function exportSyncPanelLogs(source) {
      const normalizedSource = source === "manual" ? "manual" : "realtime";
      const params = new URLSearchParams({ source: normalizedSource });
      const action = syncPanelStateValue(normalizedSource, "action");
      const platformId = syncPanelStateValue(normalizedSource, "platformId");
      if (action) params.set("action", action);
      if (platformId) {
        params.set("platformId", platformId);
        const label = platforms.find((platform) => platform.platformId === platformId)?.platformLabel || "";
        if (label) params.set("platformLabel", label);
      }
      window.open("/api/sync-logs/export?" + params.toString(), "_blank", "noopener");
    }

    function manualItemMatchesFilter(item) {
      return manualReconcileFilter === "all" || item.type === manualReconcileFilter;
    }

    function renderManualReconcileLogs(logs = []) {
      if (!el.manualReconcileLogList) return;
      if (el.manualReconcileTabs) {
        el.manualReconcileTabs.querySelectorAll(".manualTab").forEach((button) => {
          button.classList.toggle("active", button.dataset.filter === manualReconcileFilter);
        });
      }
      const signature = JSON.stringify([
        manualReconcileFilter,
        ...logs.map((log) => [
          log.id,
          log.createdAt,
          log.added,
          log.updated,
          log.deleted,
          Array.isArray(log.items) ? log.items.length : 0,
        ]),
      ]);
      if (signature === manualReconcileLogSignature) return;
      manualReconcileLogSignature = signature;

      if (!logs.length) {
        el.manualReconcileLogList.innerHTML = '<div class="adminStatus">暂无手工对账日志。</div>';
        return;
      }

      const html = logs.map((log) => {
        const items = (Array.isArray(log.items) ? log.items : []).filter(manualItemMatchesFilter);
        const totalChanges = Number(log.added || 0) + Number(log.updated || 0) + Number(log.deleted || 0);
        if (manualReconcileFilter !== "all" && !items.length) return "";
        const itemHtml = items.length
          ? items.map((item) => {
              const typeClass = syncChangeClass(item.type);
              const typeText = syncChangeLabel(item.type);
              const title = item.cardTitle || item.q || item.preview || "未命名知识卡片";
              const content = item.a || item.preview || item.q || "";
              return '<button class="manualLogCard ' + typeClass + '" type="button" data-type="' + escapeHtml(item.type || "") + '" data-platform-id="' + escapeHtml(item.platformId || "") + '" data-card-id="' + escapeHtml(item.cardId || "") + '">' +
                '<span class="syncChangeTag ' + typeClass + '">' + typeText + '</span> ' +
                escapeHtml(item.platformLabel || "-") + ' · ' +
                escapeHtml(title) +
                (item.cardId ? ' <span class="logMeta">ID：' + escapeHtml(item.cardId) + '</span>' : '') +
                (content ? '<div class="logMeta">' + escapeHtml(short(content, 180)) + '</div>' : '') +
              '</button>';
            }).join("")
          : (totalChanges > 0
            ? '<div class="adminStatus">本轮有变化，但日志内容已被截断。</div>'
            : '<div class="adminStatus">本轮未发现新增、修改或删除。</div>');
        return '<div class="syncLogItem">' +
          '<div class="syncLogHead">' +
            '<span>' + escapeHtml(formatDateTime(log.createdAt)) + '</span>' +
            '<span class="syncChangeTag added">新增 ' + number(log.added || 0) + '</span>' +
            '<span class="syncChangeTag updated">修改 ' + number(log.updated || 0) + '</span>' +
            '<span class="syncChangeTag deleted">删除 ' + number(log.deleted || 0) + '</span>' +
          '</div>' +
          '<div class="syncLogCards">' + itemHtml + '</div>' +
        '</div>';
      }).filter(Boolean).join("");

      el.manualReconcileLogList.innerHTML = html ||
        '<div class="adminStatus">当前分类下暂无记录。</div>';
    }

    function renderManualReconcile(manual = manualReconcileState) {
      manualReconcileState = manual || manualReconcileState;
      const state = manualReconcileState || {};
      const round = state.round || {};
      const runningText = state.enabled
        ? (state.running ? "对账中" : "运行中")
        : "已暂停";
      const statusClass = state.lastError ? "error" : (state.enabled ? "ok" : "");
      if (el.manualStatusPill) {
        el.manualStatusPill.textContent = runningText;
        if (state.lastError) el.manualStatusPill.title = state.lastError;
        else el.manualStatusPill.removeAttribute("title");
      }
      if (el.manualLastAt) {
        el.manualLastAt.textContent = state.lastRunAt ? relativeTime(state.lastRunAt) : "-";
        el.manualLastAt.title = state.lastRunAt ? formatDateTime(state.lastRunAt) : "";
      }
      if (el.manualRound) {
        el.manualRound.textContent =
          "新增 " + number(round.added || 0) +
          " / 修改 " + number(round.updated || 0) +
          " / 删除 " + number(round.deleted || 0);
      }
      if (el.manualNextAt) {
        el.manualNextAt.textContent = state.enabled ? futureRelativeTime(state.nextRunAt) : "-";
        el.manualNextAt.title = state.nextRunAt ? formatDateTime(state.nextRunAt) : "";
      }
      if (el.manualReconcileToggleBtn) {
        el.manualReconcileToggleBtn.disabled = Boolean(state.running && !state.enabled);
        el.manualReconcileToggleBtn.textContent = state.enabled ? "暂停手工实时对账" : "开启手工实时对账";
      }
      if (el.manualReconcileHint) {
        const seconds = Math.max(1, Math.round(Number(state.intervalMs || 8000) / 1000));
        el.manualReconcileHint.textContent = state.enabled
          ? "已在后台持续抓取，约每 " + seconds + " 秒巡检一轮；新增、修改、删除会静默同步到知识卡片，不会打断当前浏览。"
          : "开启后会在后台持续抓取新增、修改、删除变化，并静默同步到知识卡片列表；不会自动跳转当前正在查看的卡片。";
      }
      if (el.openManualReconcileBtn) {
        el.openManualReconcileBtn.className = "syncButton" + (statusClass ? " " + statusClass : "");
        el.openManualReconcileBtn.textContent = "手工对账 · " + runningText;
        if (state.lastError) el.openManualReconcileBtn.title = state.lastError;
        else el.openManualReconcileBtn.removeAttribute("title");
      }
      if (el.manualReconcileModal && !el.manualReconcileModal.hidden) {
        loadSyncPanelLogs("manual", manualLogPage, { silent: true });
      }
    }

    async function refreshManualReconcileStatus() {
      if (location.protocol === "file:") return;
      if (!isAdminUser()) return;
      try {
        const response = await fetch("/api/manual-reconcile/status");
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "读取手工对账状态失败");
        renderManualReconcile(data.manual);
      } catch (error) {
        if (el.manualStatusPill) {
          el.manualStatusPill.textContent = "读取失败";
          el.manualStatusPill.title = error.message || "读取手工对账状态失败";
        }
        if (el.openManualReconcileBtn) {
          el.openManualReconcileBtn.className = "syncButton error";
          el.openManualReconcileBtn.textContent = "手工对账 · 异常";
        }
      }
    }

    function renderRealtimeSync(sync = realtimeSyncState) {
      realtimeSyncState = sync || realtimeSyncState;
      const state = realtimeSyncState || {};
      const round = state.round || {};
      const runningText = state.enabled
        ? (state.running ? "同步中" : "运行中")
        : "已暂停";
      const statusClass = state.lastError ? "error" : (state.enabled ? "ok" : "");
      if (el.syncStatusPill) {
        el.syncStatusPill.textContent = runningText;
      }
      if (el.syncLastAt) {
        el.syncLastAt.textContent = state.lastSyncAt
          ? relativeTime(state.lastSyncAt)
          : "-";
        el.syncLastAt.title = state.lastSyncAt ? formatDateTime(state.lastSyncAt) : "";
      }
      if (el.syncRound) {
        el.syncRound.textContent =
          "新增 " + number(round.added || 0) +
          " / 修改 " + number(round.updated || 0) +
          " / 删除 " + number(round.deleted || 0);
      }
      if (el.syncPlatforms) {
        const labels = Array.isArray(state.platformLabels) ? state.platformLabels : [];
        el.syncPlatforms.textContent = state.currentPlatform || labels.join("、") || "-";
      }
      if (el.syncToggleBtn) {
        el.syncToggleBtn.disabled = Boolean(state.running && !state.enabled);
        el.syncToggleBtn.textContent = state.enabled ? "暂停实时同步" : "开启实时同步";
      }
      if (el.syncReconcileBtn) {
        el.syncReconcileBtn.disabled = Boolean(state.running);
      }
      if (el.openRealtimeBtn) {
        el.openRealtimeBtn.className = "syncButton" + (statusClass ? " " + statusClass : "");
        el.openRealtimeBtn.textContent = "实时同步 · " + runningText;
        if (state.lastError) el.openRealtimeBtn.title = state.lastError;
        else el.openRealtimeBtn.removeAttribute("title");
      }
      if (el.syncDeleteProgress) {
        const scan = state.deleteScan || {};
        const baseline = state.baseline || {};
        const baselineText = baseline.seeding
          ? "本地索引补齐中，补齐后旧卡片删除更准。"
          : (baseline.lastError ? "本地索引异常：" + baseline.lastError : "本地索引已就绪。");
        const deepAt = scan.lastCompletedAt || state.lastDeleteCheckAt || scan.startedAt || "";
        const deepText = deepAt ? "最近深度对账：" + relativeTime(deepAt) + "。" : "深度对账：后台低频兜底。";
        el.syncDeleteProgress.textContent =
          "删除同步：全部平台最新页实时快检；旧卡片删除由后台低频对账或手动深度对账兜底。 " +
          deepText + " " + baselineText;
      }
      if (state.lastError) {
        el.syncStatusPill?.setAttribute("title", state.lastError);
      } else {
        el.syncStatusPill?.removeAttribute("title");
      }
      if (el.realtimeModal && !el.realtimeModal.hidden) {
        loadSyncPanelLogs("realtime", syncLogPage, { silent: true });
      }
    }

    async function refreshRealtimeSyncStatus() {
      if (location.protocol === "file:") return;
      if (!isAdminUser()) return;
      try {
        const response = await fetch("/api/realtime-sync/status");
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "读取实时同步状态失败");
        renderRealtimeSync(data.sync);
      } catch (error) {
        if (el.syncStatusPill) {
          el.syncStatusPill.textContent = "读取失败";
          el.syncStatusPill.title = error.message || "读取实时同步状态失败";
        }
        if (el.openRealtimeBtn) {
          el.openRealtimeBtn.className = "syncButton error";
          el.openRealtimeBtn.textContent = "实时同步 · 异常";
        }
      }
    }

    function connectRealtimeEvents() {
      if (location.protocol === "file:" || realtimeEventSource) return;
      if (!currentUser) return;
      try {
        realtimeEventSource = new EventSource("/api/realtime-sync/events");
        realtimeEventSource.addEventListener("status", (event) => {
          renderRealtimeSync(JSON.parse(event.data));
        });
        realtimeEventSource.addEventListener("manual-status", (event) => {
          renderManualReconcile(JSON.parse(event.data));
        });
        realtimeEventSource.addEventListener("operation-log", (event) => {
          const data = JSON.parse(event.data);
          handleOperationLogsChanged({ operationLogCount: Number(data.count || 1) });
        });
        realtimeEventSource.addEventListener("changes", (event) => {
          const data = JSON.parse(event.data);
          const nextLogs = data.log
            ? [data.log, ...((realtimeSyncState?.logs || []).filter((log) => log.id !== data.log.id))].slice(0, 30)
            : realtimeSyncState?.logs;
          if (data.source === "manual") {
            const nextManualLogs = data.log
              ? [data.log, ...((manualReconcileState?.logs || []).filter((log) => log.id !== data.log.id))].slice(0, 50)
              : manualReconcileState?.logs;
            renderManualReconcile({
              ...manualReconcileState,
              round: data.round || manualReconcileState?.round,
              logs: nextManualLogs,
            });
            if (el.manualReconcileModal && !el.manualReconcileModal.hidden) {
              loadSyncPanelLogs("manual", manualLogPage, { silent: true });
            }
          } else if (data.source === "realtime" || !data.source) {
            renderRealtimeSync({ ...realtimeSyncState, round: data.round || realtimeSyncState?.round, logs: nextLogs });
            if (el.realtimeModal && !el.realtimeModal.hidden) {
              loadSyncPanelLogs("realtime", syncLogPage, { silent: true });
            }
          }
          const listUpdated = applyRealtimeChanges(data);
          if (data.truncated || Number(data.totalChanges || 0) > (Array.isArray(data.changes) ? data.changes.length : 0)) {
            loadRealtimeBacklog({ silent: true });
          }
          handleOperationLogsChanged(data);
          const round = data.round || {};
          const total = Number(round.added || 0) + Number(round.updated || 0) + Number(round.deleted || 0);
          if (total > 0 && !listUpdated) {
            toast("实时同步：新增 " + number(round.added || 0) + " / 修改 " + number(round.updated || 0) + " / 删除 " + number(round.deleted || 0));
          }
        });
        realtimeEventSource.onerror = () => {
          if (realtimeEventSource) {
            realtimeEventSource.close();
            realtimeEventSource = null;
          }
          setTimeout(connectRealtimeEvents, 3000);
        };
      } catch {
        realtimeEventSource = null;
      }
    }

    async function startRealtimeSync() {
      if (!ensureRealtimeAdmin()) return;
      try {
        if (el.syncToggleBtn) el.syncToggleBtn.disabled = true;
        if (el.syncStatusPill) el.syncStatusPill.textContent = "开启中";
        toast("正在开启实时同步，开始抓取全部平台新增、修改和删除变化...");
        const response = await fetch("/api/realtime-sync/start", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ presetIds: [], confirmed: true }),
        });
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "开启实时同步失败");
        renderRealtimeSync(data.sync);
        connectRealtimeEvents();
        toast("已开启实时同步，正在实时抓取全部平台新增、修改和删除变化");
      } catch (error) {
        toast(error.message || "开启实时同步失败");
        refreshRealtimeSyncStatus();
      }
    }

    async function pauseRealtimeSync() {
      if (!ensureRealtimeAdmin()) return;
      try {
        if (el.syncToggleBtn) el.syncToggleBtn.disabled = true;
        const response = await fetch("/api/realtime-sync/pause", { method: "POST" });
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "暂停实时同步失败");
        renderRealtimeSync(data.sync);
        toast("已暂停实时同步");
      } catch (error) {
        toast(error.message || "暂停实时同步失败");
        refreshRealtimeSyncStatus();
      }
    }

    async function reconcileRealtimeDelete() {
      if (!ensureRealtimeAdmin()) return;
      const originalText = el.syncReconcileBtn?.textContent || "手动深度对账";
      try {
        if (el.syncReconcileBtn) el.syncReconcileBtn.disabled = true;
        if (el.syncReconcileBtn) el.syncReconcileBtn.textContent = "对账中...";
        if (el.syncDeleteProgress) {
          el.syncDeleteProgress.textContent = "手动深度对账进行中，正在抓取新增、修改和删除变化...";
        }
        toast("已开始手动深度对账，正在抓取新增、修改和删除变化...");
        const response = await fetch("/api/realtime-sync/reconcile-delete", { method: "POST" });
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "手动深度对账失败");
        renderRealtimeSync(data.sync);
        await loadRealtimeBacklog({ focusLatest: true });
        const round = data.round || {};
        toast("已执行一次深度对账：新增 " + number(round.added || 0) + " / 修改 " + number(round.updated || 0) + " / 删除 " + number(round.deleted || 0));
      } catch (error) {
        toast(error.message || "手动深度对账失败");
        refreshRealtimeSyncStatus();
      } finally {
        if (el.syncReconcileBtn) el.syncReconcileBtn.disabled = false;
        if (el.syncReconcileBtn) el.syncReconcileBtn.textContent = originalText;
      }
    }

    function toggleRealtimeSync() {
      if (realtimeSyncState?.enabled) pauseRealtimeSync();
      else startRealtimeSync();
    }

    function openRealtimeModal() {
      if (!ensureRealtimeAdmin()) return;
      if (!el.realtimeModal) return;
      el.realtimeModal.hidden = false;
      refreshRealtimeSyncStatus();
      loadSyncPanelLogs("realtime", syncLogPage);
    }

    function closeRealtimeModal() {
      if (el.realtimeModal) el.realtimeModal.hidden = true;
    }

    async function startManualReconcile() {
      if (!ensureRealtimeAdmin()) return;
      try {
        if (el.manualReconcileToggleBtn) el.manualReconcileToggleBtn.disabled = true;
        if (el.manualStatusPill) el.manualStatusPill.textContent = "开启中";
        toast("已开启手工实时对账，正在后台持续抓取；不会影响当前浏览");
        const response = await fetch("/api/manual-reconcile/start", { method: "POST" });
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "开启手工实时对账失败");
        renderManualReconcile(data.manual);
        connectRealtimeEvents();
      } catch (error) {
        toast(error.message || "开启手工实时对账失败");
        refreshManualReconcileStatus();
      }
    }

    async function pauseManualReconcile() {
      if (!ensureRealtimeAdmin()) return;
      try {
        if (el.manualReconcileToggleBtn) el.manualReconcileToggleBtn.disabled = true;
        const response = await fetch("/api/manual-reconcile/pause", { method: "POST" });
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "暂停手工实时对账失败");
        renderManualReconcile(data.manual);
        toast("已暂停手工实时对账");
      } catch (error) {
        toast(error.message || "暂停手工实时对账失败");
        refreshManualReconcileStatus();
      }
    }

    function toggleManualReconcile() {
      if (manualReconcileState?.enabled) pauseManualReconcile();
      else startManualReconcile();
    }

    function openManualReconcileModal() {
      if (!ensureRealtimeAdmin()) return;
      if (!el.manualReconcileModal) return;
      el.manualReconcileModal.hidden = false;
      refreshManualReconcileStatus();
      loadSyncPanelLogs("manual", manualLogPage);
    }

    function closeManualReconcileModal() {
      if (el.manualReconcileModal) el.manualReconcileModal.hidden = true;
    }

    function startRealtimeClock() {
      clearInterval(realtimeClockTimer);
      realtimeClockTimer = setInterval(() => renderRealtimeSync(), 15000);
    }

    function startManualReconcileClock() {
      clearInterval(manualReconcileClockTimer);
      manualReconcileClockTimer = setInterval(() => renderManualReconcile(), 5000);
    }

    function realtimeIdentity(platformId, cardId) {
      return String(platformId || "") + "::" + String(cardId || "");
    }

    function normalizeLiveChangeType(type) {
      return type === "added" || type === "updated" || type === "deleted" ? type : "";
    }

    function changeChangedAt(change) {
      return change?.changedAt ||
        change?.card?.item?.liveChangedAt ||
        change?.card?.item?.lastUpdatedAt ||
        new Date().toISOString();
    }

    function markLiveChangedItem(item, type, changedAt) {
      item.liveChangeType = normalizeLiveChangeType(type);
      item.liveChangedAt = changedAt || item.liveChangedAt || new Date().toISOString();
      return item;
    }

    function liveChangedTime(item) {
      const time = Date.parse(item?.liveChangedAt || "");
      return Number.isFinite(time) ? time : 0;
    }

    function liveChangeBadge(item) {
      if (item?.liveChangeType === "added") return '<span class="badge liveAdded">最新新增</span>';
      if (item?.liveChangeType === "updated") return '<span class="badge liveUpdated">最新修改</span>';
      return "";
    }

    function currentUserCanSeePlatform(platformId) {
      if (!currentUser || currentUser.role === "admin") return true;
      const perms = Array.isArray(currentUser.permissions) ? currentUser.permissions.map(String) : [];
      return perms.includes(String(platformId || ""));
    }

    function normalizeIncomingConditionRow(row) {
      if (Array.isArray(row)) {
        return {
          scope: row[0] || "",
          type: row[1] || "",
          count: row[2] || 0,
          text: row[3] || "",
          fullText: row[4] || row[3] || "",
        };
      }
      return {
        scope: row?.scope || "",
        type: row?.type || "",
        count: row?.count || 0,
        text: row?.text || "",
        fullText: row?.fullText || row?.text || "",
      };
    }

    function normalizeIncomingRealtimeItem(rawItem, existingItem = null) {
      const item = { ...(rawItem || {}) };
      const platformId = String(item.platformId || existingItem?.platformId || "");
      const cardId = String(item.cardId || existingItem?.cardId || "");
      const labels = Array.isArray(item.labels) ? item.labels : splitLabels(item.labelsRaw || "");
      item.key = existingItem?.key || item.key || "rt:" + platformId + ":" + (cardId || Date.now());
      item.index = existingItem?.index || 0;
      item.platformId = platformId;
      item.platformLabel = item.platformLabel || existingItem?.platformLabel || platforms.find((platform) => platform.platformId === platformId)?.platformLabel || platformId;
      item.cardId = cardId;
      item.cardTitle = item.cardTitle || "";
      item.cardType = item.cardType || "";
      item.ifOpen = Boolean(item.ifOpen);
      item.ifBelievable = Boolean(item.ifBelievable);
      item.labels = labels;
      item.labelsRaw = item.labelsRaw || labels.join("\\u001f");
      item.lastUpdatedAt = item.lastUpdatedAt || "";
      item.qaPairs = Array.isArray(item.qaPairs) ? item.qaPairs : [];
      item.nonQaChunks = Array.isArray(item.nonQaChunks) ? item.nonQaChunks : [];
      item.conditionRows = Array.isArray(item.conditionRows) ? item.conditionRows.map(normalizeIncomingConditionRow) : [];
      item.qaCount = Number(item.qaCount || item.qaPairs.length || 0);
      item.nonQaCount = Number(item.nonQaCount || item.nonQaChunks.length || 0);
      item.chunkCount = Number(item.chunkCount || item.qaCount + item.nonQaCount || 0);
      item.hasQa = Boolean(item.hasQa || item.qaCount > 0);
      item.inferredIntent = item.inferredIntent || item.q || "";
      item.q = item.q || item.inferredIntent || "";
      item.a = item.a || "";
      item.preview = item.preview || item.q || item.a || "";
      item.liveChangeType = normalizeLiveChangeType(item.liveChangeType || existingItem?.liveChangeType || "");
      item.liveChangedAt = item.liveChangedAt || existingItem?.liveChangedAt || "";
      item.row = null;
      item.hydrated = true;
      delete item.searchText;
      return item;
    }

    function findItemIndexByCard(platformId, cardId) {
      const existing = itemMapByIdentity.get(realtimeIdentity(platformId, cardId));
      return existing ? existing.index : -1;
    }

    function updateDashboardStats() {
      const qaCount = items.reduce((sum, item) => sum + Number(item.qaCount || 0), 0);
      const nonQaCount = items.filter((item) => !item.hasQa).length;
      if (el.statQa) el.statQa.textContent = number(qaCount);
      if (el.statCards) el.statCards.textContent = number(items.length);
      if (el.statPlatforms) el.statPlatforms.textContent = number(visiblePlatforms().length || platforms.length);
      if (el.statNonQa) el.statNonQa.textContent = number(nonQaCount);
    }

    function renderTypeFilterOptions() {
      const current = el.typeFilter?.value || "all";
      const typeValues = [...new Set(items.map((item) => item.cardType).filter(Boolean))].sort();
      el.typeFilter.innerHTML = '<option value="all">全部知识类型</option>' +
        typeValues.map((type) => '<option value="' + escapeHtml(type) + '">' + escapeHtml(typeLabels[type] || type) + '</option>').join("");
      const values = new Set(Array.from(el.typeFilter.options || []).map((option) => option.value));
      el.typeFilter.value = values.has(current) ? current : "all";
    }

    function applyRealtimeChanges(data, options = {}) {
      const changes = Array.isArray(data?.changes) ? data.changes : [];
      const snapshots = Array.isArray(data?.snapshots) ? data.snapshots : [];
      const deletedRefs = Array.isArray(data?.deletedRefs) ? data.deletedRefs : [];
      if (!changes.length && !snapshots.length && !deletedRefs.length) return false;
      let changed = false;
      let appliedAdded = 0;
      let appliedUpdated = 0;
      let appliedDeleted = 0;
      const selectedBefore = itemMapByKey.get(String(selectedKey || "")) || null;
      const selectedIdentityBefore = selectedBefore
        ? realtimeIdentity(selectedBefore.platformId, selectedBefore.cardId)
        : "";
      const deletedIdentities = new Set();
      const upsertedByIdentity = new Map();
      const upsertMetaByIdentity = new Map();

      function rememberDeleted(platformId, cardId) {
        if (!platformId || !cardId || !currentUserCanSeePlatform(platformId)) return;
        deletedIdentities.add(realtimeIdentity(platformId, cardId));
      }

      for (const snapshot of snapshots) {
        const platformId = String(snapshot.platformId || "");
        if (!platformId || !currentUserCanSeePlatform(platformId)) continue;
        const currentIds = new Set((Array.isArray(snapshot.cardIds) ? snapshot.cardIds : []).map(String));
        for (const item of items) {
          if (String(item.platformId || "") !== platformId) continue;
          if (currentIds.has(String(item.cardId || ""))) continue;
          rememberDeleted(platformId, String(item.cardId || ""));
        }
      }

      for (const ref of deletedRefs) {
        const platformId = String(ref?.platformId || "");
        const cardId = String(ref?.cardId || "");
        rememberDeleted(platformId, cardId);
      }

      for (const change of changes) {
        const summary = change.card || {};
        const platformId = String(summary.platformId || summary.item?.platformId || "");
        const cardId = String(summary.cardId || summary.item?.cardId || "");
        if (!platformId || !cardId || !currentUserCanSeePlatform(platformId)) continue;

        const identity = realtimeIdentity(platformId, cardId);
        const type = normalizeLiveChangeType(change.type);
        if (change.type === "deleted") {
          rememberDeleted(platformId, cardId);
          continue;
        }

        const incoming = summary.item;
        if (!incoming) continue;
        const previousItem = upsertedByIdentity.get(identity) || itemMapByIdentity.get(identity) || null;
        const previousMeta = upsertMetaByIdentity.get(identity);
        const finalType = previousMeta?.type === "added" && type === "updated"
          ? "added"
          : (type || (previousItem ? "updated" : "added"));
        const normalized = normalizeIncomingRealtimeItem(incoming, previousItem);
        markLiveChangedItem(normalized, finalType, changeChangedAt(change));
        deletedIdentities.delete(identity);
        upsertedByIdentity.set(identity, normalized);
        upsertMetaByIdentity.set(identity, {
          type: finalType,
          existed: Boolean(itemMapByIdentity.get(identity)),
        });
      }

      if (deletedIdentities.size || upsertedByIdentity.size) {
        const upsertIdentities = new Set(upsertedByIdentity.keys());
        const keptItems = [];
        for (const item of items) {
          const identity = realtimeIdentity(item.platformId, item.cardId);
          if (deletedIdentities.has(identity) && !upsertIdentities.has(identity)) {
            if (item.key === selectedKey) selectedKey = null;
            appliedDeleted += 1;
            continue;
          }
          if (upsertIdentities.has(identity)) continue;
          keptItems.push(item);
        }

        const movedItems = Array.from(upsertedByIdentity.values()).sort((left, right) =>
          liveChangedTime(right) - liveChangedTime(left) || String(left.key).localeCompare(String(right.key))
        );
        for (const meta of upsertMetaByIdentity.values()) {
          if (meta.type === "added" || !meta.existed) appliedAdded += 1;
          else if (meta.type === "updated") appliedUpdated += 1;
        }
        items = movedItems.concat(keptItems);
        changed = true;
      }

      if (!changed) return false;
      rebuildItemIndexes();
      renderTypeFilterOptions();
      updateDashboardStats();
      if (selectedIdentityBefore) {
        const preservedItem = itemMapByIdentity.get(selectedIdentityBefore);
        if (preservedItem) selectedKey = preservedItem.key;
      }
      if (!selectedKey || !itemMapByKey.has(String(selectedKey))) {
        selectedKey = null;
      }
      if ((data.source === "realtime" || !data.source) && realtimeSyncState?.round) {
        const adjustedRound = { ...realtimeSyncState.round };
        adjustedRound.added = Math.max(Number(adjustedRound.added || 0), appliedAdded);
        adjustedRound.updated = Math.max(Number(adjustedRound.updated || 0), appliedUpdated);
        adjustedRound.deleted = Math.max(Number(adjustedRound.deleted || 0), appliedDeleted);
        renderRealtimeSync({ ...realtimeSyncState, round: adjustedRound });
      }
      applyFilters({ resetScroll: false, preserveSelection: true });
      if (!options.silent) {
        if (data.truncated) {
          toast("实时同步变化较多，已局部同步列表；日志展示前 " + number(changes.length) + " / " + number(data.totalChanges || changes.length) + " 条变化。");
        } else {
          toast("列表已更新：新增 " + number(appliedAdded) + " / 修改 " + number(appliedUpdated) + " / 删除 " + number(appliedDeleted));
        }
      }
      return true;
    }

    async function loadRealtimeBacklog(options = {}) {
      if (location.protocol === "file:") return;
      if (!currentUser) return;
      try {
        const response = await fetch("/api/realtime-sync/live-changes?limit=20000");
        if (handleUnauthorized(response)) return;
        const data = await readApiJson(response, "读取后台实时变更失败");
        applyRealtimeChanges(data, { silent: true });
      } catch (error) {
        console.warn(error);
      }
    }

    function scrapeNodes() {
      return {
        modal: document.getElementById("scrapeModal"),
        open: document.getElementById("openScrapeBtn"),
        close: document.getElementById("closeScrapeBtn"),
        platformLabel: document.getElementById("scrapePlatformLabel"),
        platformId: document.getElementById("scrapePlatformId"),
        cookie: document.getElementById("scrapeCookieInput"),
        multiStart: document.getElementById("scrapeMultiStartBtn"),
        multiScheduleStart: document.getElementById("scrapeMultiScheduleStartBtn"),
        multiCancel: document.getElementById("scrapeMultiCancelBtn"),
        multiList: document.getElementById("multiScrapePlatformList"),
        multiSummary: document.getElementById("multiScrapeSummary"),
        presetSelect: document.getElementById("scrapePresetSelect"),
        presetStart: document.getElementById("scrapePresetStartBtn"),
        scheduleSummary: document.getElementById("scrapeScheduleSummary"),
        scheduleStart: document.getElementById("scrapeScheduleStartBtn"),
        scheduleStop: document.getElementById("scrapeScheduleStopBtn"),
        start: document.getElementById("scrapeStartBtn"),
        cancel: document.getElementById("scrapeCancelBtn"),
        status: document.getElementById("scrapeStatus"),
        logs: document.getElementById("scrapeLogs"),
      };
    }

    function openScrapeModal() {
      const nodes = scrapeNodes();
      nodes.modal.hidden = false;
      refreshScrapePresets();
      refreshScrapeSchedule();
      refreshScrapeStatus();
      setTimeout(() => nodes.presetSelect?.focus(), 0);
    }

    function closeScrapeModal() {
      scrapeNodes().modal.hidden = true;
    }

    function setScrapeStatus(message, type = "") {
      const node = scrapeNodes().status;
      if (!node) return;
      node.className = "scrapeStatus" + (type ? " " + type : "");
      node.textContent = message;
    }

    function confirmScrapeAction(message) {
      return window.confirm(
        message +
          "\\n\\n说明：打开抓取控制台不会自动抓取；只有你点击按钮并确认后，才会开始执行。",
      );
    }

    function hasRunningMultiScrape(job = currentScrapeJob) {
      return Boolean(job && job.status === "running" && job.mode === "multi");
    }

    function hasMultiSchedule() {
      return Boolean(scrapeScheduleState?.enabled && scrapeScheduleState.mode === "multi");
    }

    function syncMultiCancelButton(job = currentScrapeJob) {
      const nodes = scrapeNodes();
      if (!nodes.multiCancel) return;
      nodes.multiCancel.disabled = !(hasRunningMultiScrape(job) || hasMultiSchedule());
    }

    function renderMultiPlatformList(queue = null, message = "") {
      const nodes = scrapeNodes();
      if (!nodes.multiList) return;
      if (message) {
        nodes.multiList.innerHTML = '<span class="multiPlatformItem">' + escapeHtml(message) + '</span>';
        return;
      }
      const list = Array.isArray(queue) && queue.length
        ? queue
        : scrapePresets.map((preset) => ({ label: preset.label, status: "pending" }));
      if (!list.length) {
        nodes.multiList.innerHTML = '<span class="multiPlatformItem">暂无平台预设</span>';
        return;
      }
      nodes.multiList.innerHTML = list.map((item) => {
        const status = ["running", "completed", "failed"].includes(item.status) ? " " + item.status : "";
        return '<span class="multiPlatformItem' + status + '">' + escapeHtml(item.label || "-") + '</span>';
      }).join("");
    }

    function renderMultiScrapeSummary(job = null) {
      const nodes = scrapeNodes();
      if (!nodes.multiSummary) return;
      nodes.multiSummary.className = "scheduleSummary";
      if (!job || job.mode !== "multi") {
        if (scrapeScheduleState?.enabled && scrapeScheduleState.mode === "multi") {
          nodes.multiSummary.className = "scheduleSummary active";
          const labels = scrapeScheduleState.presetLabels?.length
            ? scrapeScheduleState.presetLabels.join("、")
            : scrapePresets.map((preset) => preset.label).join("、");
          nodes.multiSummary.textContent = "多平台每10分钟定时抓取已开启；下次抓取：" + formatDateTime(scrapeScheduleState.nextRunAt) + "；平台：" + (labels || "-");
        } else {
          nodes.multiSummary.textContent = scrapePresets.length
            ? "将按顺序抓取：" + scrapePresets.map((preset) => preset.label).join("、")
            : "请选择操作；打开本面板不会自动抓取。";
        }
        renderMultiPlatformList();
        return;
      }

      renderMultiPlatformList(job.queue || []);
      const total = Number(job.totalPlatforms || job.queue?.length || 0);
      const done = (job.queue || []).filter((item) => item.status === "completed").length;
      if (job.status === "completed") {
        nodes.multiSummary.className = "scheduleSummary active";
        const stats = job.stats
          ? "完成：" + number(job.stats.platformCount || done) + " 个平台，" + number(job.stats.cardCount) + " 张卡片，" + number(job.stats.qaCount) + " 条 Q/A。页面将自动刷新。"
          : "全部平台抓取完成，页面将自动刷新。";
        nodes.multiSummary.textContent = stats;
      } else if (job.status === "failed") {
        nodes.multiSummary.className = "scheduleSummary error";
        nodes.multiSummary.textContent = job.error || "多平台抓取失败，请查看日志。";
      } else if (job.phase === "rebuilding") {
        nodes.multiSummary.textContent = "全部平台已抓取，正在统一重建页面...";
      } else {
        const current = Math.min(total, Number(job.currentIndex || 0) + 1);
        nodes.multiSummary.textContent = "多平台抓取中：" + current + "/" + total + "，当前平台：" + (job.platformLabel || "-") + "；已完成 " + done + " 个。";
      }
    }

    function rememberRunningScrapeJob(job) {
      if (!job?.id || job.status !== "running") return;
      observedRunningScrapeJobId = job.id;
      sessionStorage.setItem("observedRunningScrapeJobId", job.id);
    }

    function maybeAutoReloadAfterScrape(job) {
      if (!job?.id || autoReloadingAfterScrape) return false;
      if (job.status !== "completed" || job.phase !== "done" || !job.reloadRequired) return false;
      if (observedRunningScrapeJobId !== job.id) return false;
      if (sessionStorage.getItem("autoReloadedScrapeJobId") === job.id) return false;

      autoReloadingAfterScrape = true;
      sessionStorage.setItem("autoReloadedScrapeJobId", job.id);
      const nodes = scrapeNodes();
      if (nodes.status) {
        nodes.status.className = "scrapeStatus ok";
        nodes.status.textContent = "页面已重建完成，正在静态同步最新知识库...";
      }
      if (nodes.multiSummary && job.mode === "multi") {
        nodes.multiSummary.className = "scheduleSummary active";
        nodes.multiSummary.textContent = "页面已重建完成，正在静态同步最新知识库...";
      }
      toast("抓取完成，正在静态同步列表");
      loadRealtimeBacklog({ silent: true }).then(() => {
        if (nodes.status) {
          nodes.status.className = "scrapeStatus ok";
          nodes.status.textContent = "抓取完成，最新知识库已静态同步；当前页面未强制刷新。";
        }
        if (nodes.multiSummary && job.mode === "multi") {
          nodes.multiSummary.className = "scheduleSummary active";
          nodes.multiSummary.textContent = "多平台抓取完成，最新知识库已静态同步；当前页面未强制刷新。";
        }
      }).catch(() => {
        if (nodes.status) {
          nodes.status.className = "scrapeStatus error";
          nodes.status.textContent = "抓取完成，但静态同步失败，请稍后再试或重新打开页面。";
        }
      });
      return true;
    }

    function renderScrapeJob(job) {
      const nodes = scrapeNodes();
      if (!nodes.status || !nodes.logs) return;
      currentScrapeJob = job && job.status !== "idle" ? job : null;

      if (!job || job.status === "idle") {
        nodes.start.disabled = false;
        nodes.multiStart.disabled = !scrapePresets.length;
        nodes.multiScheduleStart.disabled = !scrapePresets.length || scrapeScheduleState?.enabled;
        nodes.presetStart.disabled = !scrapePresets.length;
        nodes.cancel.disabled = true;
        nodes.open.textContent = "抓取控制台";
        nodes.logs.textContent = "";
        renderMultiScrapeSummary();
        syncMultiCancelButton();
        setScrapeStatus("请选择操作；打开抓取控制台不会自动执行抓取。");
        return;
      }

      const running = job.status === "running";
      nodes.start.disabled = running;
      nodes.multiStart.disabled = running || !scrapePresets.length;
      nodes.multiScheduleStart.disabled = running || !scrapePresets.length || scrapeScheduleState?.enabled;
      syncMultiCancelButton(job);
      nodes.presetStart.disabled = running || !scrapePresets.length;
      nodes.cancel.disabled = !running;
      nodes.open.textContent = running ? "抓取中..." : "抓取控制台";
      nodes.logs.textContent = (job.logs || []).join("\\n");
      nodes.logs.scrollTop = nodes.logs.scrollHeight;

      renderMultiScrapeSummary(job);

      const progress = job.progress
        ? "第 " + job.progress.page + " 页，已抓 " + number(job.progress.cards) + " 张卡片"
        : "正在准备抓取";
      if (job.mode === "multi" && job.status === "running") {
        if (job.phase === "rebuilding") {
          setScrapeStatus("多平台抓取完成，正在统一重建页面并静态同步...");
        } else {
          setScrapeStatus("多平台抓取：" + (Number(job.currentIndex || 0) + 1) + "/" + number(job.totalPlatforms || 0) + "，" + job.platformLabel + "：" + progress);
        }
      } else if (job.mode === "multi" && job.status === "completed") {
        setScrapeStatus("多平台抓取完成，最新知识库将静态同步，不会强制刷新。", "ok");
      } else if (job.status === "completed") {
        const stats = job.stats
          ? "完成：" + job.platformLabel + "，" + number(job.stats.cardCount) + " 张卡片，" + number(job.stats.qaCount) + " 条 Q/A。最新知识库将静态同步，不会强制刷新。"
          : "抓取完成，最新知识库将静态同步，不会强制刷新。";
        setScrapeStatus(stats, "ok");
      } else if (job.status === "failed") {
        setScrapeStatus(job.error || "抓取失败，请查看日志。", "error");
      } else if (job.phase === "rebuilding") {
        setScrapeStatus("抓取完成，正在重建页面并静态同步...");
      } else {
        setScrapeStatus(job.platformLabel + "：" + progress);
      }
    }

    function renderScrapePresets(message = "") {
      const nodes = scrapeNodes();
      if (!nodes.presetSelect || !nodes.presetStart) return;
      if (message) {
        nodes.presetSelect.innerHTML = '<option value="">' + escapeHtml(message) + '</option>';
        nodes.presetStart.disabled = true;
        nodes.multiStart.disabled = true;
        nodes.multiScheduleStart.disabled = true;
        syncMultiCancelButton();
        renderMultiPlatformList(null, message);
        if (nodes.multiSummary) nodes.multiSummary.textContent = message;
        return;
      }
      if (!scrapePresets.length) {
        nodes.presetSelect.innerHTML = '<option value="">暂无平台预设</option>';
        nodes.presetStart.disabled = true;
        nodes.multiStart.disabled = true;
        nodes.multiScheduleStart.disabled = true;
        syncMultiCancelButton();
        renderMultiPlatformList();
        renderMultiScrapeSummary();
        return;
      }
      nodes.presetSelect.innerHTML = scrapePresets.map((preset) =>
        '<option value="' + escapeHtml(preset.id) + '">' +
        escapeHtml(preset.label) +
        '</option>'
      ).join("");
      if (scrapeScheduleState?.presetId) {
        nodes.presetSelect.value = scrapeScheduleState.presetId;
      }
      nodes.presetStart.disabled = false;
      nodes.multiStart.disabled = false;
      nodes.multiScheduleStart.disabled = Boolean(scrapeScheduleState?.enabled);
      syncMultiCancelButton();
      renderMultiScrapeSummary();
    }

    function renderScrapeSchedule(schedule) {
      const nodes = scrapeNodes();
      scrapeScheduleState = schedule || null;
      if (!nodes.scheduleSummary) return;

      nodes.scheduleStop.disabled = !schedule?.enabled;
      nodes.scheduleStart.disabled = !scrapePresets.length || (schedule?.enabled && schedule.mode === "single");
      nodes.multiScheduleStart.disabled = !scrapePresets.length || (schedule?.enabled && schedule.mode === "multi");
      syncMultiCancelButton();
      if (schedule?.presetId && nodes.presetSelect) {
        nodes.presetSelect.value = schedule.presetId;
      }

      nodes.scheduleSummary.className = "scheduleSummary";
      if (!schedule?.enabled) {
        nodes.scheduleSummary.textContent = "定时抓取未开启。选择平台后可手动开启每 10 分钟定时抓取。";
        return;
      }

      const parts = [
        schedule.mode === "multi"
          ? "多平台定时已开启：" + ((schedule.presetLabels || []).join("、") || "全部平台")
          : "单平台定时已开启：" + (schedule.presetLabel || "当前平台"),
        "下次抓取：" + formatDateTime(schedule.nextRunAt),
      ];
      if (schedule.lastRunAt) parts.push("上次触发：" + formatDateTime(schedule.lastRunAt));
      if (schedule.lastSkippedReason) parts.push(schedule.lastSkippedReason);
      if (schedule.lastError) {
        parts.push("最近错误：" + schedule.lastError);
        nodes.scheduleSummary.className = "scheduleSummary error";
      } else {
        nodes.scheduleSummary.className = "scheduleSummary active";
      }
      nodes.scheduleSummary.textContent = parts.join("；");
    }

    async function refreshScrapePresets() {
      if (location.protocol === "file:") {
        renderScrapePresets("需要通过本地服务打开页面");
        return;
      }
      renderScrapePresets("正在读取平台预设...");
      try {
        const response = await fetch("/api/scrape/presets");
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "读取平台预设失败");
        scrapePresets = Array.isArray(data.presets) ? data.presets : [];
        renderScrapePresets();
      } catch (error) {
        scrapePresets = [];
        renderScrapePresets("平台预设读取失败");
        setScrapeStatus(error.message || "平台预设读取失败", "error");
      }
    }

    async function refreshScrapeSchedule() {
      if (location.protocol === "file:") return;
      try {
        const response = await fetch("/api/scrape/schedule");
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "读取定时状态失败");
        renderScrapeSchedule(data.schedule);
        renderMultiScrapeSummary();
      } catch (error) {
        const nodes = scrapeNodes();
        if (nodes.scheduleSummary) {
          nodes.scheduleSummary.className = "scheduleSummary error";
          nodes.scheduleSummary.textContent = error.message || "读取定时状态失败";
        }
      }
    }

    async function refreshScrapeStatus() {
      if (location.protocol === "file:") {
        setScrapeStatus("请通过 http://127.0.0.1:8787 打开页面后使用抓取功能。", "error");
        return;
      }
      try {
        const response = await fetch("/api/scrape/status");
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "读取抓取状态失败");
        rememberRunningScrapeJob(data.job);
        renderScrapeJob(data.job);
        if (maybeAutoReloadAfterScrape(data.job)) return;
        clearTimeout(scrapePollTimer);
        if (data.job?.status === "running") {
          scrapePollTimer = setTimeout(refreshScrapeStatus, 1800);
        }
      } catch (error) {
        setScrapeStatus(error.message || "读取抓取状态失败", "error");
      }
    }

    async function startMultiPresetScrape() {
      const nodes = scrapeNodes();
      if (location.protocol === "file:") {
        setScrapeStatus("请通过 http://127.0.0.1:8787 打开页面后使用抓取功能。", "error");
        return;
      }
      if (!scrapePresets.length) {
        setScrapeStatus("没有可用于多平台抓取的平台预设。", "error");
        return;
      }
      const labels = scrapePresets.map((preset) => preset.label).join("、");
      if (!confirmScrapeAction("确认现在抓取全部平台一次吗？\\n平台：" + labels)) {
        setScrapeStatus("已取消多平台抓取。");
        return;
      }

      nodes.multiStart.disabled = true;
      nodes.multiCancel.disabled = false;
      nodes.presetStart.disabled = true;
      nodes.start.disabled = true;
      setScrapeStatus("正在启动多平台手动抓取...");
      try {
        const response = await fetch("/api/scrape/multi", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ presetIds: scrapePresets.map((preset) => preset.id) }),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "启动多平台抓取失败");
        rememberRunningScrapeJob(data.job);
        renderScrapeJob(data.job);
        clearTimeout(scrapePollTimer);
        scrapePollTimer = setTimeout(refreshScrapeStatus, 1000);
      } catch (error) {
        nodes.multiStart.disabled = !scrapePresets.length;
        nodes.multiCancel.disabled = true;
        nodes.presetStart.disabled = !scrapePresets.length;
        nodes.start.disabled = false;
        setScrapeStatus(error.message || "启动多平台抓取失败", "error");
      }
    }

    async function startPresetScrape() {
      const nodes = scrapeNodes();
      if (location.protocol === "file:") {
        setScrapeStatus("请通过 http://127.0.0.1:8787 打开页面后使用抓取功能。", "error");
        return;
      }
      const presetId = nodes.presetSelect.value;
      if (!presetId) {
        setScrapeStatus("请先选择要抓取的平台。", "error");
        return;
      }
      const presetLabel = scrapePresets.find((preset) => preset.id === presetId)?.label || presetId;
      if (!confirmScrapeAction("确认现在抓取所选平台一次吗？\\n平台：" + presetLabel)) {
        setScrapeStatus("已取消单平台抓取。");
        return;
      }

      nodes.presetStart.disabled = true;
      nodes.start.disabled = true;
      setScrapeStatus("正在启动单平台手动抓取任务...");
      try {
        const response = await fetch("/api/scrape/preset", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ presetId }),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "启动单平台抓取失败");
        rememberRunningScrapeJob(data.job);
        renderScrapeJob(data.job);
        clearTimeout(scrapePollTimer);
        scrapePollTimer = setTimeout(refreshScrapeStatus, 1000);
      } catch (error) {
        nodes.presetStart.disabled = !scrapePresets.length;
        nodes.start.disabled = false;
        setScrapeStatus(error.message || "启动单平台抓取失败", "error");
      }
    }

    async function updateScrapeSchedule(enabled, mode = "single") {
      const nodes = scrapeNodes();
      if (location.protocol === "file:") {
        setScrapeStatus("请通过 http://127.0.0.1:8787 打开页面后使用抓取功能。", "error");
        return;
      }

      const presetId = nodes.presetSelect.value;
      if (enabled && mode === "single" && !presetId) {
        setScrapeStatus("请先选择要定时抓取的平台。", "error");
        return;
      }
      if (enabled && mode === "multi" && !scrapePresets.length) {
        setScrapeStatus("没有可用于多平台定时抓取的平台预设。", "error");
        return;
      }
      if (enabled) {
        const message = mode === "multi"
          ? "确认开启多平台每 10 分钟定时抓取吗？\\n平台：" + scrapePresets.map((preset) => preset.label).join("、")
          : "确认开启所选平台每 10 分钟定时抓取吗？\\n平台：" + (scrapePresets.find((preset) => preset.id === presetId)?.label || presetId);
        if (!confirmScrapeAction(message + "\\n开启后会在后台定时执行，直到你点击“停止定时”。")) {
          setScrapeStatus("已取消开启定时抓取。");
          return;
        }
      } else if (!confirmScrapeAction("确认停止当前定时抓取吗？")) {
        setScrapeStatus("已取消停止定时。");
        return;
      }

      nodes.scheduleStart.disabled = true;
      nodes.multiScheduleStart.disabled = true;
      nodes.scheduleStop.disabled = true;
      try {
        const payload = {
          enabled,
          mode,
          presetId: mode === "single" ? presetId : "",
          presetIds: mode === "multi" ? scrapePresets.map((preset) => preset.id) : [],
        };
        const response = await fetch("/api/scrape/schedule", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "保存定时设置失败");
        renderScrapeSchedule(data.schedule);
        renderMultiScrapeSummary();
        setScrapeStatus(
          enabled
            ? (mode === "multi" ? "已开启多平台每 10 分钟定时抓取。" : "已开启单平台每 10 分钟定时抓取。")
            : "已停止定时抓取。",
          enabled ? "ok" : "",
        );
      } catch (error) {
        setScrapeStatus(error.message || "保存定时设置失败", "error");
        refreshScrapeSchedule();
      }
    }

    async function startScrape() {
      const nodes = scrapeNodes();
      if (location.protocol === "file:") {
        setScrapeStatus("请通过 http://127.0.0.1:8787 打开页面后使用抓取功能。", "error");
        return;
      }
      const cookie = nodes.cookie.value.trim();
      if (!cookie) {
        setScrapeStatus("请先粘贴 Cookie。", "error");
        return;
      }
      const manualPlatformLabel = nodes.platformLabel.value.trim() || nodes.platformId.value.trim() || "粘贴 Cookie 对应平台";
      if (!confirmScrapeAction("确认使用当前粘贴的 Cookie 抓取一次吗？\\n平台：" + manualPlatformLabel)) {
        setScrapeStatus("已取消手动 Cookie 抓取。");
        return;
      }

      nodes.start.disabled = true;
      setScrapeStatus("正在启动抓取任务...");
      try {
        const response = await fetch("/api/scrape", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cookie,
            platformLabel: nodes.platformLabel.value.trim(),
            platformId: nodes.platformId.value.trim(),
          }),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "启动抓取失败");
        nodes.cookie.value = "";
        rememberRunningScrapeJob(data.job);
        renderScrapeJob(data.job);
        clearTimeout(scrapePollTimer);
        scrapePollTimer = setTimeout(refreshScrapeStatus, 1000);
      } catch (error) {
        nodes.start.disabled = false;
        setScrapeStatus(error.message || "启动抓取失败", "error");
      }
    }

    async function cancelScrape() {
      try {
        const response = await fetch("/api/scrape/cancel", { method: "POST" });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "取消失败");
        renderScrapeJob(data.job);
      } catch (error) {
        setScrapeStatus(error.message || "取消失败", "error");
      }
    }

    async function cancelMultiScrape() {
      const nodes = scrapeNodes();
      const runningMulti = hasRunningMultiScrape();
      const scheduledMulti = hasMultiSchedule();
      if (!runningMulti && !scheduledMulti) {
        setScrapeStatus("当前没有正在运行或已开启定时的多平台抓取。");
        syncMultiCancelButton();
        return;
      }

      const message = runningMulti && scheduledMulti
        ? "确认取消当前多平台抓取，并停止多平台每 10 分钟定时吗？"
        : runningMulti
          ? "确认取消当前多平台抓取吗？"
          : "确认停止多平台每 10 分钟定时抓取吗？";
      if (!confirmScrapeAction(message)) {
        setScrapeStatus("已取消操作。");
        return;
      }

      nodes.multiCancel.disabled = true;
      const errors = [];
      try {
        if (runningMulti) {
          const response = await fetch("/api/scrape/cancel", { method: "POST" });
          const data = await response.json();
          if (!response.ok || !data.ok) throw new Error(data.error || "取消当前多平台抓取失败");
          renderScrapeJob(data.job);
        }
      } catch (error) {
        errors.push(error.message || "取消当前多平台抓取失败");
      }

      try {
        if (scheduledMulti) {
          const response = await fetch("/api/scrape/schedule", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ enabled: false, mode: "multi", presetId: "", presetIds: [] }),
          });
          const data = await response.json();
          if (!response.ok || !data.ok) throw new Error(data.error || "停止多平台定时失败");
          renderScrapeSchedule(data.schedule);
          renderMultiScrapeSummary(currentScrapeJob?.mode === "multi" ? currentScrapeJob : null);
        }
      } catch (error) {
        errors.push(error.message || "停止多平台定时失败");
      }

      if (errors.length) {
        setScrapeStatus(errors.join("；"), "error");
      } else {
        setScrapeStatus("已取消全部多平台抓取/定时。", "ok");
      }
      refreshScrapeStatus();
      refreshScrapeSchedule();
    }

    const polishStyles = {
      natural: "自然亲切：像真人客服一样清楚回答，语气友好，不啰嗦。",
      concise: "简短直接：压缩成买家能快速看懂的短回复，保留必要信息。",
      professional: "专业稳妥：表达准确，避免过度承诺，适合售后、规则、时效类问题。",
      conversion: "促成下单：在不夸大事实的前提下，突出价值点和下一步行动。",
      soothing: "安抚解释：先回应情绪，再解释原因或处理方式，语气耐心。",
      custom: "按下方自定义要求处理。",
    };

    const polishStyleLabels = {
      natural: "自然亲切",
      concise: "简短直接",
      professional: "专业稳妥",
      conversion: "促成下单",
      soothing: "安抚解释",
      custom: "自定义",
    };

    function normalizePolishStyle(style) {
      return polishStyles[style] ? style : "natural";
    }

    function renderPolishStyleOptions() {
      selectedPolishStyle = normalizePolishStyle(selectedPolishStyle);
      return Object.entries(polishStyleLabels).map(([value, label]) =>
        '<div class="styleChoiceWrap">' +
          '<input class="styleChoiceInput" id="styleChoice-' + escapeHtml(value) + '" name="polishStyle" type="radio" value="' + escapeHtml(value) + '"' + (value === selectedPolishStyle ? " checked" : "") + '>' +
          '<label class="styleChoice' + (value === selectedPolishStyle ? " active" : "") + '" for="styleChoice-' + escapeHtml(value) + '" data-style="' + escapeHtml(value) + '" onpointerdown="window.__tanyuSetPolishStyle?.(this.dataset.style); return false;" onmousedown="window.__tanyuSetPolishStyle?.(this.dataset.style); return false;" onclick="window.__tanyuSetPolishStyle?.(this.dataset.style); return false;">' +
            escapeHtml(label) +
          '</label>' +
        '</div>'
      ).join("");
    }

    function updatePolishStylePreview() {
      const checkedStyle = document.querySelector('input[name="polishStyle"]:checked')?.value;
      const style = normalizePolishStyle(checkedStyle || document.getElementById("styleSelect")?.value || selectedPolishStyle);
      selectedPolishStyle = style;
      localStorage.setItem("tanyuPolishStyle", style);
      const input = document.getElementById("styleSelect");
      if (input) input.value = style;
      document.querySelectorAll('input[name="polishStyle"]').forEach((radio) => {
        radio.checked = radio.value === style;
      });
      document.querySelectorAll(".styleChoice").forEach((label) => {
        label.classList.toggle("active", label.dataset.style === style);
      });
      const node = document.getElementById("styleInstructionPreview");
      if (node) node.textContent = polishStyles[style] || polishStyles.natural;
      return style;
    }

    function setPolishStyle(style, { announce = false } = {}) {
      selectedPolishStyle = normalizePolishStyle(style);
      document.querySelectorAll('input[name="polishStyle"]').forEach((radio) => {
        radio.checked = radio.value === selectedPolishStyle;
      });
      const nextStyle = updatePolishStylePreview();
      if (announce) {
        setPolishStatus("已切换润色风格：" + (polishStyleLabels[nextStyle] || "自然亲切") + "。点击按钮后会按当前风格处理。", "ok");
      }
      return nextStyle;
    }
    window.setPolishStyle = setPolishStyle;
    window.__tanyuSetPolishStyle = (style) => setPolishStyle(style, { announce: true });

    function revealPolishResult({ focus = false } = {}) {
      const resultInput = document.getElementById("resultInput");
      if (!focus) return;
      try {
        resultInput?.focus({ preventScroll: true });
      } catch {
        resultInput?.focus();
      }
    }

    function bindPolishColumnScroll() {
      if (!window.__tanyuPolishWheelHandler) {
        const stabilizeScroll = (node, expectedTop) => {
          if (!node?.classList?.contains("polishColumn")) return;
          node.__tanyuExpectedScrollTop = expectedTop;
          const restore = () => {
            if (!document.body.contains(node)) return;
            const expected = node.__tanyuExpectedScrollTop;
            if (typeof expected !== "number") return;
            if (Math.abs(node.scrollTop - expected) > 1) node.scrollTop = expected;
          };
          requestAnimationFrame(restore);
          setTimeout(restore, 0);
          setTimeout(restore, 80);
          setTimeout(restore, 180);
          setTimeout(restore, 360);
        };
        const scrollWithin = (node, deltaY) => {
          if (!node) return false;
          const maxScroll = Math.max(0, node.scrollHeight - node.clientHeight);
          if (!maxScroll) return false;
          const before = node.scrollTop;
          const next = Math.max(0, Math.min(maxScroll, before + deltaY));
          if (next === before) return false;
          node.scrollTop = next;
          stabilizeScroll(node, next);
          return true;
        };
        window.__tanyuPolishWheelHandler = (event) => {
          if (event.__tanyuPolishWheelHandled) return;
          const directColumn = event.currentTarget?.classList?.contains("polishColumn") ? event.currentTarget : null;
          const pointNode = document.elementFromPoint?.(event.clientX, event.clientY);
          const column = directColumn || event.target?.closest?.(".polishColumn") || pointNode?.closest?.(".polishColumn");
          if (!column || !document.body.contains(column)) return;
          const editable = event.target?.closest?.("textarea");
          if (editable && !column.contains(editable)) return;
          const maxEditableScroll = editable ? Math.max(0, editable.scrollHeight - editable.clientHeight) : 0;

          const deltaY = event.deltaY || 0;
          const editableCanScrollDown = editable && editable.scrollTop < maxEditableScroll - 1;
          const editableCanScrollUp = editable && editable.scrollTop > 1;
          const shouldLetTextareaScroll =
            editable &&
            maxEditableScroll > 1 &&
            ((deltaY > 0 && editableCanScrollDown) || (deltaY < 0 && editableCanScrollUp));

          if (shouldLetTextareaScroll) return;

          if (scrollWithin(column, deltaY) || scrollWithin(document.scrollingElement, deltaY)) {
            event.__tanyuPolishWheelHandled = true;
            event.preventDefault();
            event.stopPropagation();
          }
        };
        document.addEventListener("wheel", window.__tanyuPolishWheelHandler, { passive: false, capture: true });
        document.body.dataset.polishWheelBound = "1";
      }

      const column = document.querySelector(".polishColumn");
      if (column && column.dataset.polishWheelBound !== "1") {
        column.dataset.polishWheelBound = "1";
        column.addEventListener("wheel", window.__tanyuPolishWheelHandler, { passive: false, capture: true });
      }
    }

    function polishServiceHint() {
      if (location.protocol === "file:") {
        return "当前是文件模式，润色按钮需要通过本地服务打开：http://127.0.0.1:8787";
      }
      return "润色服务：" + location.origin;
    }

    function setPolishStatus(message, type = "") {
      const node = document.getElementById("polishStatus");
      if (!node) return;
      node.className = "polishStatus" + (type ? " " + type : "");
      node.textContent = message;
    }

    function setPolishLoading(active, message = "正在润色，请稍等，模型返回后会自动写入润色结果。") {
      const node = document.getElementById("polishLoading");
      if (!node) return;
      node.classList.toggle("show", Boolean(active));
      const text = node.querySelector(".polishLoadingText");
      if (text) text.textContent = message;
    }

    function selectedQaPair(item) {
      const pairs = item?.qaPairs || [];
      if (!pairs.length) return null;
      const index = selectedQaPairIndex(item);
      return pairs[index] || pairs[0];
    }

    function selectedQaPairIndex(item) {
      const pairs = item?.qaPairs || [];
      if (!pairs.length) return 0;
      const domValue = document.getElementById("qaPairSelect")?.value;
      const savedValue = selectedQaIndexByKey.get(item.key);
      const rawIndex = Number(domValue ?? savedValue ?? 0);
      return Math.min(pairs.length - 1, Math.max(0, Number.isFinite(rawIndex) ? rawIndex : 0));
    }

    function selectedNonQaChunk(item) {
      const chunks = item?.nonQaChunks || [];
      return chunks.find((chunk) => chunk.chunkId) || chunks[0] ||
        (item?.nonQaCount > 0 ? { chunkNo: 1, chunkId: "", chunkIndex: "", rawContent: item.preview || item.a || "" } : null);
    }

    function selectedConfigTarget(item) {
      const pair = selectedQaPair(item);
      if (pair) {
        const pairIndex = selectedQaPairIndex(item);
        return {
          targetType: "qa",
          label: "Q/A " + (pairIndex + 1),
          pairNo: pairIndex + 1,
          chunkId: pair.chunkId || "",
          chunkIndex: pair.chunkIndex || "",
          q: pair.q || item.q || item.inferredIntent || "",
          a: pair.a || item.a || "",
        };
      }
      const chunk = selectedNonQaChunk(item);
      if (!chunk) return null;
      const source = polishSource(item);
      return {
        targetType: "draft",
        label: "原文 " + (chunk.chunkNo || 1),
        pairNo: chunk.chunkNo || 1,
        chunkId: chunk.chunkId || "",
        chunkIndex: chunk.chunkIndex || "",
        q: source.q || item.q || item.inferredIntent || "买家咨询",
        a: source.a || chunk.rawContent || item.preview || "",
      };
    }

    function canConfigureItem(item) {
      const target = selectedConfigTarget(item);
      return Boolean(target && (target.chunkId || item.chunkCount === 1 || item.nonQaCount === 1 || item.qaCount === 1));
    }

    function polishCacheKey(item, pairIndex = selectedQaPairIndex(item)) {
      if (!item) return "";
      return item.key + "::" + pairIndex;
    }

    function polishSource(item) {
      const pair = selectedQaPair(item);
      if (pair) {
        return {
          sourceType: "qa",
          q: pair.q || item.q || item.inferredIntent || "",
          a: pair.a || item.a || "",
          pair,
        };
      }
      return {
        sourceType: "draft",
        q: item.q || item.inferredIntent || "",
        a: item.a || item.preview || "",
        pair: null,
      };
    }

    function canPolishItem(item) {
      const source = polishSource(item);
      return Boolean(String(source.q || "").trim() && String(source.a || "").trim());
    }

    function updateSelectedQaMeta(item) {
      const qaMeta = document.getElementById("configQaMeta");
      const chunkMeta = document.getElementById("configChunkMeta");
      if (!qaMeta || !chunkMeta) return;
      const target = selectedConfigTarget(item);
      qaMeta.textContent = "当前片段：" + (target?.label || "-");
      chunkMeta.textContent = "片段ID：" + (target?.chunkId || (canConfigureItem(item) ? "后台匹配" : "-"));
    }

    function polishPayload(item) {
      const source = polishSource(item);
      const style = updatePolishStylePreview();
      const customInstruction = document.getElementById("briefInput")?.value.trim() || "";
      const baseUrlInput = document.getElementById("baseUrlInput")?.value.trim() || "";
      const modelInput = document.getElementById("modelInput")?.value.trim() || "";
      const apiKeyInput = document.getElementById("apiKeyInput")?.value.trim() || "";
      return {
        style,
        styleInstruction: polishStyles[style] || polishStyles.natural,
        sourceType: source.sourceType,
        customInstruction,
        baseUrl: baseUrlInput,
        model: modelInput,
        apiKey: apiKeyInput,
        item: {
          platformLabel: item.platformLabel,
          platformId: item.platformId,
          globalNo: item.globalNo,
          platformNo: item.platformNo,
          cardTitle: item.cardTitle || "",
          labels: item.labels || [],
          q: source.q,
          a: source.a,
        },
      };
    }

    async function refreshModelConfig() {
      const statusNode = document.getElementById("modelConfigStatus");
      if (!statusNode || location.protocol === "file:") return;
      try {
        const response = await fetch("/api/status");
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "读取模型配置失败");
        document.getElementById("baseUrlInput").value = data.baseUrl || "";
        document.getElementById("modelInput").value = data.model || "";
        var keyInput = document.getElementById("apiKeyInput");
        if (keyInput) { keyInput.value = data.apiKey || ""; keyInput.placeholder = data.apiKey ? "" : "粘贴 Key 后保存"; }
        statusNode.textContent = data.hasApiKey
          ? "已配置 Key：" + (data.keyPreview || "已配置")
          : "尚未配置 API Key";
      } catch (error) {
        statusNode.textContent = error.message || "读取模型配置失败";
      }
    }

    async function saveModelConfig() {
      const statusNode = document.getElementById("modelConfigStatus");
      const button = document.getElementById("saveConfigBtn");
      if (!statusNode || !button) return;
      if (location.protocol === "file:") {
        statusNode.textContent = "请通过 http://127.0.0.1:8787 打开页面后再保存配置。";
        return;
      }

      button.disabled = true;
      button.textContent = "保存中...";
      try {
        const payload = {
          baseUrl: document.getElementById("baseUrlInput").value.trim(),
          model: document.getElementById("modelInput").value.trim(),
          apiKey: document.getElementById("apiKeyInput").value.trim(),
        };
        const response = await fetch("/api/config", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "保存失败");
        statusNode.textContent = "已保存：" + data.baseUrl + " / " + data.model + " / " + (data.keyPreview || "未配置 Key");
        toast("模型配置已保存");
      } catch (error) {
        statusNode.textContent = error.message || "保存失败";
      } finally {
        button.disabled = false;
        button.textContent = "保存配置";
      }
    }

    function setTanyuConfigStatus(message, type = "") {
      const node = document.getElementById("tanyuConfigStatus");
      if (!node) return;
      node.className = "polishStatus" + (type ? " " + type : "");
      node.textContent = message;
    }

    function currentConfigPayload(item) {
      const target = selectedConfigTarget(item);
      const result = document.getElementById("resultInput")?.value.trim() || "";
      return {
        confirmed: true,
        item: {
          platformLabel: item.platformLabel,
          platformId: item.platformId,
          platformNo: item.platformNo,
          globalNo: item.globalNo,
          cardId: item.cardId,
          cardTitle: item.cardTitle || "",
          q: target?.q || item.q,
        },
        pair: {
          pairNo: target?.pairNo || "",
          targetType: target?.targetType || "",
          chunkId: target?.chunkId || "",
          chunkIndex: target?.chunkIndex || "",
          allowFallback: !target?.chunkId,
          q: target?.q || item.q,
          a: target?.a || item.a,
        },
        result,
      };
    }

    async function refreshTanyuConfigStatus(item = selectedItem()) {
      const button = document.getElementById("applyTanyuConfigBtn");
      if (!item || !button) return;
      if (location.protocol === "file:") {
        button.disabled = true;
        setTanyuConfigStatus("请通过 http://127.0.0.1:8787 打开页面后再配置。", "error");
        return;
      }
      const target = selectedConfigTarget(item);
      if (!canConfigureItem(item)) {
        button.disabled = true;
        setTanyuConfigStatus("当前卡片缺少可定位的写回片段，建议先重新抓取后再配置。", "error");
        return;
      }
      try {
        const response = await fetch("/api/tanyu-config/status?platformId=" + encodeURIComponent(item.platformId));
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "读取配置状态失败");
        const hasConfigCookie = Boolean(data.config?.hasConfigCookie);
        button.disabled = !hasConfigCookie;
        setTanyuConfigStatus(
          hasConfigCookie ? "已就绪：润色后可写回当前片段（" + target.label + (target.chunkId ? "" : "，将按内容匹配") + "）。" : "当前平台还没有写回后台专用 Cookie。",
          hasConfigCookie ? "ok" : "error",
        );
      } catch (error) {
        button.disabled = true;
        setTanyuConfigStatus(error.message || "读取配置状态失败", "error");
      }
    }

    async function applyTanyuConfig() {
      const item = selectedItem();
      const button = document.getElementById("applyTanyuConfigBtn");
      if (!item || !button) return;
      const payload = currentConfigPayload(item);
      if (!payload.result) {
        setTanyuConfigStatus("请先生成或填写润色结果。", "error");
        toast("还没有润色结果");
        return;
      }
      if (!payload.pair.chunkId) {
        setTanyuConfigStatus("当前片段没有本地片段 ID，将尝试读取后台详情后按内容匹配写回。", "ok");
      }
      const ok = window.confirm(
        "确认把当前润色结果写回探域后台？\\n\\n平台：" +
          item.platformLabel +
          "\\n知识ID：" +
          item.cardId +
          "\\n写回片段：" +
          (payload.pair.targetType === "draft" ? "未写 QA 原文片段" : "Q/A 片段") +
          "\\n片段ID：" +
          (payload.pair.chunkId || "无，将按内容匹配"),
      );
      if (!ok) return;

      button.disabled = true;
      button.textContent = "配置中...";
      setTanyuConfigStatus("正在读取探域最新卡片并写回当前片段，请稍等。");
      try {
        const response = await fetch("/api/tanyu-config/apply", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        });
        const text = await response.text();
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          throw new Error(text.slice(0, 300) || "服务返回内容无法解析");
        }
        if (!response.ok || !data.ok) throw new Error(data.error || "配置失败");
        setTanyuConfigStatus("已配置到探域后台。建议稍后重新抓取确认。", "ok");
        toast("已配置到探域后台");
        if (currentUser?.role === "admin") {
          if (!document.getElementById("adminLogsModal")?.hidden) {
            loadOperationLogs(operationLogPage);
          } else if (!document.getElementById("adminModal")?.hidden) {
            refreshAdminHome();
          }
        }
      } catch (error) {
        setTanyuConfigStatus(error.message || "配置失败", "error");
      } finally {
        button.disabled = false;
        button.textContent = "配置到探域后台";
      }
    }

    function triggerPolishFromUi(item) {
      const now = Date.now();
      if (now - lastPolishTriggerAt < 650) return;
      lastPolishTriggerAt = now;
      document.body.dataset.polishPhase = "triggered";
      document.body.dataset.polishAt = new Date().toISOString();
      runPolish(item);
    }

    async function runPolish(itemOverride = null) {
      const item = itemOverride || selectedItem();
      const button = document.getElementById("polishBtn");
      const resultInput = document.getElementById("resultInput");
      document.body.dataset.polishPhase = "entered";
      if (polishBusy) return;
      if (!item || !button || !resultInput) return;
      if (!canPolishItem(item)) {
        setPolishStatus("当前卡片缺少可参考的 A 或原文摘要，暂时无法润色。", "error");
        return;
      }

      if (location.protocol === "file:") {
        setPolishStatus("请用本地服务地址 http://127.0.0.1:8787 打开页面后再润色。", "error");
        toast("需要打开本地润色服务");
        return;
      }

      const cacheKey = polishCacheKey(item);
      document.body.dataset.polishPhase = "requesting";
      polishBusy = true;
      button.disabled = true;
      button.classList.add("disabled");
      button.setAttribute("aria-disabled", "true");
      button.textContent = "润色中...";
      setPolishLoading(true);
      setPolishStatus("正在润色，请稍等，模型返回后会自动写入润色结果。");

      try {
        const response = await fetch("/api/polish", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(polishPayload(item)),
        });
        document.body.dataset.polishPhase = "response-" + response.status;
        const text = await response.text();
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          throw new Error(text.slice(0, 300) || "服务返回内容无法解析");
        }
        if (!response.ok || !data.ok) {
          throw new Error(data.error || "润色服务调用失败");
        }
        const result = data.result || "";
        document.body.dataset.polishPhase = "received";
        document.body.dataset.polishResultLength = String(result.length);
        polishResultCacheByKey.set(cacheKey, result);
        const liveItem = selectedItem();
        const liveResultInput = document.getElementById("resultInput") || resultInput;
        const liveMatches = liveItem?.key === item.key && polishCacheKey(liveItem) === cacheKey;
        if (liveResultInput && liveMatches) {
          liveResultInput.value = result;
          liveResultInput.dispatchEvent(new Event("input", { bubbles: true }));
          revealPolishResult();
        } else {
          resultInput.value = result;
          resultInput.dispatchEvent(new Event("input", { bubbles: true }));
        }
        revealPolishResult();
        document.body.dataset.polishPhase = "rendered";
        setPolishStatus("已生成润色结果，可以直接复制。", "ok");
        toast("润色完成");
      } catch (error) {
        document.body.dataset.polishPhase = "error";
        document.body.dataset.polishError = error.message || String(error);
        setPolishStatus(error.message || "润色失败，请检查本地服务。", "error");
      } finally {
        const liveButton = document.getElementById("polishBtn") || button;
        setPolishLoading(false);
        polishBusy = false;
        const disabled = !canPolishItem(selectedItem() || item);
        liveButton.disabled = disabled;
        liveButton.classList.toggle("disabled", disabled);
        liveButton.setAttribute("aria-disabled", disabled ? "true" : "false");
        liveButton.tabIndex = disabled ? -1 : 0;
        liveButton.textContent = item.hasQa ? "开始润色" : "生成建议回复";
      }
    }

    function init() {
      window.__tanyuInitState = { phase: "rendering", at: new Date().toISOString(), rows: items.length };
      bindPolishColumnScroll();
      el.generatedAt.textContent = "生成时间：" + dataset.generatedAt;
      updateDashboardStats();
      renderTypeFilterOptions();
      syncSearchClearButton();

      const noteSearchInteraction = () => {
        searchFocused = true;
        searchTouched = true;
        searchLastUserInputAt = Date.now();
      };
      el.searchInput.addEventListener("focus", () => {
        searchFocused = true;
        syncSearchClearButton();
        startSearchAutofillGuard();
      });
      el.searchInput.addEventListener("pointerdown", () => {
        noteSearchInteraction();
        startSearchAutofillGuard();
      });
      el.searchInput.addEventListener("beforeinput", () => {
        noteSearchInteraction();
      });
      el.searchInput.addEventListener("keydown", () => {
        noteSearchInteraction();
      });
      el.searchInput.addEventListener("paste", () => {
        noteSearchInteraction();
      });
      el.searchInput.addEventListener("input", (event) => {
        const nextSearchValue = el.searchInput.value;
        const inputType = event.inputType || "";
        const browserInsertedLoginName = isLoginAutofillSearchValue(nextSearchValue) &&
          !lastSearchValue &&
          (inputType === "" || inputType === "insertReplacementText" || inputType === "insertFromAutoFill");
        if (browserInsertedLoginName && clearBrowserAutofillSearch({ allowFocused: true })) {
          scheduleFilters();
          return;
        }
        syncSearchClearButton();
        if (nextSearchValue === lastSearchValue) return;
        lastSearchValue = nextSearchValue;
        scheduleFilters();
      });
      el.searchInput.addEventListener("compositionend", () => {
        noteSearchInteraction();
        const nextSearchValue = el.searchInput.value;
        syncSearchClearButton();
        if (nextSearchValue === lastSearchValue) return;
        lastSearchValue = nextSearchValue;
        scheduleFilters();
      });
      el.clearSearchBtn.addEventListener("click", () => {
        clearSearchInput();
        el.searchInput.focus();
      });
      el.typeFilter.addEventListener("change", applyFilters);
      el.qaFilter.addEventListener("change", applyFilters);
      el.openFilter.addEventListener("change", applyFilters);
      el.trustFilter.addEventListener("change", applyFilters);
      el.resetBtn.addEventListener("click", resetFilters);
      el.openRealtimeBtn.addEventListener("click", openRealtimeModal);
      el.openManualReconcileBtn.addEventListener("click", openManualReconcileModal);
      el.closeRealtimeBtn.addEventListener("click", closeRealtimeModal);
      el.closeManualReconcileBtn.addEventListener("click", closeManualReconcileModal);
      el.syncToggleBtn.addEventListener("click", toggleRealtimeSync);
      if (el.syncReconcileBtn) el.syncReconcileBtn.addEventListener("click", reconcileRealtimeDelete);
      el.manualReconcileToggleBtn.addEventListener("click", toggleManualReconcile);
      if (el.syncLogActionTabs) el.syncLogActionTabs.addEventListener("click", (event) => {
        const button = event.target?.closest?.("[data-action]");
        if (!button) return;
        setSyncPanelLogAction("realtime", button.dataset.action || "");
      });
      if (el.syncLogPlatformFilter) el.syncLogPlatformFilter.addEventListener("change", (event) => {
        setSyncPanelPlatform("realtime", event.target.value);
      });
      if (el.syncLogsPrevBtn) el.syncLogsPrevBtn.addEventListener("click", () => changeSyncPanelPage("realtime", -1));
      if (el.syncLogsNextBtn) el.syncLogsNextBtn.addEventListener("click", () => changeSyncPanelPage("realtime", 1));
      if (el.exportSyncLogsBtn) el.exportSyncLogsBtn.addEventListener("click", () => exportSyncPanelLogs("realtime"));
      if (el.syncLogList) el.syncLogList.addEventListener("click", (event) => {
        const card = event.target?.closest?.(".manualLogCard");
        if (!card) return;
        const type = card.dataset.type || "";
        if (type === "deleted") {
          toast("这条知识卡片已删除，主列表中不可定位");
          return;
        }
        focusKnowledgeCard(card.dataset.platformId || "", card.dataset.cardId || "");
      });
      if (el.manualReconcileTabs) el.manualReconcileTabs.addEventListener("click", (event) => {
        const button = event.target?.closest?.("[data-action]");
        if (!button) return;
        setSyncPanelLogAction("manual", button.dataset.action || "");
      });
      if (el.manualLogPlatformFilter) el.manualLogPlatformFilter.addEventListener("change", (event) => {
        setSyncPanelPlatform("manual", event.target.value);
      });
      if (el.manualLogsPrevBtn) el.manualLogsPrevBtn.addEventListener("click", () => changeSyncPanelPage("manual", -1));
      if (el.manualLogsNextBtn) el.manualLogsNextBtn.addEventListener("click", () => changeSyncPanelPage("manual", 1));
      if (el.exportManualLogsBtn) el.exportManualLogsBtn.addEventListener("click", () => exportSyncPanelLogs("manual"));
      if (el.manualReconcileLogList) el.manualReconcileLogList.addEventListener("click", (event) => {
        const card = event.target?.closest?.(".manualLogCard");
        if (!card) return;
        const type = card.dataset.type || "";
        if (type === "deleted") {
          toast("这条知识卡片已删除，主列表中不可定位");
          return;
        }
        focusKnowledgeCard(card.dataset.platformId || "", card.dataset.cardId || "");
      });
      document.getElementById("openScrapeBtn").addEventListener("click", openScrapeModal);
      document.getElementById("adminPanelBtn").addEventListener("click", openAdminModal);
      document.getElementById("adminUsersTableBody").addEventListener("change", function(event) {
        var cb = event.target;
        if (cb.type === "checkbox" && cb.closest(".permCell")) {
          var cell = cb.closest(".permCell");
          var userId = cell.getAttribute("data-perm-user");
          if (userId) updateUserPermissions(userId);
        }
      });
      document.getElementById("logoutBtn").addEventListener("click", logout);
      document.getElementById("closeAdminBtn").addEventListener("click", closeAdminModal);
      document.getElementById("openAdminUsersWindowBtn").addEventListener("click", openAdminUsersModal);
      document.getElementById("openRegisterWindowBtn").addEventListener("click", openRegisterModal);
      document.getElementById("openLogsWindowBtn").addEventListener("click", openLogsModal);
      document.getElementById("closeAdminUsersBtn").addEventListener("click", closeAdminUsersModal);
      document.getElementById("closeRegisterBtn").addEventListener("click", closeRegisterModal);
      document.getElementById("closeLogsBtn").addEventListener("click", closeLogsModal);
      document.getElementById("closeConditionBtn").addEventListener("click", closeConditionModal);
      document.getElementById("registerUserBtn").addEventListener("click", registerUser);
      document.getElementById("registerRole").addEventListener("change", function() {
        var isAdmin = this.value === "admin";
        var field = document.getElementById("registerPermsField");
        if (field) field.style.display = isAdmin ? "none" : "";
      });
      var selectAll = document.getElementById("registerSelectAllPerms");
      var clearAll = document.getElementById("registerClearPerms");
      if (selectAll) selectAll.addEventListener("click", function() {
        var cbs = document.querySelectorAll("#registerPermsGroup input[type=checkbox]");
        cbs.forEach(function(cb) { cb.checked = true; });
      });
      if (clearAll) clearAll.addEventListener("click", function() {
        var cbs = document.querySelectorAll("#registerPermsGroup input[type=checkbox]");
        cbs.forEach(function(cb) { cb.checked = false; });
      });
      document.getElementById("clearRegisterBtn").addEventListener("click", clearRegisterForm);
      document.getElementById("refreshUsersBtn").addEventListener("click", () => loadAdminUsers());
      document.getElementById("refreshLogsBtn").addEventListener("click", () => loadOperationLogs(operationLogPage));
      document.getElementById("adminUserSearchInput").addEventListener("input", renderAdminUsers);
      document.getElementById("operationLogActionTabs").addEventListener("click", (event) => {
        const button = event.target?.closest?.(".logActionTab");
        if (!button) return;
        setOperationLogAction(button.dataset.action || "");
      });
      document.getElementById("operationLogPlatformFilter").addEventListener("change", (event) => {
        setOperationLogPlatform(event.target.value);
      });
      document.getElementById("operationLogUserFilter").addEventListener("change", () => {
        operationLogPage = 1;
        loadOperationLogs(1);
      });
      document.getElementById("exportLogsBtn").addEventListener("click", exportOperationLogs);
      document.getElementById("logsPrevBtn").addEventListener("click", () => changeOperationLogPage(-1));
      document.getElementById("logsNextBtn").addEventListener("click", () => changeOperationLogPage(1));
      document.getElementById("closeScrapeBtn").addEventListener("click", closeScrapeModal);
      document.getElementById("scrapeModal").addEventListener("click", (event) => {
        if (event.target.id === "scrapeModal") closeScrapeModal();
      });
      document.getElementById("realtimeModal").addEventListener("click", (event) => {
        if (event.target.id === "realtimeModal") closeRealtimeModal();
      });
      document.getElementById("manualReconcileModal").addEventListener("click", (event) => {
        if (event.target.id === "manualReconcileModal") closeManualReconcileModal();
      });
      document.getElementById("adminModal").addEventListener("click", (event) => {
        if (event.target.id === "adminModal") closeAdminModal();
      });
      document.getElementById("adminUsersModal").addEventListener("click", (event) => {
        if (event.target.id === "adminUsersModal") closeAdminUsersModal();
      });
      document.getElementById("adminRegisterModal").addEventListener("click", (event) => {
        if (event.target.id === "adminRegisterModal") closeRegisterModal();
      });
      document.getElementById("adminLogsModal").addEventListener("click", (event) => {
        if (event.target.id === "adminLogsModal") closeLogsModal();
      });
      document.getElementById("conditionModal").addEventListener("click", (event) => {
        if (event.target.id === "conditionModal") closeConditionModal();
      });
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        if (!document.getElementById("conditionModal").hidden) return closeConditionModal();
        if (!document.getElementById("manualReconcileModal").hidden) return closeManualReconcileModal();
        if (!document.getElementById("realtimeModal").hidden) return closeRealtimeModal();
        if (!document.getElementById("scrapeModal").hidden) return closeScrapeModal();
        if (!document.getElementById("adminUsersModal").hidden) return closeAdminUsersModal();
        if (!document.getElementById("adminRegisterModal").hidden) return closeRegisterModal();
        if (!document.getElementById("adminLogsModal").hidden) return closeLogsModal();
        if (!document.getElementById("adminModal").hidden) closeAdminModal();
      });
      document.addEventListener("click", (event) => {
        if (!event.target?.closest?.('[data-action="polish"]')) return;
        event.preventDefault();
        window.__tanyuPolishAction?.();
      }, true);
      el.detailBody.addEventListener("click", (event) => {
        const button = event.target?.closest?.(".conditionMoreBtn");
        if (!button) return;
        event.preventDefault();
        openConditionModal(Number(button.dataset.conditionIndex));
      });
      document.getElementById("scrapeStartBtn").addEventListener("click", startScrape);
      document.getElementById("scrapeMultiStartBtn").addEventListener("click", startMultiPresetScrape);
      document.getElementById("scrapeMultiCancelBtn").addEventListener("click", cancelMultiScrape);
      document.getElementById("scrapePresetStartBtn").addEventListener("click", startPresetScrape);
      document.getElementById("scrapeMultiScheduleStartBtn").addEventListener("click", () => updateScrapeSchedule(true, "multi"));
      document.getElementById("scrapeScheduleStartBtn").addEventListener("click", () => updateScrapeSchedule(true, "single"));
      document.getElementById("scrapeScheduleStopBtn").addEventListener("click", () => updateScrapeSchedule(false));
      document.getElementById("scrapeCancelBtn").addEventListener("click", cancelScrape);
      el.jumpSelect.addEventListener("change", () => {
        selectedKey = el.jumpSelect.value;
        renderSelection(true);
      });
      el.prevTaskPageBtn.addEventListener("click", () => setTaskPage(currentPage - 1));
      el.nextTaskPageBtn.addEventListener("click", () => setTaskPage(currentPage + 1));
      el.taskPageInput.addEventListener("change", commitTaskPageInput);
      el.taskPageInput.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        commitTaskPageInput();
      });
      el.taskList.addEventListener("scroll", () => {
        if (suppressTaskListScroll) return;
        if (listRenderFrame) return;
        listRenderFrame = requestAnimationFrame(() => {
          listRenderFrame = 0;
          renderTaskList(false);
        });
      });

      renderPlatforms();
      applyFilters();
      loadCurrentUser().then(() => {
        loadRealtimeBacklog();
        refreshManualReconcileStatus();
        connectRealtimeEvents();
        if (isAdminUser()) {
          refreshRealtimeSyncStatus();
          startRealtimeClock();
          startManualReconcileClock();
        }
      });
      refreshScrapeStatus();
      refreshScrapeSchedule();
      window.__tanyuInitState = { phase: "ready", at: new Date().toISOString(), rows: items.length };
    }

    function focusKnowledgeCard(platformId, cardId) {
      const item = itemMapByIdentity.get(realtimeIdentity(platformId, cardId));
      if (!item) {
        toast("这张知识卡片当前不在列表中，可能已删除或没有权限查看");
        return false;
      }
      activePlatform = item.platformId || "all";
      clearSearchInput({ schedule: false });
      searchTouched = false;
      searchFocused = false;
      el.typeFilter.value = "all";
      el.qaFilter.value = "all";
      el.openFilter.value = "all";
      el.trustFilter.value = "all";
      selectedKey = item.key;
      const source = activePlatform === "all" ? items : (itemsByPlatform.get(activePlatform) || []);
      const index = source.findIndex((candidate) => candidate.key === item.key);
      currentPage = index >= 0 ? Math.floor(index / taskPageSize) + 1 : 1;
      renderPlatforms();
      applyFilters({ resetScroll: false, preserveSelection: true, scrollActive: true });
      toast("已定位到：" + (item.platformLabel || "-") + " P" + item.platformNo);
      return true;
    }

    function resetFilters() {
      activePlatform = "all";
      currentPage = 1;
      clearSearchInput({ schedule: false });
      searchTouched = false;
      searchFocused = false;
      el.typeFilter.value = "all";
      el.qaFilter.value = "all";
      el.openFilter.value = "all";
      el.trustFilter.value = "all";
      selectedKey = items[0]?.key || null;
      renderPlatforms();
      applyFilters();
    }

    function visiblePlatforms() {
      if (!currentUser || currentUser.role === "admin") return platforms;
      var perms = Array.isArray(currentUser.permissions) ? currentUser.permissions.map(String) : [];
      if (!perms.length) return [];
      return platforms.filter(function(p) { return perms.includes(String(p.platformId)); });
    }

    function renderPlatforms() {
      const criteria = currentFilterCriteria();
      const stats = platformFilterStats(criteria);
      const buttons = [
        '<button class="platformButton' + (activePlatform === "all" ? " active" : "") + '" data-platform="all" type="button">' +
          '<b>全部平台</b><span>' + number(stats.all.knowledgeCount) + ' 张知识卡片，' + number(stats.all.noQaCardCount) + ' 张未写 QA</span></button>',
        ...visiblePlatforms().map((platform) => {
          const active = activePlatform === platform.platformId ? " active" : "";
          const platformStats = stats.byPlatform.get(platform.platformId) || { knowledgeCount: 0, noQaCardCount: 0 };
          return '<button class="platformButton' + active + '" data-platform="' + escapeHtml(platform.platformId) + '" type="button">' +
            '<b>' + escapeHtml(platform.platformLabel) + '</b>' +
            '<span>' + number(platformStats.knowledgeCount) + ' 张知识卡片，' + number(platformStats.noQaCardCount) + ' 张未写 QA</span>' +
          '</button>';
        }),
      ];
      el.platforms.innerHTML = buttons.join("");
      el.platforms.querySelectorAll(".platformButton").forEach((button) => {
        button.addEventListener("click", () => {
          activePlatform = button.dataset.platform;
          clearBrowserAutofillSearch();
          applyFilters();
          startSearchAutofillGuard(1200);
        });
      });
    }

    function selectFilterValue(select, fallback = "all") {
        const values = new Set(Array.from(select.options || []).map((option) => option.value));
        if (values.has(select.value)) return select.value;
        select.value = fallback;
        return fallback;
    }

    function currentFilterCriteria() {
      return {
        query: el.searchInput.value.trim().toLowerCase(),
        type: selectFilterValue(el.typeFilter),
        qaState: selectFilterValue(el.qaFilter),
        open: selectFilterValue(el.openFilter),
        trust: selectFilterValue(el.trustFilter),
      };
    }

    function hasActiveFilters(criteria) {
      return Boolean(criteria.query) ||
        criteria.type !== "all" ||
        criteria.qaState !== "all" ||
        criteria.open !== "all" ||
        criteria.trust !== "all";
    }

    function itemMatchesCriteria(item, criteria) {
      if (criteria.query && !itemSearchText(item).includes(criteria.query)) return false;
      if (criteria.type !== "all" && item.cardType !== criteria.type) return false;
      if (criteria.qaState === "has" && !item.hasQa) return false;
      if (criteria.qaState === "missing" && item.hasQa) return false;
      if (criteria.open === "open" && !item.ifOpen) return false;
      if (criteria.open === "closed" && item.ifOpen) return false;
      if (criteria.trust === "trusted" && !item.ifBelievable) return false;
      if (criteria.trust === "untrusted" && item.ifBelievable) return false;
      return true;
    }

    function filteredItemsFor(source, criteria) {
      if (!hasActiveFilters(criteria)) return source;
      const results = source.filter((item) => itemMatchesCriteria(item, criteria));
      return criteria.query ? sortSearchResults(results, criteria.query) : results;
    }

    function platformFilterStats(criteria) {
      const byPlatform = new Map(platforms.map((platform) => [
        platform.platformId,
        { knowledgeCount: 0, noQaCardCount: 0 },
      ]));
      const all = { knowledgeCount: 0, noQaCardCount: 0 };
      for (const item of items) {
        if (!itemMatchesCriteria(item, criteria)) continue;
        all.knowledgeCount += 1;
        if (!item.hasQa) all.noQaCardCount += 1;
        const stat = byPlatform.get(item.platformId);
        if (!stat) continue;
        stat.knowledgeCount += 1;
        if (!item.hasQa) stat.noQaCardCount += 1;
      }
      return { all, byPlatform };
    }

    function applyFilters(options = {}) {
      const resetScroll = options.resetScroll !== false;
      const preserveSelection = options.preserveSelection === true;
      const preservedKey = preserveSelection ? String(selectedKey || "") : "";
      const scrollActive = Object.prototype.hasOwnProperty.call(options, "scrollActive")
        ? Boolean(options.scrollActive)
        : resetScroll;
      clearUnexpectedSearchAutofill();
      const criteria = currentFilterCriteria();
      const source = activePlatform === "all" ? items : (itemsByPlatform.get(activePlatform) || []);

      filtered = filteredItemsFor(source, criteria);
      if (resetScroll) currentPage = 1;
      else if (preservedKey) {
        const selectedIndex = filtered.findIndex((item) => String(item.key) === preservedKey);
        if (selectedIndex >= 0) currentPage = Math.floor(selectedIndex / taskPageSize) + 1;
      }
      currentPage = clampTaskPage(currentPage);

      if (!filtered.length && source.length && !hasActiveFilters(criteria)) {
        filtered = source;
      }

      renderPlatforms();
      const pageItems = currentTaskPageItems();
      if (!pageItems.some((item) => item.key === selectedKey)) {
        const preservedItem = preservedKey && filtered.some((item) => String(item.key) === preservedKey);
        selectedKey = preservedItem ? preservedKey : (pageItems[0]?.key || null);
      }
      if (resetScroll) el.taskList.scrollTop = 0;
      renderTaskPager();
      renderJumpSelect();
      renderSelection(scrollActive);
    }

    function renderSelection(scrollActive) {
      renderTaskList(scrollActive);
      syncJumpSelect();
      renderDetail();
    }

    function taskTotalPages() {
      return Math.max(1, Math.ceil(filtered.length / taskPageSize));
    }

    function clampTaskPage(page = currentPage) {
      const totalPages = taskTotalPages();
      const next = Number(page);
      if (!Number.isFinite(next)) return 1;
      return Math.min(totalPages, Math.max(1, Math.trunc(next)));
    }

    function currentTaskPageItems() {
      const start = (currentPage - 1) * taskPageSize;
      return filtered.slice(start, start + taskPageSize);
    }

    function renderTaskPager() {
      const totalPages = taskTotalPages();
      currentPage = clampTaskPage(currentPage);
      el.taskPageInfo.textContent = "第 " + number(currentPage) + " / " + number(totalPages) + " 页";
      el.taskPageInput.value = String(currentPage);
      el.taskPageInput.max = String(totalPages);
      const noResults = !filtered.length;
      el.taskPageInput.disabled = noResults;
      el.prevTaskPageBtn.disabled = noResults || currentPage <= 1;
      el.nextTaskPageBtn.disabled = noResults || currentPage >= totalPages;
    }

    function setTaskPage(page) {
      const nextPage = clampTaskPage(page);
      if (nextPage === currentPage) {
        renderTaskPager();
        return;
      }
      currentPage = nextPage;
      const pageItems = currentTaskPageItems();
      selectedKey = pageItems[0]?.key || null;
      taskSpacer = null;
      taskRowsLayer = null;
      el.taskList.scrollTop = 0;
      renderTaskPager();
      renderJumpSelect();
      renderSelection(true);
    }

    function commitTaskPageInput() {
      setTaskPage(el.taskPageInput.value);
    }

    function syncJumpSelect() {
      if (!el.jumpSelect.disabled && el.jumpSelect.value !== selectedKey) {
        el.jumpSelect.value = selectedKey;
      }
    }

    function renderJumpSelect() {
      const pageItems = currentTaskPageItems();
      if (!pageItems.length) {
        el.jumpSelect.innerHTML = '<option>无匹配任务</option>';
        el.jumpSelect.disabled = true;
        return;
      }
      el.jumpSelect.disabled = false;
      const pageStart = (currentPage - 1) * taskPageSize;
      el.jumpSelect.innerHTML = pageItems.map((item, pageIndex) => {
        const title = item.cardTitle || "未命名卡片";
        return '<option value="' + escapeHtml(item.key) + '">' +
          number(pageStart + pageIndex + 1) + '. ' + escapeHtml(item.platformLabel) + ' P' + item.platformNo + ' - ' + escapeHtml(title) +
        '</option>';
      }).join("");
      el.jumpSelect.value = selectedKey;
    }

    function ensureTaskListShell(virtualHeight) {
      if (!taskSpacer || taskSpacer.parentNode !== el.taskList || !taskRowsLayer) {
        el.taskList.innerHTML = "";
        taskSpacer = document.createElement("div");
        taskSpacer.className = "taskSpacer";
        taskRowsLayer = document.createElement("div");
        taskRowsLayer.className = "taskRowsLayer";
        taskSpacer.appendChild(taskRowsLayer);
        el.taskList.appendChild(taskSpacer);
      }
      const nextHeight = virtualHeight + "px";
      if (taskSpacer.style.height !== nextHeight) {
        taskSpacer.style.height = nextHeight;
      }
      return taskRowsLayer;
    }

    function renderTaskList(scrollActive) {
      const pageItems = currentTaskPageItems();
      renderTaskPager();
      el.resultCount.textContent = number(filtered.length) + " 张 · 本页 " + number(pageItems.length) + " 张";
      if (!pageItems.length) {
        taskSpacer = null;
        taskRowsLayer = null;
        el.taskList.innerHTML = '<div class="empty">没有匹配任务</div>';
        return;
      }

      const viewportHeight = el.taskList.clientHeight || 640;
      const totalHeight = Math.max(rowHeight, pageItems.length * rowHeight);
      const virtualHeight = Math.min(totalHeight, maxVirtualListHeight);
      const scrollableLogical = Math.max(1, totalHeight - viewportHeight);
      const scrollableVirtual = Math.max(1, virtualHeight - viewportHeight);
      const scrollScale = scrollableLogical / scrollableVirtual;
      const logicalTopFromScroll = () => (el.taskList.scrollTop || 0) * scrollScale;
      let visualTop = el.taskList.scrollTop || 0;
      let logicalTop = logicalTopFromScroll();
      let start = Math.max(0, Math.floor(logicalTop / rowHeight) - overscan);
      let end = Math.min(pageItems.length, Math.ceil((logicalTop + viewportHeight) / rowHeight) + overscan);

      if (scrollActive) {
        const activeIndex = pageItems.findIndex((item) => item.key === selectedKey);
        if (activeIndex >= 0) {
          const minVisible = Math.floor(logicalTop / rowHeight);
          const maxVisible = Math.floor((logicalTop + viewportHeight - rowHeight) / rowHeight);
          if (activeIndex < minVisible || activeIndex > maxVisible) {
            const desiredLogicalTop = Math.max(
              0,
              activeIndex * rowHeight - Math.floor((viewportHeight - rowHeight) / 2),
            );
            el.taskList.scrollTop = Math.min(scrollableVirtual, desiredLogicalTop / scrollScale);
            visualTop = el.taskList.scrollTop || 0;
            logicalTop = logicalTopFromScroll();
            start = Math.max(0, Math.floor(logicalTop / rowHeight) - overscan);
            end = Math.min(pageItems.length, Math.ceil((logicalTop + viewportHeight) / rowHeight) + overscan);
          }
        }
      }

      end = Math.min(pageItems.length, end);
      const visible = pageItems.slice(start, end);
      const rowsLayer = ensureTaskListShell(virtualHeight);
      rowsLayer.innerHTML = visible.map((item, visibleIndex) => {
        const absoluteIndex = start + visibleIndex;
        const rowTop = visualTop + (absoluteIndex * rowHeight - logicalTop);
        const active = item.key === selectedKey ? " active" : "";
        const title = item.cardTitle || "未命名卡片";
        const labels = ensureLabels(item).slice(0, 2);
        const liveBadge = liveChangeBadge(item);
        const qaBadge = item.hasQa
          ? '<span class="badge green">已写 QA ' + number(item.qaCount) + '</span>'
          : '<span class="badge red">未写 QA</span>';
        const previewLabel = item.hasQa ? "Q" : "推断意图";
        const answerLabel = item.hasQa ? "A" : "原文摘要";
        const answerPreview = item.hasQa ? item.a : item.preview;
        return '<button class="taskRow' + active + '" style="transform:translateY(' + rowTop + 'px)" data-key="' + escapeHtml(item.key) + '" type="button">' +
          '<div class="taskTop"><span class="taskNo">P' + item.platformNo + '</span><span class="taskTitle">' + escapeHtml(title) + '</span></div>' +
          '<div class="badges">' +
            liveBadge +
            '<span class="badge blue">' + escapeHtml(item.platformLabel) + '</span>' +
            '<span class="badge blue">' + escapeHtml(typeLabels[item.cardType] || item.cardType || "-") + '</span>' +
            qaBadge +
            '<span class="badge ' + (item.ifOpen ? "green" : "red") + '">' + (item.ifOpen ? "启用" : "未启用") + '</span>' +
            '<span class="badge ' + (item.ifBelievable ? "green" : "amber") + '">' + (item.ifBelievable ? "可信" : "非可信") + '</span>' +
            labels.map((label) => '<span class="badge amber">' + escapeHtml(label) + '</span>').join("") +
          '</div>' +
          '<div class="preview">' + previewLabel + '：' + escapeHtml(short(item.q, 120)) + '</div>' +
          '<div class="preview">' + answerLabel + '：' + escapeHtml(short(answerPreview, 120)) + '</div>' +
        '</button>';
      }).join("");

      if (Math.abs((el.taskList.scrollTop || 0) - visualTop) > 1) {
        suppressTaskListScroll = true;
        el.taskList.scrollTop = visualTop;
        requestAnimationFrame(() => {
          suppressTaskListScroll = false;
        });
      }

      rowsLayer.querySelectorAll(".taskRow").forEach((row) => {
        row.addEventListener("click", () => {
          selectedKey = row.dataset.key;
          renderSelection(false);
        });
      });
    }

    function renderQaPairs(item) {
      const pairs = item.qaPairs || [];
      if (!pairs.length) {
        return '<div class="section">' +
          '<div class="sectionHeader"><h3>Q/A 片段</h3></div>' +
          '<pre class="textBlock">这个知识卡片没有按 Q/A 格式编写。</pre>' +
        '</div>';
      }
      return '<div class="section">' +
        '<div class="sectionHeader"><h3>Q/A 片段（' + number(pairs.length) + '）</h3></div>' +
        '<div class="pairList">' + pairs.map((pair, index) =>
          '<div class="pairCard">' +
            '<div class="pairCardHeader"><b>Q/A ' + (index + 1) + '</b><span>片段ID：' + escapeHtml(pair.chunkId || "-") + '</span></div>' +
            '<pre class="textBlock">Q：' + escapeHtml(pair.q || "-") + '\\n\\nA：' + escapeHtml(pair.a || "-") + '</pre>' +
          '</div>'
        ).join("") + '</div>' +
      '</div>';
    }

    function renderNonQaChunks(item) {
      const chunks = (item.nonQaChunks && item.nonQaChunks.length)
        ? item.nonQaChunks
        : (item.nonQaCount > 0 && item.preview ? [{ chunkNo: 1, chunkId: "", rawContent: item.preview }] : []);
      if (!chunks.length) return "";
      return '<div class="section">' +
        '<div class="sectionHeader"><h3>未写 QA 原文摘要（' + number(item.nonQaCount) + '）</h3></div>' +
        '<div class="pairList">' + chunks.map((chunk, index) =>
          '<div class="pairCard">' +
            '<div class="pairCardHeader"><b>原文 ' + (index + 1) + '</b><span>片段ID：' + escapeHtml(chunk.chunkId || "-") + '</span></div>' +
            '<pre class="textBlock">' + escapeHtml(chunk.rawContent || "-") + '</pre>' +
          '</div>'
        ).join("") +
        (item.nonQaCount > chunks.length
          ? '<div class="polishHint">此知识卡片还有 ' + number(item.nonQaCount - chunks.length) + ' 个未写 QA 片段未展开，已保留摘要用于定位。</div>'
          : "") +
        '</div>' +
      '</div>';
    }

    const conditionScopeLabels = {
      in: "包含条件",
      ex: "排除条件",
      pc: "商品条件匹配",
      time: "生效时间",
      cycle: "循环时效",
      order: "订单状态限制",
    };

    const conditionTypeLabels = {
      spu: "指定商品",
      group: "指定商品分组",
      rule: "限定条件",
      seller: "客服组",
      shop: "指定店铺",
      platform: "指定平台",
      product: "商品条件匹配",
      time: "生效时间",
      cycle: "循环时效",
      order: "订单状态",
    };

    function closeConditionModal() {
      el.conditionModal.hidden = true;
      el.conditionModalText.textContent = "";
      el.conditionModalMeta.innerHTML = "";
    }

    function openConditionModal(conditionIndex) {
      const item = selectedItem();
      const row = item?.conditionRows?.[conditionIndex];
      if (!row) return;
      const scopeLabel = conditionScopeLabels[row.scope] || row.scope || "-";
      const typeLabel = conditionTypeLabels[row.type] || row.type || "-";
      const fullText = String(row.fullText || row.text || "-").trim() || "-";
      el.conditionModalTitle.textContent = scopeLabel + " · " + typeLabel;
      el.conditionModalMeta.innerHTML =
        '<span>知识卡片：' + escapeHtml(item.cardTitle || "未命名卡片") + '</span>' +
        '<span>平台：' + escapeHtml(item.platformLabel || "-") + '</span>' +
        '<span>数量：' + number(row.count) + '</span>';
      el.conditionModalText.textContent = fullText;
      el.conditionModal.hidden = false;
      el.conditionModalText.scrollTop = 0;
    }

    function renderConditionRows(item) {
      const rows = item.conditionRows || [];
      if (!rows.length) {
        return '<div class="section">' +
          '<div class="sectionHeader"><h3>适用范围</h3></div>' +
          '<pre class="textBlock">未设置指定范围或排除范围，默认按当前知识类型适用。</pre>' +
        '</div>';
      }

      const groups = new Map();
      const indexedRows = rows.map((row, index) => ({ ...row, conditionIndex: index }));
      for (const row of indexedRows) {
        if (!groups.has(row.scope)) groups.set(row.scope, []);
        groups.get(row.scope).push(row);
      }

      const order = ["in", "ex", "pc", "time", "cycle", "order"];
      const groupHtml = order
        .filter((scope) => groups.has(scope))
        .map((scope) => {
          const list = groups.get(scope);
          return '<div class="conditionGroup">' +
            '<div class="conditionScope">' + escapeHtml(conditionScopeLabels[scope] || scope) + '</div>' +
            '<div class="conditionItems">' + list.map((row) => {
              const fullText = String(row.fullText || row.text || "").trim();
              const summary = String(row.text || fullText || "-").trim();
              const canExpand = fullText && fullText !== summary;
              return '<div class="conditionItem">' +
                '<b>' + escapeHtml(conditionTypeLabels[row.type] || row.type) + '（' + number(row.count) + '）</b>' +
                '<div class="conditionTextWrap">' +
                  '<span class="conditionSummary">' + escapeHtml(summary || "-") + '</span>' +
                  (canExpand
                    ? '<button class="conditionMoreBtn" type="button" data-condition-index="' + row.conditionIndex + '">查看全部 ' + number(row.count) + ' 个</button>'
                    : "") +
                '</div>' +
              '</div>';
            }).join("") + '</div>' +
          '</div>';
        })
        .join("");

      return '<div class="section">' +
        '<div class="sectionHeader"><h3>适用范围</h3></div>' +
        '<div class="conditionList">' + groupHtml + '</div>' +
      '</div>';
    }

    function renderQaPairSelect(item) {
      const pairs = item.qaPairs || [];
      if (!pairs.length) {
        return '<div class="polishHint">这个知识卡片未写 Q/A，将根据推断意图和原文摘要生成建议回复。</div>';
      }
      return '<label class="field"><span>选择要润色的 Q/A</span><select id="qaPairSelect">' +
        pairs.map((pair, index) =>
          '<option value="' + index + '"' + (index === selectedQaPairIndex(item) ? " selected" : "") + '>Q/A ' + (index + 1) + '：' + escapeHtml(short(pair.q, 42)) + '</option>'
        ).join("") +
      '</select></label>';
    }

    function renderDetail() {
      const item = selectedItem();
      if (!item) {
        el.detailHeader.innerHTML = '<div class="empty">没有可查看的知识卡片</div>';
        el.detailBody.innerHTML = "";
        return;
      }

      const title = item.cardTitle || "未命名卡片";
      const labels = item.labels?.length ? item.labels.join("、") : "-";
      const serviceHint = polishServiceHint();
      const canPolish = canPolishItem(item);
      const configTarget = selectedConfigTarget(item);
      const canConfig = canConfigureItem(item);
      const qaStatusBadge = item.hasQa
        ? '<span class="badge green">已写 QA ' + number(item.qaCount) + '</span>'
        : '<span class="badge red">未写 QA</span>';

      el.detailHeader.innerHTML =
        '<div class="detailTitle">' +
          '<h2>' + escapeHtml(item.platformLabel) + ' P' + item.platformNo + ' ' + escapeHtml(title) + '</h2>' +
          '<div class="detailActions">' +
            '<button id="prevBtn" type="button">上一条</button>' +
            '<button id="nextBtn" type="button">下一条</button>' +
          '</div>' +
        '</div>' +
        '<div class="badges">' +
          '<span class="badge blue">' + escapeHtml(item.platformLabel) + '</span>' +
          '<span class="badge blue">' + escapeHtml(typeLabels[item.cardType] || item.cardType || "-") + '</span>' +
          qaStatusBadge +
          '<span class="badge ' + (item.ifOpen ? "green" : "red") + '">' + (item.ifOpen ? "启用" : "未启用") + '</span>' +
          '<span class="badge ' + (item.ifBelievable ? "green" : "amber") + '">' + (item.ifBelievable ? "可信" : "非可信") + '</span>' +
        '</div>';

      el.detailBody.innerHTML =
        '<div class="contextColumn">' +
          '<div class="section"><div class="sectionHeader"><h3>任务信息</h3></div>' +
            '<div class="metaGrid">' +
              '<span>平台内编号：' + item.platformNo + '</span>' +
              '<span>全局编号：' + item.globalNo + '</span>' +
              '<span>知识ID：' + escapeHtml(item.cardId) + '</span>' +
              '<span>片段数量：' + number(item.chunkCount) + '</span>' +
              '<span>Q/A 数量：' + number(item.qaCount) + '</span>' +
              '<span>未写 QA 片段：' + number(item.nonQaCount) + '</span>' +
              '<span>更新时间：' + escapeHtml(item.lastUpdatedAt || "-") + '</span>' +
              '<span>标签：' + escapeHtml(labels) + '</span>' +
            '</div>' +
          '</div>' +
          renderConditionRows(item) +
          '<div class="section"><div class="sectionHeader"><h3>' + (item.hasQa ? "首条 Q 买家咨询意图" : "推断买家咨询意图") + '</h3></div><pre class="textBlock">' + escapeHtml(item.q || "-") + '</pre></div>' +
          renderQaPairs(item) +
          renderNonQaChunks(item) +
        '</div>' +
        '<div class="polishColumn" tabindex="0">' +
          '<div class="polishInner">' +
            '<div class="polishLoading" id="polishLoading"><span class="polishSpinner"></span><span class="polishLoadingText">正在润色，请稍等...</span></div>' +
            renderQaPairSelect(item) +
            '<div class="polishGrid">' +
              '<div class="field"><span>润色风格</span>' +
                '<input id="styleSelect" type="hidden" value="' + escapeHtml(normalizePolishStyle(selectedPolishStyle)) + '">' +
                '<div class="styleChoiceGrid">' +
                renderPolishStyleOptions() +
                '</div>' +
              '</div>' +
              '<div class="polishHint"><b>当前风格</b><br><span id="styleInstructionPreview">' + escapeHtml(polishStyles[normalizePolishStyle(selectedPolishStyle)]) + '</span><br>' + escapeHtml(serviceHint) + '</div>' +
            '</div>' +
            '<details class="modelConfig">' +
              '<summary>模型配置</summary>' +
              '<div class="modelConfigBody">' +
                '<label class="field"><span>Base URL</span><input id="baseUrlInput" type="url" placeholder="https://api.deepseek.com/v1"></label>' +
                '<label class="field"><span>模型</span><input id="modelInput" type="text" placeholder="deepseek-chat"></label>' +
                '<label class="field"><span>API Key</span>' +
                '<div class="keyWrap"><input id="apiKeyInput" type="password" placeholder="粘贴 Key 后保存" autocomplete="off"><button class="keyEyeBtn" id="keyEyeBtn" type="button" title="显示/隐藏" aria-label="显示/隐藏">&#x1F441;</button></div>' +
              '</label>' +
                '<button id="saveConfigBtn" type="button">保存配置</button>' +
                '<div class="polishHint" id="modelConfigStatus">正在读取模型配置...</div>' +
              '</div>' +
            '</details>' +
            '<div class="textAreaGroup"><label for="briefInput">补充要求</label><textarea id="briefInput">更自然、更清晰，保留商品事实，不夸大承诺；语气亲切但不啰嗦。</textarea></div>' +
            '<div class="polishToolbar">' +
              '<button class="actionButton primary' + (canPolish ? "" : " disabled") + '" id="polishBtn" data-action="polish" type="button"' + (canPolish ? "" : " disabled") + ' tabindex="' + (canPolish ? "0" : "-1") + '" aria-disabled="' + (canPolish ? "false" : "true") + '">' + (item.hasQa ? "开始润色" : "生成建议回复") + '</button>' +
              '<button id="copyResultBtn" type="button">复制润色结果</button>' +
            '</div>' +
            '<div class="polishStatus" id="polishStatus">' + (canPolish ? (item.hasQa ? "选择 Q/A、风格或补充要求后，点击“开始润色”。" : "当前卡片未写 Q/A，可根据推断意图和原文摘要生成建议回复。") : "当前卡片缺少可参考的 A 或原文摘要，暂时无法润色。") + '</div>' +
            '<div class="textAreaGroup"><label for="resultInput">润色结果</label><textarea id="resultInput"></textarea></div>' +
            '<div class="tanyuConfig">' +
              '<div class="tanyuConfigHeader"><span>配置到探域后台</span><button id="refreshTanyuConfigBtn" type="button">检查</button></div>' +
              '<div class="configMeta">' +
                '<span>知识ID：' + escapeHtml(item.cardId || "-") + '</span>' +
                '<span>平台：' + escapeHtml(item.platformLabel || "-") + '</span>' +
                '<span id="configQaMeta">当前片段：' + escapeHtml(configTarget?.label || "-") + '</span>' +
                '<span id="configChunkMeta">片段ID：' + escapeHtml(configTarget?.chunkId || (canConfig ? "后台匹配" : "-")) + '</span>' +
              '</div>' +
              '<div class="polishToolbar">' +
                '<button class="primary" id="applyTanyuConfigBtn" type="button"' + (canConfig ? "" : " disabled") + '>配置到探域后台</button>' +
              '</div>' +
              '<div class="polishStatus" id="tanyuConfigStatus">正在读取配置状态...</div>' +
            '</div>' +
          '</div>' +
        '</div>';

      window.__tanyuPolishAction = () => triggerPolishFromUi(item);
      const polishButton = document.getElementById("polishBtn");
      polishButton.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        triggerPolishFromUi(item);
      });
      document.querySelector(".polishColumn")?.addEventListener("change", (event) => {
        if (event.target?.name !== "polishStyle") return;
        setPolishStyle(event.target.value, { announce: true });
      });
      document.querySelector(".polishColumn")?.addEventListener("click", (event) => {
        const choice = event.target.closest(".styleChoice");
        if (!choice) return;
        setPolishStyle(choice.dataset.style, { announce: true });
      });
      document.getElementById("qaPairSelect")?.addEventListener("change", () => {
        const index = selectedQaPairIndex(item);
        selectedQaIndexByKey.set(item.key, index);
        document.getElementById("resultInput").value = polishResultCacheByKey.get(polishCacheKey(item)) || "";
        updateSelectedQaMeta(item);
        setPolishStatus("已切换到 Q/A " + (index + 1) + "，可继续选择风格后润色。", "ok");
        refreshTanyuConfigStatus(item);
      });
      updatePolishStylePreview();
      const cachedPolishResult = polishResultCacheByKey.get(polishCacheKey(item));
      if (cachedPolishResult) {
        document.getElementById("resultInput").value = cachedPolishResult;
        setPolishStatus("已生成润色结果，可以直接复制。", "ok");
      }
      document.getElementById("saveConfigBtn").addEventListener("click", saveModelConfig);
      var keyEyeBtn = document.getElementById("keyEyeBtn");
      var apiKeyInput = document.getElementById("apiKeyInput");
      if (keyEyeBtn && apiKeyInput) {
        keyEyeBtn.addEventListener("click", function () {
          var isPassword = apiKeyInput.type === "password";
          apiKeyInput.type = isPassword ? "text" : "password";
          keyEyeBtn.innerHTML = isPassword ? "&#x1F440;" : "&#x1F441;";
          keyEyeBtn.title = isPassword ? "隐藏" : "显示";
        });
      }
      refreshModelConfig();
      document.getElementById("refreshTanyuConfigBtn").addEventListener("click", () => refreshTanyuConfigStatus(item));
      document.getElementById("applyTanyuConfigBtn").addEventListener("click", applyTanyuConfig);
      refreshTanyuConfigStatus(item);
      document.getElementById("copyResultBtn").addEventListener("click", () => {
        const result = document.getElementById("resultInput").value.trim();
        if (!result) {
          toast("还没有润色结果");
          return;
        }
        copy(result, "已复制润色结果");
      });
      document.getElementById("prevBtn").addEventListener("click", () => moveSelection(-1));
      document.getElementById("nextBtn").addEventListener("click", () => moveSelection(1));
      bindPolishColumnScroll();
    }

    function moveSelection(delta) {
      if (!filtered.length) return;
      const index = Math.max(0, filtered.findIndex((item) => item.key === selectedKey));
      const nextIndex = Math.min(filtered.length - 1, Math.max(0, index + delta));
      selectedKey = filtered[nextIndex].key;
      renderSelection(true);
    }

    try {
      init();
    } catch (error) {
      window.__tanyuInitState = {
        phase: "failed",
        at: new Date().toISOString(),
        message: error?.message || String(error),
        stack: error?.stack || "",
      };
      console.error(error);
      const message = "页面初始化失败：" + (error?.message || String(error));
      if (el?.detailHeader) el.detailHeader.innerHTML = '<div class="empty">' + escapeHtml(message) + '</div>';
      if (el?.detailBody) el.detailBody.innerHTML = "";
    }
  </script>
</body>
</html>
`;

const outputPath = path.resolve("outputs/tanyu_knowledge_qa_browser.html");
await writeFile(outputPath, html, "utf8");
console.log(outputPath);
