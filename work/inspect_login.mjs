
const base = "http://127.0.0.1:8787";
const login = await fetch(base + "/api/auth/login", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ id: "???", password: "lqs1230." }),
});
console.log("login status:", login.status);
console.log("login body:", (await login.text()).slice(0, 200));
console.log("set-cookie:", login.headers.get("set-cookie"));
