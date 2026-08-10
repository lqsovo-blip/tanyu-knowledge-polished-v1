const KEY = "sk-203e60cb1c594011aaba4968745d9152";
const URL = "https://api.deepseek.com/v1/chat/completions";
const body = { model: "deepseek-chat", max_tokens: 64, messages: [{ role: "user", content: "hi" }], thinking: { type: "disabled" } };
const t0 = Date.now();
const r = await fetch(URL, { method: "POST", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" }, body: JSON.stringify(body) });
const j = await r.json();
console.log("deepseek-chat + thinking: status=" + r.status + " ms=" + (Date.now() - t0) + " err=" + (j.error ? JSON.stringify(j.error).slice(0,300) : "none"));

// responses endpoint behavior
const t1 = Date.now();
const r2 = await fetch("https://api.deepseek.com/v1/responses", { method: "POST", headers: { authorization: "Bearer " + KEY, "content-type": "application/json" }, body: JSON.stringify({ model: "deepseek-v4-flash", max_output_tokens: 64, input: [{ role: "user", content: "hi" }] }) });
const t2text = await r2.text();
console.log("responses: status=" + r2.status + " ms=" + (Date.now() - t1) + " body=" + t2text.slice(0,200));