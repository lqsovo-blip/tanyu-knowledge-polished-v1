const fs = require('fs');
const bodyPath = 'F:/codex/https-agent-tanyuai-com-v2-agent/work/knowledge_qa_browser_body.html';
let s = fs.readFileSync(bodyPath, 'utf8');

const apply = (name, oldStr, newStr) => {
  const idx = s.indexOf(oldStr);
  if (idx < 0) throw new Error('NOT FOUND: ' + name);
  s = s.slice(0, idx) + newStr + s.slice(idx + oldStr.length);
  console.log('OK:', name);
};

// 1) Replace fetchIntentForChunk + selectChunkTarget with direct-fill version
const oldChunk = `    async function fetchIntentForChunk(item, target) {
      if (location.protocol === "file:") throw new Error("请通过 http://127.0.0.1:8787 打开页面");
      const response = await fetch("/api/polish/intent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          source: target.rawContent || target.a || item.preview || "",
          item: {
            platformLabel: item.platformLabel,
            platformId: item.platformId,
            globalNo: item.globalNo,
            platformNo: item.platformNo,
            cardTitle: item.cardTitle || "",
            labels: item.labels || [],
          },
        }),
      });
      if (handleUnauthorized(response)) throw new Error("登录已失效，请重新登录");
      const data = await readApiJson(response, "提取买家咨询意图失败");
      if (!data?.ok || !data.intent) throw new Error(data?.error || "模型没有返回买家咨询意图");
      return mergeBuyerConsults(data.intent);
    }

    async function selectChunkTarget(item, value) {
      if (!item || !value) return;
      chunkTargetValueByKey.set(item.key, value);
      selectedQaIndexByKey.set(item.key, 0);
      syncChunkSelection(item, value);
      const target = selectedChunkTarget(item);
      const buyerInput = document.getElementById("buyerConsultInput");
      if (target) {
        if (target.targetType === "qa") {
          const merged = mergeBuyerConsults(target.q);
          if (buyerInput) buyerInput.value = merged || "";
          buyerConsultByKey.set(item.key, merged || "");
          setPolishStatus("已选中知识卡片：" + target.label + "，可直接生成或继续修改。", "ok");
        } else {
          setChunkCardLoading(value, true);
          setPolishStatus("正在根据所选片段原文自动提取买家咨询...", "ok");
          try {
            const intent = await fetchIntentForChunk(item, target);
            if (buyerInput) buyerInput.value = intent || target.q || "";
            buyerConsultByKey.set(item.key, intent || target.q || "");
            setPolishStatus("已根据所选原文片段自动提取买家咨询，点击“生成话术”即可润色。", "ok");
          } catch (error) {
            toast(error.message || "提取买家咨询失败");
            setPolishStatus("提取买家咨询失败：" + (error.message || "未知错误") + "，已使用默认问法。", "error");
            if (buyerInput) buyerInput.value = target.q || "";
            buyerConsultByKey.set(item.key, target.q || "");
          } finally {
            setChunkCardLoading(value, false);
          }
        }
      }
      updateSelectedQaMeta(item);
      const resultInput = document.getElementById("resultInput");
      if (resultInput) resultInput.value = polishResultCacheByKey.get(polishCacheKey(item)) || "";
      refreshTanyuConfigStatus(item);
      syncGenerateButton(item);
    }`;

const newChunk = `    function buyerConsultFromChunk(target) {
      if (!target) return "";
      if (target.targetType === "qa") {
        return mergeBuyerConsults(target.q) || target.q || "";
      }
      const raw = String(target.rawContent || target.q || "").trim();
      if (!raw) return "";
      const firstLine = raw.split(/\\r?\\n/)[0].trim();
      const match = firstLine.match(/^(?:买家咨询|买家|咨询)\\s*[:：]\\s*(.+)$/);
      if (match) return match[1].trim();
      return firstLine.length <= 120 ? firstLine : firstLine.slice(0, 120);
    }

    async function selectChunkTarget(item, value) {
      if (!item || !value) return;
      chunkTargetValueByKey.set(item.key, value);
      selectedQaIndexByKey.set(item.key, 0);
      syncChunkSelection(item, value);
      const target = selectedChunkTarget(item);
      const buyerInput = document.getElementById("buyerConsultInput");
      if (target) {
        const consult = buyerConsultFromChunk(target);
        if (buyerInput) buyerInput.value = consult || "";
        buyerConsultByKey.set(item.key, consult || "");
        setPolishStatus("已选中知识卡片：" + target.label + "，可直接生成或继续修改。", "ok");
      }
      updateSelectedQaMeta(item);
      const resultInput = document.getElementById("resultInput");
      if (resultInput) resultInput.value = polishResultCacheByKey.get(polishCacheKey(item)) || "";
      refreshTanyuConfigStatus(item);
      syncGenerateButton(item);
    }`;
apply('selectChunkTarget direct fill', oldChunk, newChunk);

// 2) defaultBuyerConsult uses buyerConsultFromChunk
const oldDefault = `      const target = selectedChunkTarget(item);
      if (target) {
        if (target.targetType === "qa") {
          const merged = mergeBuyerConsults(target.q);
          if (merged) return merged;
        }
        return String(target.q || item.q || item.inferredIntent || item.cardTitle || "").trim();
      }
      const pairs = item.qaPairs || [];
      const merged = mergeBuyerConsults(pairs.map((pair) => pair.q).join(String.fromCharCode(10)));
      if (merged) return merged;
      return String(item.q || item.inferredIntent || item.cardTitle || "").trim();`;
const newDefault = `      const target = selectedChunkTarget(item);
      if (target) {
        const consult = buyerConsultFromChunk(target);
        if (consult) return consult;
        return String(item.q || item.cardTitle || "").trim();
      }
      const pairs = item.qaPairs || [];
      const merged = mergeBuyerConsults(pairs.map((pair) => pair.q).join(String.fromCharCode(10)));
      if (merged) return merged;
      return String(item.q || item.cardTitle || "").trim();`;
apply('defaultBuyerConsult uses buyerConsultFromChunk', oldDefault, newDefault);

// 3) Remove 首条A/原文摘要 section from detailBody (loading branch)
const oldSection = `'<div class="section"><div class="sectionHeader"><h3>' + (item.hasQa ? "首条 A 当前回复" : "原文摘要") + '</h3></div><pre class="textBlock">' + escapeHtml(item.hasQa ? (item.a || "-") : (item.preview || "-")) + '</pre></div>' +`;
apply('remove 首条A/原文摘要 section', oldSection, '');

// 4) Card list preview label 原文摘要 -> 摘要
apply('list preview label', 'const previewLabel = item.hasQa ? "Q" : "原文摘要";', 'const previewLabel = item.hasQa ? "Q" : "摘要";');

fs.writeFileSync(bodyPath, s, 'utf8');
console.log('PATCH DONE');