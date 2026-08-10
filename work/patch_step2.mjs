import fs from "node:fs";

const root = "F:/codex/https-agent-tanyuai-com-v2-agent";
const htmlPath = root + "/outputs/tanyu_knowledge_qa_browser.html";
const serverPath = root + "/work/tanyu_polish_server.mjs";
const partsDir = root + "/work/patch_parts";

function readPart(name) {
  return fs.readFileSync(partsDir + "/" + name, "utf8").replace(/\r\n/g, "\n");
}

const newRenderQaPairs = readPart("new_render_qa_pairs.txt");
const newRenderNonQaChunks = readPart("new_render_non_qa_chunks.txt");
const newDefaultBuyerConsult = readPart("new_default_buyer_consult.txt");
const newSelectedChunkTargetValue = readPart("new_selected_chunk_target_value.txt");
const newApplyRealtimeChanges = readPart("new_apply_realtime_changes.txt");
const serverIntentSnippet = readPart("server_intent_snippet.txt");

function fail(label) {
  console.error("PATCH FAIL: " + label);
  process.exit(1);
}

function mustReplace(text, from, to, label) {
  const idx = text.indexOf(from);
  if (idx === -1) fail(label + " (anchor not found): " + JSON.stringify(from.slice(0, 120)));
  return text.slice(0, idx) + to + text.slice(idx + from.length);
}

function replaceBetween(text, start, end, replacement, label) {
  const s = text.indexOf(start);
  if (s === -1) fail(label + " (start not found): " + JSON.stringify(start.slice(0, 120)));
  const e = text.indexOf(end, s + start.length);
  if (e === -1) fail(label + " (end not found): " + JSON.stringify(end.slice(0, 120)));
  const endPos = e + end.length;
  return text.slice(0, s) + replacement + text.slice(endPos);
}

let html = fs.readFileSync(htmlPath, "utf8");

// 1. CSS for clickable chunks
const cssFrom = `    .pairCard {
      overflow: hidden;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: #fff;
    }`;
const cssTo = cssFrom + `

    .pairCard.clickable {
      cursor: pointer;
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }

    .pairCard.clickable:hover,
    .pairCard.clickable:focus-visible {
      border-color: var(--accent, #2563eb);
      box-shadow: 0 0 0 1px var(--accent, #2563eb) inset;
      outline: none;
    }

    .pairCard.clickable.selected {
      border-color: var(--accent, #2563eb);
      box-shadow: 0 0 0 1px var(--accent, #2563eb) inset;
      background: #f4f8ff;
    }

    .pairCard.clickable.loading {
      opacity: 0.6;
      pointer-events: none;
    }`;
html = mustReplace(html, cssFrom, cssTo, "css pairCard");

// 2. renderQaPairs
html = replaceBetween(html,
  "    function renderQaPairs(item) {",
  "    function renderNonQaChunks(item) {",
  newRenderQaPairs.trimEnd() + "\n\n    function renderNonQaChunks(item) {",
  "renderQaPairs");

// 3. renderNonQaChunks
html = replaceBetween(html,
  "    function renderNonQaChunks(item) {",
  "    const conditionScopeLabels = {",
  newRenderNonQaChunks.trimEnd() + "\n\n    const conditionScopeLabels = {",
  "renderNonQaChunks");

// 4. remove row qaBadge declaration
html = replaceBetween(html,
  "        const qaBadge = item.hasQa",
  "        const previewLabel = item.hasQa ? \"Q\" : \"推断意图\";",
  "        const previewLabel = item.hasQa ? \"Q\" : \"推断意图\";",
  "row qaBadge declaration");
html = mustReplace(html, "            qaBadge +\n", "", "row qaBadge usage");

// 5. partial detail header qaStatusBadge declaration
html = replaceBetween(html,
  "        const qaStatusBadge = item.hasQa",
  "        const partialHint = item.detailError || \"正在后台补全适用范围、全部片段和配置状态...\";",
  "        const partialHint = item.detailError || \"正在后台补全适用范围、全部片段和配置状态...\";",
  "partial qaStatusBadge declaration");
html = mustReplace(html, "            qaStatusBadge +\n", "", "partial qaStatusBadge usage");

// 6. full detail header qaStatusBadge declaration
html = replaceBetween(html,
  "      const qaStatusBadge = item.hasQa",
  "      el.detailHeader.innerHTML =",
  "      el.detailHeader.innerHTML =",
  "full qaStatusBadge declaration");
html = mustReplace(html, "          qaStatusBadge +\n", "", "full qaStatusBadge usage");

// 7. platform buttons: only card count
html = mustReplace(html,
  "          '<b>全部平台</b><span>' + number(stats.all.knowledgeCount) + ' 张知识卡片，' + number(stats.all.noQaCardCount) + ' 张未写 QA</span></button>',",
  "          '<b>全部平台</b><span>' + number(stats.all.knowledgeCount) + ' 张知识卡片</span></button>',",
  "platform all button");
html = mustReplace(html,
  "            '<span>' + number(platformStats.knowledgeCount) + ' 张知识卡片，' + number(platformStats.noQaCardCount) + ' 张未写 QA</span>' +",
  "            '<span>' + number(platformStats.knowledgeCount) + ' 张知识卡片</span>' +",
  "platform button");

// 8. multi scrape summary text
html = replaceBetween(html,
  "        const stats = job.stats",
  "        nodes.multiSummary.textContent = stats;",
  "        const stats = job.stats\n" +
  "          ? \"完成：\" + number(job.stats.platformCount || done) + \" 个平台，\" + number(job.stats.cardCount) + \" 张卡片。抓取结果已静默同步到后台，页面不会强制刷新。\"\n" +
  "          : \"全部平台抓取完成，结果已静默同步到后台，页面不会强制刷新。\";\n" +
  "        nodes.multiSummary.textContent = stats;",
  "multi scrape summary");

// 9. applyRealtimeChanges mysql branch: silent update, no list reload
html = replaceBetween(html,
  "      if (mysqlRuntimeEnabled) {\n        const changedRefs = changes.map((change) => {",
  "      let changed = false;",
  newApplyRealtimeChanges.trimEnd() + "\n      let changed = false;",
  "applyRealtimeChanges mysql branch");

// 10. buyerConsultByKey map
html = mustReplace(html,
  "    const chunkTargetValueByKey = new Map();",
  "    const chunkTargetValueByKey = new Map();\n    const buyerConsultByKey = new Map();",
  "buyerConsultByKey map");

// 11. defaultBuyerConsult + helpers
html = replaceBetween(html,
  "    function defaultBuyerConsult(item) {",
  "    function selectedChunkTargetValue(item) {",
  newDefaultBuyerConsult.trimEnd() + "\n\n    function selectedChunkTargetValue(item) {",
  "defaultBuyerConsult");

// 12. selectedChunkTargetValue map-first
html = replaceBetween(html,
  "    function selectedChunkTargetValue(item) {",
  "    function selectedChunkTarget(item) {",
  newSelectedChunkTargetValue.trimEnd() + "\n\n    function selectedChunkTarget(item) {",
  "selectedChunkTargetValue");

// 13. chunkTargetSelect change handler -> selectChunkTarget
html = replaceBetween(html,
  "        if (event.target?.id === \"chunkTargetSelect\") {",
  "      document.querySelector(\".polishColumn\")?.addEventListener(\"click\", (event) => {",
  "        if (event.target?.id === \"chunkTargetSelect\") {\n" +
  "          selectChunkTarget(item, event.target.value);\n" +
  "        }\n" +
  "      document.querySelector(\".polishColumn\")?.addEventListener(\"click\", (event) => {",
  "chunkTargetSelect handler");

// 14. chunk click/keyboard listeners
html = replaceBetween(html,
  "      document.getElementById(\"logicInput\")?.addEventListener(\"input\", () => {",
  "      updatePolishStylePreview();\n      syncGenerateButton(item);",
  "      document.getElementById(\"logicInput\")?.addEventListener(\"input\", () => {\n" +
  "        syncGenerateButton(item);\n" +
  "      });\n" +
  "      const chunkList = el.detailBody.querySelector(\".contextColumn\");\n" +
  "      if (chunkList) {\n" +
  "        chunkList.addEventListener(\"click\", (event) => {\n" +
  "          const card = event.target.closest(\".pairCard[data-chunk-target]\");\n" +
  "          if (!card) return;\n" +
  "          selectChunkTarget(item, card.dataset.chunkTarget);\n" +
  "        });\n" +
  "        chunkList.addEventListener(\"keydown\", (event) => {\n" +
  "          if (event.key !== \"Enter\" && event.key !== \" \") return;\n" +
  "          const card = event.target.closest(\".pairCard[data-chunk-target]\");\n" +
  "          if (!card) return;\n" +
  "          event.preventDefault();\n" +
  "          selectChunkTarget(item, card.dataset.chunkTarget);\n" +
  "        });\n" +
  "      }\n" +
  "      updatePolishStylePreview();\n" +
  "      syncGenerateButton(item);",
  "chunk click listeners");

fs.writeFileSync(htmlPath, html);
console.log("HTML patched OK");

let server = fs.readFileSync(serverPath, "utf8");

// 15. insert intent extraction functions before handle()
server = mustReplace(server,
  "async function handle(req, res) {",
  serverIntentSnippet.trimEnd() + "\n\nasync function handle(req, res) {",
  "intent functions insert");

// 16. add /api/polish/intent route after /api/polish
const polishRoute = `  if (req.method === "POST" && url.pathname === "/api/polish") {
    try {
      const payload = await readJsonBody(req);
      const result = await polish(payload);
      sendJson(res, 200, { ok: true, result, model: config.model });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }`;
server = mustReplace(server, polishRoute, polishRoute + `

  if (req.method === "POST" && url.pathname === "/api/polish/intent") {
    try {
      const payload = await readJsonBody(req);
      const intent = await extractBuyerIntent(payload);
      sendJson(res, 200, { ok: true, intent });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }`, "intent route");

fs.writeFileSync(serverPath, server);
console.log("SERVER patched OK");