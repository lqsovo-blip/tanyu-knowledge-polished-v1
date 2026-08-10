const fs = require("fs");
const path = "F:/codex/https-agent-tanyuai-com-v2-agent/work/tanyu_polish_server.mjs";
let src = fs.readFileSync(path, "utf8");

const checks = [];
function replaceOnce(from, to, label) {
  const idx = src.indexOf(from);
  if (idx === -1) throw new Error("NOT FOUND: " + label);
  src = src.slice(0, idx) + to + src.slice(idx + from.length);
  checks.push(label);
}

// 1) constant
replaceOnce(
  'const operationLogsPath = path.join(root, "work", "tanyu_operation_logs.local.json");',
  'const operationLogsPath = path.join(root, "work", "tanyu_operation_logs.local.json");\nconst syncChangesPath = path.join(root, "work", "tanyu_sync_changes.local.json");',
  "constant"
);

// 2) add load/saveSyncChanges after saveOperationLogs
replaceOnce(
  `async function saveOperationLogs(logs) {
  await writeFile(operationLogsPath, JSON.stringify({ logs: pruneOperationLogs(logs) }, null, 2), "utf8");
}`,
  `async function saveOperationLogs(logs) {
  await writeFile(operationLogsPath, JSON.stringify({ logs: pruneOperationLogs(logs) }, null, 2), "utf8");
}

async function loadSyncChanges() {
  const data = await readJsonFile(syncChangesPath, { logs: [] });
  const rawLogs = (Array.isArray(data) ? data : data.logs || []).filter(Boolean);
  const logs = pruneOperationLogs(rawLogs);
  if (logs.length !== rawLogs.length) {
    await writeFile(syncChangesPath, JSON.stringify({ logs }, null, 2), "utf8");
  }
  return logs;
}

async function saveSyncChanges(logs) {
  await writeFile(syncChangesPath, JSON.stringify({ logs: pruneOperationLogs(logs) }, null, 2), "utf8");
}`,
  "sync store functions"
);

// 3) appendRealtimeOperationLogs -> sync changes store
replaceOnce(
  `  const logs = await loadOperationLogs();
  const entries = important.map((change) => operationLogFromRealtimeChange(change, { source, at }));
  logs.push(...entries);
  await saveOperationLogs(logs.slice(-10000));
  return entries;`,
  `  const logs = await loadSyncChanges();
  const entries = important.map((change) => operationLogFromRealtimeChange(change, { source, at }));
  logs.push(...entries);
  await saveSyncChanges(logs.slice(-10000));
  return entries;`,
  "appendRealtimeOperationLogs"
);

// 4) /api/sync-logs reads sync changes store
replaceOnce(
  `      const allLogs = await loadOperationLogs();
      const sourceLogs = allLogs.filter((log) => String(log?.source || "") === source);
      const summaryBase = filterSyncDetailLogs(sourceLogs, { source, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      const filtered = filterSyncDetailLogs(sourceLogs, { source, platformId, action });`,
  `      const allLogs = await loadSyncChanges();
      const sourceLogs = allLogs.filter((log) => String(log?.source || "") === source);
      const summaryBase = filterSyncDetailLogs(sourceLogs, { source, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      const filtered = filterSyncDetailLogs(sourceLogs, { source, platformId, action });`,
  "sync-logs endpoint"
);

// 5) /api/sync-logs/export reads sync changes store
replaceOnce(
  `      const allLogs = await loadOperationLogs();
      const sourceLogs = allLogs.filter((log) => String(log?.source || "") === source);
      const summaryBase = filterSyncDetailLogs(sourceLogs, { source, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      const logs = filterSyncDetailLogs(sourceLogs, { source, platformId, action }).slice(-5000).reverse();`,
  `      const allLogs = await loadSyncChanges();
      const sourceLogs = allLogs.filter((log) => String(log?.source || "") === source);
      const summaryBase = filterSyncDetailLogs(sourceLogs, { source, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      const logs = filterSyncDetailLogs(sourceLogs, { source, platformId, action }).slice(-5000).reverse();`,
  "sync-logs export endpoint"
);

fs.writeFileSync(path, src, "utf8");
console.log("PATCHED OK:", checks.join(", "));