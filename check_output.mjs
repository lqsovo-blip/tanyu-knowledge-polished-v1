const fs = require("fs");
const s = fs.readFileSync("F:/codex/https-agent-tanyuai-com-v2-agent/outputs/tanyu_knowledge_qa_browser.html", "utf8");
console.log("stream endpoint:", s.includes("/api/polish/stream"));
console.log("force button:", s.includes("forcePolishBtn"));
console.log("rawContent body:", s.includes("escapeAnswerHtml(card.rawContent || (card.type === \"qa\" ? card.a : \"\") || \"-\")"));
console.log("cache hit:", s.includes("已命中最近生成结果"));
console.log("cachekey card:", s.includes("selectedChunkTargetValue(item) || \"\""));
