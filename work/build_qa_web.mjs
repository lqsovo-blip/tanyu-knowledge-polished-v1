import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

const sourcePath = path.resolve("outputs/tanyu_knowledge_qa_items.json");
const outputPath = path.resolve("outputs/tanyu_knowledge_qa_browser.html");

const source = JSON.parse(await readFile(sourcePath, "utf8"));
const payload = {
  stats: source.stats,
  items: source.items.map((item) => ({
    no: item.no,
    cardTitle: item.cardTitle,
    cardId: item.cardId,
    chunkId: item.chunkId,
    cardType: item.cardType,
    ifOpen: item.ifOpen,
    ifBelievable: item.ifBelievable,
    labels: item.labels || [],
    lastUpdatedAt: item.lastUpdatedAt,
    q: item.q,
    a: item.a,
  })),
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
  <title>探域知识库话术清单</title>
  <style>
    :root {
      color-scheme: light;
      --bg: #f5f7fb;
      --surface: #ffffff;
      --surface-soft: #f8fafc;
      --line: #d9e1ea;
      --line-strong: #bcc8d5;
      --text: #17202a;
      --muted: #5b6674;
      --faint: #8793a2;
      --blue: #1f6feb;
      --blue-soft: #eaf2ff;
      --green: #168a5b;
      --green-soft: #e8f6ef;
      --amber: #9a6500;
      --amber-soft: #fff4d9;
      --red: #b42318;
      --red-soft: #fff0ee;
      --shadow: 0 10px 28px rgba(17, 31, 48, 0.08);
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      min-height: 100vh;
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
      border: 1px solid var(--line-strong);
      background: var(--surface);
      color: var(--text);
      cursor: pointer;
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
      border-color: #1557bd;
      background: #1557bd;
      color: #fff;
    }

    .app {
      display: flex;
      min-height: 100vh;
      flex-direction: column;
    }

    .topbar {
      display: grid;
      grid-template-columns: minmax(220px, 1fr) auto;
      gap: 16px;
      align-items: center;
      border-bottom: 1px solid var(--line);
      background: var(--surface);
      padding: 14px 18px;
      position: sticky;
      top: 0;
      z-index: 10;
    }

    .title {
      min-width: 0;
    }

    .title h1 {
      margin: 0;
      font-size: 20px;
      font-weight: 650;
      line-height: 1.25;
    }

    .title .sub {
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
      min-width: 92px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--surface-soft);
      padding: 6px 10px;
      text-align: right;
    }

    .stat b {
      display: block;
      font-size: 16px;
      line-height: 1.15;
    }

    .stat span {
      color: var(--muted);
      font-size: 12px;
    }

    .filters {
      display: grid;
      grid-template-columns: minmax(240px, 1fr) 150px 150px 180px;
      gap: 10px;
      border-bottom: 1px solid var(--line);
      background: #eef3f8;
      padding: 12px 18px;
    }

    .field {
      min-width: 0;
      position: relative;
    }

    .field input,
    .field select {
      width: 100%;
      min-height: 38px;
      border: 1px solid var(--line-strong);
      border-radius: 8px;
      background: var(--surface);
      color: var(--text);
      outline: none;
      padding: 7px 10px;
    }

    .field input:focus,
    .field select:focus {
      border-color: var(--blue);
      box-shadow: 0 0 0 3px rgba(31, 111, 235, 0.12);
    }

    .content {
      display: grid;
      grid-template-columns: minmax(360px, 42%) minmax(420px, 1fr);
      min-height: 0;
      flex: 1;
    }

    .listPane {
      display: flex;
      min-width: 0;
      flex-direction: column;
      border-right: 1px solid var(--line);
      background: var(--surface);
    }

    .listHead {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      min-height: 44px;
      border-bottom: 1px solid var(--line);
      padding: 8px 12px;
    }

    .resultCount {
      color: var(--muted);
      white-space: nowrap;
    }

    .listActions {
      display: flex;
      gap: 8px;
    }

    .listActions button,
    .detailActions button {
      min-height: 32px;
      border-radius: 8px;
      padding: 5px 10px;
      white-space: nowrap;
    }

    .list {
      flex: 1;
      min-height: 0;
      overflow: auto;
    }

    .row {
      display: grid;
      gap: 6px;
      width: 100%;
      border: 0;
      border-bottom: 1px solid var(--line);
      border-radius: 0;
      background: var(--surface);
      color: var(--text);
      padding: 12px 14px;
      text-align: left;
    }

    .row:hover {
      background: #f7fbff;
    }

    .row.active {
      background: var(--blue-soft);
      box-shadow: inset 3px 0 0 var(--blue);
    }

    .rowTop {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }

    .no {
      color: var(--blue);
      font-weight: 700;
      min-width: 54px;
    }

    .rowTitle {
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
      min-height: 22px;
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

    .preview {
      display: -webkit-box;
      overflow: hidden;
      color: var(--muted);
      font-size: 13px;
      -webkit-box-orient: vertical;
      -webkit-line-clamp: 2;
      white-space: normal;
    }

    .detailPane {
      display: flex;
      min-width: 0;
      flex-direction: column;
      background: var(--bg);
    }

    .detail {
      flex: 1;
      min-height: 0;
      overflow: auto;
      padding: 22px;
    }

    .detailHeader {
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--surface);
      box-shadow: var(--shadow);
      padding: 18px;
    }

    .detailHeader h2 {
      margin: 0 0 8px;
      font-size: 22px;
      line-height: 1.25;
    }

    .metaGrid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 14px;
      margin-top: 12px;
      color: var(--muted);
      font-size: 13px;
    }

    .metaGrid span {
      overflow-wrap: anywhere;
    }

    .detailActions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 14px;
    }

    .section {
      margin-top: 16px;
      border: 1px solid var(--line);
      border-radius: 8px;
      background: var(--surface);
      overflow: hidden;
    }

    .section h3 {
      margin: 0;
      border-bottom: 1px solid var(--line);
      background: var(--surface-soft);
      font-size: 14px;
      font-weight: 650;
      padding: 10px 14px;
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

    .empty {
      display: grid;
      min-height: 360px;
      place-items: center;
      color: var(--muted);
      text-align: center;
      padding: 20px;
    }

    .toast {
      position: fixed;
      left: 50%;
      bottom: 24px;
      transform: translateX(-50%);
      border-radius: 8px;
      background: #17202a;
      color: #fff;
      padding: 9px 14px;
      box-shadow: var(--shadow);
      opacity: 0;
      pointer-events: none;
      transition: opacity 160ms ease;
      z-index: 20;
    }

    .toast.show {
      opacity: 1;
    }

    @media (max-width: 960px) {
      .topbar {
        grid-template-columns: 1fr;
      }

      .stats {
        justify-content: flex-start;
      }

      .filters {
        grid-template-columns: 1fr 1fr;
      }

      .content {
        grid-template-columns: 1fr;
      }

      .listPane {
        min-height: 45vh;
        border-right: 0;
        border-bottom: 1px solid var(--line);
      }
    }

    @media (max-width: 560px) {
      .filters {
        grid-template-columns: 1fr;
      }

      .topbar,
      .filters {
        padding-left: 12px;
        padding-right: 12px;
      }

      .detail {
        padding: 12px;
      }

      .metaGrid {
        grid-template-columns: 1fr;
      }
    }
  </style>
</head>
<body>
  <div class="app">
    <header class="topbar">
      <div class="title">
        <h1>探域知识库话术清单</h1>
        <div class="sub" id="generatedAt"></div>
      </div>
      <div class="stats">
        <div class="stat"><b id="statQa">0</b><span>Q/A 话术</span></div>
        <div class="stat"><b id="statCards">0</b><span>知识卡片</span></div>
        <div class="stat"><b id="statNonQa">0</b><span>非 Q/A 片段</span></div>
      </div>
    </header>

    <section class="filters" aria-label="筛选">
      <label class="field">
        <input id="searchInput" type="search" placeholder="搜索编号、标题、Q、A、标签" autocomplete="off">
      </label>
      <label class="field">
        <select id="typeFilter"></select>
      </label>
      <label class="field">
        <select id="openFilter">
          <option value="all">全部启用状态</option>
          <option value="open">已启用</option>
          <option value="closed">未启用</option>
        </select>
      </label>
      <label class="field">
        <select id="believableFilter">
          <option value="all">全部可信状态</option>
          <option value="trusted">可信</option>
          <option value="untrusted">非可信</option>
        </select>
      </label>
    </section>

    <main class="content">
      <aside class="listPane">
        <div class="listHead">
          <div class="resultCount" id="resultCount">0 条</div>
          <div class="listActions">
            <button id="resetBtn" type="button">重置</button>
          </div>
        </div>
        <div class="list" id="list"></div>
      </aside>

      <section class="detailPane">
        <div class="detail" id="detail"></div>
      </section>
    </main>
  </div>
  <div class="toast" id="toast"></div>

  <script id="qa-data" type="application/json">${dataJson}</script>
  <script>
    const dataset = JSON.parse(document.getElementById("qa-data").textContent);
    const items = dataset.items;
    let filtered = [...items];
    let selectedNo = items[0]?.no ?? null;

    const el = {
      generatedAt: document.getElementById("generatedAt"),
      statQa: document.getElementById("statQa"),
      statCards: document.getElementById("statCards"),
      statNonQa: document.getElementById("statNonQa"),
      searchInput: document.getElementById("searchInput"),
      typeFilter: document.getElementById("typeFilter"),
      openFilter: document.getElementById("openFilter"),
      believableFilter: document.getElementById("believableFilter"),
      resultCount: document.getElementById("resultCount"),
      resetBtn: document.getElementById("resetBtn"),
      list: document.getElementById("list"),
      detail: document.getElementById("detail"),
      toast: document.getElementById("toast"),
    };

    const typeLabels = {
      SHOP: "全店知识",
      PRODUCT: "商品知识",
      CHAT: "聊天知识",
    };

    function formatNumber(value) {
      return Number(value || 0).toLocaleString("zh-CN");
    }

    function escapeHtml(value) {
      return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function getItemText(item) {
      return [
        item.no,
        item.cardTitle,
        item.cardId,
        item.chunkId,
        item.cardType,
        ...(item.labels || []),
        item.q,
        item.a,
      ].join("\\n").toLowerCase();
    }

    function preview(value, length = 120) {
      const text = String(value || "").replace(/\\s+/g, " ").trim();
      return text.length > length ? text.slice(0, length) + "..." : text;
    }

    function showToast(message) {
      el.toast.textContent = message;
      el.toast.classList.add("show");
      clearTimeout(showToast.timer);
      showToast.timer = setTimeout(() => el.toast.classList.remove("show"), 1400);
    }

    async function copyText(text, message) {
      try {
        await navigator.clipboard.writeText(text);
        showToast(message);
      } catch {
        const box = document.createElement("textarea");
        box.value = text;
        document.body.appendChild(box);
        box.select();
        document.execCommand("copy");
        box.remove();
        showToast(message);
      }
    }

    function init() {
      const stats = dataset.stats || {};
      el.generatedAt.textContent = "抓取时间：" + (stats.generatedAt || "-");
      el.statQa.textContent = formatNumber(stats.qaCount || items.length);
      el.statCards.textContent = formatNumber(stats.cardCount);
      el.statNonQa.textContent = formatNumber(stats.nonQaCount);

      const types = [...new Set(items.map((item) => item.cardType).filter(Boolean))].sort();
      el.typeFilter.innerHTML = [
        '<option value="all">全部知识类型</option>',
        ...types.map((type) => '<option value="' + escapeHtml(type) + '">' + escapeHtml(typeLabels[type] || type) + '</option>'),
      ].join("");

      el.searchInput.addEventListener("input", applyFilters);
      el.typeFilter.addEventListener("change", applyFilters);
      el.openFilter.addEventListener("change", applyFilters);
      el.believableFilter.addEventListener("change", applyFilters);
      el.resetBtn.addEventListener("click", () => {
        el.searchInput.value = "";
        el.typeFilter.value = "all";
        el.openFilter.value = "all";
        el.believableFilter.value = "all";
        selectedNo = items[0]?.no ?? null;
        applyFilters();
      });

      applyFilters();
    }

    function applyFilters() {
      const query = el.searchInput.value.trim().toLowerCase();
      const type = el.typeFilter.value;
      const open = el.openFilter.value;
      const believable = el.believableFilter.value;

      filtered = items.filter((item) => {
        if (query && !getItemText(item).includes(query)) return false;
        if (type !== "all" && item.cardType !== type) return false;
        if (open === "open" && !item.ifOpen) return false;
        if (open === "closed" && item.ifOpen) return false;
        if (believable === "trusted" && !item.ifBelievable) return false;
        if (believable === "untrusted" && item.ifBelievable) return false;
        return true;
      });

      if (!filtered.some((item) => item.no === selectedNo)) {
        selectedNo = filtered[0]?.no ?? null;
      }

      renderList();
      renderDetail();
    }

    function renderList() {
      el.resultCount.textContent = formatNumber(filtered.length) + " 条";
      if (!filtered.length) {
        el.list.innerHTML = '<div class="empty">没有匹配内容</div>';
        return;
      }

      el.list.innerHTML = filtered.map((item) => {
        const active = item.no === selectedNo ? " active" : "";
        const title = item.cardTitle || "未命名卡片";
        const labels = (item.labels || []).slice(0, 2);
        return '<button class="row' + active + '" data-no="' + item.no + '" type="button">' +
          '<div class="rowTop"><span class="no">#' + item.no + '</span><span class="rowTitle">' + escapeHtml(title) + '</span></div>' +
          '<div class="badges">' +
          '<span class="badge blue">' + escapeHtml(typeLabels[item.cardType] || item.cardType || "-") + '</span>' +
          '<span class="badge ' + (item.ifOpen ? "green" : "red") + '">' + (item.ifOpen ? "启用" : "未启用") + '</span>' +
          '<span class="badge ' + (item.ifBelievable ? "green" : "amber") + '">' + (item.ifBelievable ? "可信" : "非可信") + '</span>' +
          labels.map((label) => '<span class="badge amber">' + escapeHtml(label) + '</span>').join("") +
          '</div>' +
          '<div class="preview">Q：' + escapeHtml(preview(item.q, 130)) + '</div>' +
          '<div class="preview">A：' + escapeHtml(preview(item.a, 130)) + '</div>' +
        '</button>';
      }).join("");

      el.list.querySelectorAll(".row").forEach((row) => {
        row.addEventListener("click", () => {
          selectedNo = Number(row.dataset.no);
          renderList();
          renderDetail();
        });
      });
    }

    function renderDetail() {
      const item = items.find((entry) => entry.no === selectedNo);
      if (!item) {
        el.detail.innerHTML = '<div class="empty">没有可查看的话术</div>';
        return;
      }

      const title = item.cardTitle || "未命名卡片";
      const optimizeText = "润色第 " + item.no + " 条";
      const labels = item.labels?.length ? item.labels.join("、") : "-";
      el.detail.innerHTML =
        '<div class="detailHeader">' +
          '<h2>#' + item.no + ' ' + escapeHtml(title) + '</h2>' +
          '<div class="badges">' +
            '<span class="badge blue">' + escapeHtml(typeLabels[item.cardType] || item.cardType || "-") + '</span>' +
            '<span class="badge ' + (item.ifOpen ? "green" : "red") + '">' + (item.ifOpen ? "启用" : "未启用") + '</span>' +
            '<span class="badge ' + (item.ifBelievable ? "green" : "amber") + '">' + (item.ifBelievable ? "可信" : "非可信") + '</span>' +
          '</div>' +
          '<div class="metaGrid">' +
            '<span>卡片ID：' + escapeHtml(item.cardId) + '</span>' +
            '<span>片段ID：' + escapeHtml(item.chunkId) + '</span>' +
            '<span>更新时间：' + escapeHtml(item.lastUpdatedAt || "-") + '</span>' +
            '<span>标签：' + escapeHtml(labels) + '</span>' +
          '</div>' +
          '<div class="detailActions">' +
            '<button class="primary" id="copyOptimize" type="button">复制润色编号</button>' +
            '<button id="copyA" type="button">复制 A</button>' +
            '<button id="copyQA" type="button">复制 Q/A</button>' +
          '</div>' +
        '</div>' +
        '<div class="section"><h3>Q 买家咨询意图</h3><pre class="textBlock">' + escapeHtml(item.q) + '</pre></div>' +
        '<div class="section"><h3>A 当前回复话术</h3><pre class="textBlock">' + escapeHtml(item.a) + '</pre></div>';

      document.getElementById("copyOptimize").addEventListener("click", () => copyText(optimizeText, "已复制编号"));
      document.getElementById("copyA").addEventListener("click", () => copyText(item.a, "已复制 A"));
      document.getElementById("copyQA").addEventListener("click", () => {
        copyText("第 " + item.no + " 条\\nQ:\\n" + item.q + "\\n\\nA:\\n" + item.a, "已复制 Q/A");
      });
    }

    init();
  </script>
</body>
</html>
`;

await writeFile(outputPath, html, "utf8");
console.log(outputPath);
