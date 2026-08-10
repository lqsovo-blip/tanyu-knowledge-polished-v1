const fs = require("fs");
const path = "F:/codex/https-agent-tanyuai-com-v2-agent/work/build_platform_qa_web.mjs";
let src = fs.readFileSync(path, "utf8").replace(/\r\n/g, "\n");
const needle = "let globalNo = 0;\nconst items = datasets.flatMap((dataset) =>";
if (!src.includes(needle)) throw new Error("anchor not found");
const insert = `function sortCardItems(items) {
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

`;
src = src.replace(needle, insert + needle);
fs.writeFileSync(path, src, "utf8");
console.log("build sort patched (LF)");