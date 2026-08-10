import mysql from "mysql2/promise";
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync(new URL("./tanyu_mysql.local.json", import.meta.url), "utf8"));
const t0 = Date.now();
try {
  const db = await mysql.createConnection({ ...cfg, connectTimeout: 5000 });
  const [rows] = await db.query("SHOW PROCESSLIST");
  console.log("connect+query ms:", Date.now()-t0);
  console.log(JSON.stringify(rows.map(r => ({id:r.Id, time:r.Time, state:r.State, info:(r.Info||'').slice(0,80)})), null, 1));
  await db.end();
} catch (e) { console.log("FAILED ms:", Date.now()-t0, e.message); }
