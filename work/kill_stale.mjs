import mysql from "mysql2/promise";
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync(new URL("./tanyu_mysql.local.json", import.meta.url), "utf8"));
const db = await mysql.createConnection({ ...cfg, connectTimeout: 5000 });
try {
  for (const id of [220, 221]) {
    try { await db.query("KILL " + id); console.log("killed", id); } catch (e) { console.log("kill", id, "err:", e.message); }
  }
  await new Promise(r => setTimeout(r, 1500));
  try { await db.query("DROP TABLE IF EXISTS knowledge_search_idx"); console.log("dropped"); } catch (e) { console.log("drop err:", e.message); }
} catch (e) { console.error("FATAL", e); }
await db.end();
