const KEY = "sk-203e60cb1c594011aaba4968745d9152";
const URL = "https://api.deepseek.com/v1/chat/completions";
const consult = "有没有使用说明视频/有说明书吗/怎么操作/怎么调节音量/怎么接听电话/怎么暂停/触控功能怎么用/耳机怎么接电话怎么使用/怎么控制耳机/怎么操控耳机/怎么切换游戏模式/声音怎么调节";
const prompt = "任务：生成「不需要判断逻辑」的直接回复话术（纯知识点补充/直接回复）。\n\n买家咨询（可能是多个说法，需要去重合并）：\n" + consult + "\n\n原话术/原文参考（可修改或重写，也可不用）：\n（无）\n\n输出要求：只输出一个 JSON 对象，不要输出任何解释、说明、Markdown 或代码块。JSON 格式如下：\n{\"buyer_consult\":\"去重合并后的买家咨询，多个说法用 / 分隔成一行\",\"reply_items\":[\"第1条完整回复\",\"第2条完整回复\"]}\n\nreply_items 中每条是一句完整的回复；由你自行判断是否需要分段：需要连在一起发出的话术，行内不要用句号、感叹号等结束符号结尾；需要分成多条就拆成多个 reply_items。\n\n要求：\n- 先直接回答买家问题，再按需补充规则、限制和注意事项；\n- 只依据给定内容，不编造价格、库存、赠品、物流时效、售后政策或承诺；\n- 润色风格：自然亲切，清楚简洁。\n- 补充要求：无";
const bodies = [
  { label: "v4-flash default", body: { model: "deepseek-v4-flash", max_tokens: 1024, messages: [{ role: "system", content: "你是电商客服知识库助手，只输出 JSON，不输出任何解释。" }, { role: "user", content: prompt }], response_format: { type: "json_object" } } },
  { label: "v4-flash no-think", body: { model: "deepseek-v4-flash", max_tokens: 1024, messages: [{ role: "system", content: "你是电商客服知识库助手，只输出 JSON，不输出任何解释。" }, { role: "user", content: prompt }], response_format: { type: "json_object" }, thinking: { type: "disabled" } } },
  { label: "deepseek-chat", body: { model: "deepseek-chat", max_tokens: 1024, messages: [{ role: "system", content: "你是电商客服知识库助手，只输出 JSON，不输出任何解释。" }, { role: "user", content: prompt }], response_format: { type: "json_object" } } },
];
for (const item of bodies) {
  const t0 = Date.now();
  try {
    const r = await fetch(URL, { method: "POST", headers: { "authorization": "Bearer " + KEY, "content-type": "application/json" }, body: JSON.stringify(item.body), signal: AbortSignal.timeout(120000) });
    const j = await r.json();
    const ms = Date.now() - t0;
    const content = j.choices?.[0]?.message?.content || "";
    const finish = j.choices?.[0]?.finish_reason;
    const usage = j.usage ? JSON.stringify(j.usage) : "";
    console.log(item.label + ": status=" + r.status + " ms=" + ms + " finish=" + finish + " usage=" + usage);
    console.log("  content:", content.slice(0, 300).replace(/\n/g, " "));
  } catch (e) {
    console.log(item.label + ": ERR " + e.message + " ms=" + (Date.now() - t0));
  }
}
