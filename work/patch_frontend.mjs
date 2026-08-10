import { readFileSync, writeFileSync } from "node:fs";

const file = "work/knowledge_qa_browser_body.html";
let src = readFileSync(file, "utf8");

const replacements = [];

replacements.push({
  name: "state vars",
  from: `    let realtimeLogSignature = "";
    let syncLogPage = 1;`,
  to: `    let realtimeLogSignature = "";
    let realtimeBacklogLastLoadAt = 0;
    const realtimeBacklogThrottleMs = 10000;
    const tanyuConfigStatusCache = new Map();
    const tanyuConfigStatusCacheTtlMs = 30 * 1000;
    let syncLogPage = 1;`,
});

replacements.push({
  name: "loadRealtimeBacklog throttle",
  from: `    async function loadRealtimeBacklog(options = {}) {
      if (location.protocol === "file:") return;
      if (!currentUser) return;
      try {
        const response = await fetch("/api/realtime-sync/live-changes?limit=20000");`,
  to: `    async function loadRealtimeBacklog(options = {}) {
      if (location.protocol === "file:") return;
      if (!currentUser) return;
      const now = Date.now();
      if (now - realtimeBacklogLastLoadAt < realtimeBacklogThrottleMs) return;
      realtimeBacklogLastLoadAt = now;
      try {
        const response = await fetch("/api/realtime-sync/live-changes?limit=2000");`,
});

replacements.push({
  name: "prefetchMysqlCurrentPage window",
  from: `    function prefetchMysqlCurrentPage(concurrency = 6) {
      if (!mysqlRuntimeEnabled) return Promise.resolve();
      const items = currentTaskPageItems().filter((item) => item && !item.hydrated && !item.detailLoading);
      if (!items.length) return Promise.resolve();
      let index = 0;
      const worker = async () => {
        while (index < items.length) {
          const current = items[index++];
          try {
            await loadMysqlDetailForItem(current);
          } catch {
            // 单个预取失败不阻塞其他卡片
          }
        }
      };
      const workers = [];
      for (let i = 0; i < Math.min(concurrency, items.length); i++) workers.push(worker());
      return Promise.all(workers).then(() => {});
    }`,
  to: `    function prefetchMysqlCurrentPage(concurrency = 2, windowSize = 5) {
      if (!mysqlRuntimeEnabled) return Promise.resolve();
      const pageItems = currentTaskPageItems();
      const activeIndex = pageItems.findIndex((item) => item.key === selectedKey);
      const baseIndex = activeIndex >= 0 ? activeIndex : 0;
      const size = Math.max(1, Number(windowSize) || 1);
      const targets = [];
      const offsets = [];
      for (let i = 0; i < size; i++) {
        offsets.push(i);
        if (i > 0) offsets.push(-i);
      }
      for (const offset of offsets) {
        const item = pageItems[baseIndex + offset];
        if (item && !item.hydrated && !item.detailLoading && !targets.includes(item)) targets.push(item);
        if (targets.length >= size) break;
      }
      if (!targets.length) return Promise.resolve();
      let index = 0;
      const worker = async () => {
        while (index < targets.length) {
          const current = targets[index++];
          try {
            await loadMysqlDetailForItem(current);
          } catch {
            // 单个预取失败不阻塞其他卡片
          }
        }
      };
      const workers = [];
      for (let i = 0; i < Math.min(concurrency, targets.length); i++) workers.push(worker());
      return Promise.all(workers).then(() => {});
    }`,
});

replacements.push({
  name: "refreshTanyuConfigStatus cache",
  from: `async function refreshTanyuConfigStatus(item = selectedItem()) {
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
          hasConfigCookie ? "已就绪：生成后可整段替换当前片段（" + target.label + (target.chunkId ? "" : "，将按内容匹配") + "）。" : "当前平台还没有写回后台专用 Cookie。",
          hasConfigCookie ? "ok" : "error",
        );
      } catch (error) {
        button.disabled = true;
        setTanyuConfigStatus(error.message || "读取配置状态失败", "error");
      }
    }`,
  to: `async function refreshTanyuConfigStatus(item = selectedItem(), options = {}) {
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
      const platformKey = String(item.platformId || "");
      const cached = tanyuConfigStatusCache.get(platformKey);
      if (!options.force && cached && Date.now() - cached.at < tanyuConfigStatusCacheTtlMs) {
        button.disabled = !cached.hasConfigCookie;
        setTanyuConfigStatus(
          cached.hasConfigCookie ? "已就绪：生成后可整段替换当前片段（" + target.label + (target.chunkId ? "" : "，将按内容匹配") + "）。" : "当前平台还没有写回后台专用 Cookie。",
          cached.hasConfigCookie ? "ok" : "error",
        );
        return;
      }
      try {
        const response = await fetch("/api/tanyu-config/status?platformId=" + encodeURIComponent(item.platformId));
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "读取配置状态失败");
        const hasConfigCookie = Boolean(data.config?.hasConfigCookie);
        button.disabled = !hasConfigCookie;
        setTanyuConfigStatus(
          hasConfigCookie ? "已就绪：生成后可整段替换当前片段（" + target.label + (target.chunkId ? "" : "，将按内容匹配") + "）。" : "当前平台还没有写回后台专用 Cookie。",
          hasConfigCookie ? "ok" : "error",
        );
        tanyuConfigStatusCache.set(platformKey, { at: Date.now(), hasConfigCookie });
        while (tanyuConfigStatusCache.size > 50) {
          const first = tanyuConfigStatusCache.keys().next().value;
          tanyuConfigStatusCache.delete(first);
        }
      } catch (error) {
        button.disabled = true;
        setTanyuConfigStatus(error.message || "读取配置状态失败", "error");
      }
    }`,
});

replacements.push({
  name: "refresh button force",
  from: `document.getElementById("refreshTanyuConfigBtn").addEventListener("click", () => refreshTanyuConfigStatus(item));`,
  to: `document.getElementById("refreshTanyuConfigBtn").addEventListener("click", () => refreshTanyuConfigStatus(item, { force: true }));`,
});

let ok = true;
for (const r of replacements) {
  const count = src.split(r.from).length - 1;
  if (count !== 1) {
    console.error((count === 0 ? "NOT FOUND" : "MULTIPLE MATCHES (" + count + ")") + ":", r.name);
    ok = false;
    continue;
  }
  src = src.split(r.from).join(r.to);
  console.log("OK:", r.name);
}
if (!ok) {
  console.error("Patch aborted: some replacements failed.");
  process.exit(1);
}
writeFileSync(file, src, "utf8");
console.log("Patched:", file);
