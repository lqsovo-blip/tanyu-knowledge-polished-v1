const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "吕青山", password: "lqs1230." }),
});
const cookie = login.headers.get("set-cookie").split(";")[0];
const consult = "有没有使用说明视频/有说明书吗/怎么操作/怎么调节音量/怎么接听电话/怎么暂停/触控功能怎么用/耳机怎么接电话怎么使用/怎么控制耳机/怎么操控耳机/怎么切换游戏模式/声音怎么调节";
const raw = "买家反馈：有没有使用说明视频/有说明书吗/怎么操作/怎么调节音量/怎么接听电话/怎么暂停/触控功能怎么用/耳机怎么接电话怎么使用/怎么控制耳机/怎么操控耳机/怎么切换游戏模式/声音怎么调节\n\n回复：\n\n1. 调节音量：单击右耳触控区域增大音量，单击左耳触控区域减小音量\n2. 接听/挂断电话：双击任一侧耳机触控区域即可接听或挂断\n3. 暂停/播放：单击任一侧耳机触控区域暂停或播放\n4. 切换游戏模式：三击右耳触控区域切换游戏模式或音乐模式\n5. 使用说明视频和电子说明书可联系客服获取，或者看商品详情页视频";
const payload = {
  mode: "direct",
  style: "natural",
  styleInstruction: "请用真实电商客服的语气，自然亲切、口语化，避免生硬书面语；保留关键信息；输出可直接复制发给买家的完整话术。",
  sourceType: "draft",
  buyerConsult: consult,
  item: { platformLabel: "天猫1", platformId: "2605315603630915736", cardTitle: "测试", a: raw },
};
const t0 = Date.now();
const r = await fetch(base + "/api/polish", {
  method: "POST",
  headers: { "content-type": "application/json", cookie },
  body: JSON.stringify(payload),
});
const elapsed = Date.now() - t0;
const txt = await r.text();
console.log("status:", r.status, "elapsed_ms:", elapsed);
let j = null;
try { j = JSON.parse(txt); } catch {}
if (j && j.ok) {
  console.log("RESULT:");
  console.log(j.result);
} else {
  console.log("BODY:", txt.slice(0, 1500));
}
