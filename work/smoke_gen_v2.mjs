const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
console.log("login status:", login.status);
const cookie = login.headers.get("set-cookie").split(";")[0];

const consult = "运费险/商品是否包邮/90天内的订单是否有运费险/退换货运费承担方/咨询售后换货运费承担方/关于运费";
const basePayload = {
  style: "natural",
  styleInstruction: "请用真实电商客服的语气，自然亲切、口语化，避免生硬书面语；保留关键信息；输出可直接复制发给买家的完整话术。",
  sourceType: "draft",
  buyerConsult: consult,
  item: { platformLabel: "天猫1", platformId: "2605315603630915736", cardTitle: "测试生成速度" },
};

async function run(label, payload) {
  const t0 = Date.now();
  const r = await fetch(base + "/api/polish", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify(payload),
  });
  const elapsed = Date.now() - t0;
  const txt = await r.text();
  let j = null;
  try { j = JSON.parse(txt); } catch {}
  console.log("[" + label + "] status:", r.status, "elapsed_ms:", elapsed);
  if (j && j.ok) {
    console.log("RESULT:\n" + (j.result || "").slice(0, 1200));
  } else {
    console.log("BODY:", txt.slice(0, 1500));
  }
  console.log("----------------------------------------");
}

await run("direct", { ...basePayload, mode: "direct" });

const logicPayload = {
  ...basePayload,
  mode: "logic",
  buyerConsult: "什么时候发货/几点前下单当天发货/最晚多久发货",
  logic: "若当前时间 < 16:00 → 回复话术A；若当前时间 >= 16:00（即16点整及之后）→ 回复话术B。话术A：正常情况下午4点前的订单当天发出，4点后订单隔天发出。最晚48小时内发货（除预售商品以外）。话术B：一般是明天16:00前发货呢（预售除外），最晚48小时发。",
};
await run("logic", logicPayload);