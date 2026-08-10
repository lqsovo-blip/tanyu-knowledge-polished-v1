const KEY = "sk-203e60cb1c594011aaba4968745d9152";
const prompt = "\u4efb\u52a1\uff1a\u751f\u6210\u300c\u4e0d\u9700\u8981\u5224\u65ad\u903b\u8f91\u300d\u7684\u76f4\u63a5\u56de\u590d\u8bdd\u672f\u3002\n\u4e70\u5bb6\u54a8\u8be2\uff1a\u600e\u4e48\u8c03\u8282\u97f3\u91cf/\u600e\u4e48\u63a5\u542c\u7535\u8bdd\n\u8f93\u51fa\u8981\u6c42\uff1a\u53ea\u8f93\u51fa JSON\uff0c\u683c\u5f0f{\"buyer_consult\":\"...\",\"reply_items\":[\"...\"]}";
const mk = (extra) => ({ model: "deepseek-v4-flash", max_output_tokens: 1024, input: [{ role: "system", content: "\u4f60\u662f\u7535\u5546\u5ba2\u670d\u52a9\u624b" }, { role: "user", content: prompt }], ...(extra || {}) });
for (const [label, extra] of [["default", null], ["thinking-disabled", { thinking: { type: "disabled" } }]]) {
  const t0 = Date.now();
  const r = await fetch("https://api.deepseek.com/v1/responses", { method: "POST", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" }, body: JSON.stringify(mk(extra)) });
  const j = await r.json();
  console.log("responses " + label + ": status=" + r.status + " ms=" + (Date.now() - t0) + " err=" + (j.error ? JSON.stringify(j.error).slice(0,200) : "none"));
  if (!j.error) {
    const out = (j.output || []).map(o => (o.content || []).map(c => c.type + ":" + String(c.text || c.content || "").slice(0,60)).join(" | ")).join(" || ");
    console.log("   output:", out.slice(0, 400));
  }
}