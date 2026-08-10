const BASE = "http://127.0.0.1:8787";
const r = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "吕青山", password: "lqs1230." }) });
const cookie = r.headers.get("set-cookie").split(";")[0];
const H = { cookie };
// 连续 30 次健康检查，观察是否周期卡顿
for (let i = 0; i < 30; i++) {
  const t0 = Date.now();
  try {
    const resp = await fetch(BASE + "/api/health", { headers: H });
    await resp.arrayBuffer();
    console.log(i, (Date.now() - t0) + "ms");
  } catch (e) {
    console.log(i, "ERR", e.message);
  }
  await new Promise((res) => setTimeout(res, 500));
}
