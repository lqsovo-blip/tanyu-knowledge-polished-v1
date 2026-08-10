const fs = require("fs");
const path = require("path");
const root = "F:/codex/https-agent-tanyuai-com-v2-agent/work";
const opPath = path.join(root, "tanyu_operation_logs.local.json");
const syncPath = path.join(root, "tanyu_sync_changes.local.json");
const data = JSON.parse(fs.readFileSync(opPath, "utf8"));
const logs = (Array.isArray(data) ? data : data.logs || []).filter(Boolean);
const config = logs.filter((l) => String(l.source || "") === "config" || String(l.actionLabel || "") === "配置到探域后台");
const other = logs.filter((l) => !(String(l.source || "") === "config" || String(l.actionLabel || "") === "配置到探域后台"));
fs.copyFileSync(opPath, opPath + ".bak_oplog_split");
let syncData = { logs: [] };
try { syncData = JSON.parse(fs.readFileSync(syncPath, "utf8")); } catch {}
const syncLogs = (Array.isArray(syncData) ? syncData : syncData.logs || []).filter(Boolean);
const seen = new Set(syncLogs.map((l) => l.id));
for (const l of other) { if (!seen.has(l.id)) { syncLogs.push(l); seen.add(l.id); } }
fs.writeFileSync(syncPath, JSON.stringify({ logs: syncLogs }, null, 2), "utf8");
fs.writeFileSync(opPath, JSON.stringify({ logs: config }, null, 2), "utf8");
console.log("total:", logs.length, "config:", config.length, "other(moved):", other.length, "syncTotal:", syncLogs.length);