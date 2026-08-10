const fs = require("fs");

const file = process.argv[2] || "knowledge_qa_browser_body.html";
const absolute = require("path").resolve(file);
let src = fs.readFileSync(absolute, "utf8");
let lines = src.split(/\r?\n/);

function findLine(pred, from = 0) {
  for (let i = from; i < lines.length; i++) if (pred(lines[i])) return i;
  return -1;
}
function removeSingle(pred, label) {
  const i = findLine(pred);
  if (i < 0) throw new Error("NOT FOUND (single): " + label);
  lines.splice(i, 1);
  console.log("OK single: " + label);
}
function removeBlockInclusive(startPred, endPred, label) {
  const s = findLine(startPred);
  if (s < 0) throw new Error("NOT FOUND (block start): " + label);
  const e = findLine(endPred, s + 1);
  if (e < 0) throw new Error("NOT FOUND (block end): " + label);
  lines.splice(s, e - s + 1);
  console.log("OK block: " + label + " (" + (e - s + 1) + " lines)");
}
function removeUntilTrimmed(startPred, trimmed, label) {
  const s = findLine(startPred);
  if (s < 0) throw new Error("NOT FOUND (until start): " + label);
  let e = -1;
  for (let i = s + 1; i < lines.length; i++) {
    if (lines[i].trim() === trimmed) { e = i; break; }
  }
  if (e < 0) throw new Error("NOT FOUND (until end): " + label);
  lines.splice(s, e - s + 1);
  console.log("OK until: " + label + " (" + (e - s + 1) + " lines)");
}
function removeFunction(name, label) {
  const re = new RegExp("function\\s+" + name + "\\s*\\(");
  const s = findLine((l) => re.test(l));
  if (s < 0) throw new Error("NOT FOUND (fn start): " + label);
  let depth = 0, end = -1;
  for (let i = s; i < lines.length; i++) {
    const line = lines[i];
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    if (depth === 0 && i > s) { end = i; break; }
  }
  if (end < 0) throw new Error("NOT FOUND (fn end): " + label);
  lines.splice(s, end - s + 1);
  console.log("OK function: " + label + " (" + (end - s + 1) + " lines)");
}
function replaceSingle(pred, newLine, label) {
  const i = findLine(pred);
  if (i < 0) throw new Error("NOT FOUND (replace): " + label);
  lines[i] = newLine;
  console.log("OK replace: " + label);
}
function replaceSingleWithLines(pred, newLines, label) {
  const i = findLine(pred);
  if (i < 0) throw new Error("NOT FOUND (replace multi): " + label);
  lines.splice(i, 1, ...newLines);
  console.log("OK replace multi: " + label);
}
function replaceBlock(startPred, endPred, newLines, label) {
  const s = findLine(startPred);
  if (s < 0) throw new Error("NOT FOUND (block start): " + label);
  const e = findLine(endPred, s + 1);
  if (e < 0) throw new Error("NOT FOUND (block end): " + label);
  lines.splice(s, e - s + 1, ...newLines);
  console.log("OK replace block: " + label);
}
function insertAfter(pred, newLines, label) {
  const i = findLine(pred);
  if (i < 0) throw new Error("NOT FOUND (insert anchor): " + label);
  lines.splice(i + 1, 0, ...newLines);
  console.log("OK insert after: " + label);
}
function insertAfterFunction(name, newLines, label) {
  const re = new RegExp("function\\s+" + name + "\\s*\\(");
  const s = findLine((l) => re.test(l));
  if (s < 0) throw new Error("NOT FOUND (insert fn anchor): " + label);
  let depth = 0, end = -1;
  for (let i = s; i < lines.length; i++) {
    const line = lines[i];
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
    }
    if (depth === 0 && i > s) { end = i; break; }
  }
  if (end < 0) throw new Error("NOT FOUND (insert fn end): " + label);
  lines.splice(end + 1, 0, ...newLines);
  console.log("OK insert after fn: " + label);
}

// ============ HTML ============
removeSingle((l) => l.includes("openManualReconcileBtn") && l.includes("<button"), "html manual button");
{
  const ms = findLine((l) => l.includes("modalBackdrop") && l.includes('id="manualReconcileModal"'));
  if (ms < 0) throw new Error("NOT FOUND: html manual modal start");
  const me = findLine((l) => l.includes("modalBackdrop") && l.includes('id="systemStatusModal"'), ms + 1);
  if (me < 0) throw new Error("NOT FOUND: html system modal start");
  lines.splice(ms, me - ms);
  console.log("OK html manual modal removed (kept system modal)");
}
removeSingle((l) => l.includes('id="systemManualDetail"'), "html system manual line");
replaceSingle((l) => l.includes('id="mysqlStatusBtn"'), '        <button class="syncButton" id="mysqlStatusBtn" type="button">系统状态</button>', "html mysql btn label");

// ============ JS state variables ============
removeSingle((l) => l.includes("let manualReconcileState = null"), "var manualReconcileState");
removeSingle((l) => l.includes("let manualReconcileLogSignature ="), "var manualReconcileLogSignature");
removeSingle((l) => l.includes("let manualReconcileFilter ="), "var manualReconcileFilter");
removeSingle((l) => l.includes("let manualReconcileClockTimer ="), "var manualReconcileClockTimer");
removeSingle((l) => l.includes("let manualLogPage ="), "var manualLogPage");
removeSingle((l) => l.includes("let manualLogTotalPages ="), "var manualLogTotalPages");
removeSingle((l) => l.includes("let manualLogTotal ="), "var manualLogTotal");
removeSingle((l) => l.includes("let manualLogAction ="), "var manualLogAction");
removeSingle((l) => l.includes("let manualLogPlatformId ="), "var manualLogPlatformId");
removeSingle((l) => l.includes("let manualLogTodaySummary ="), "var manualLogTodaySummary");

// ============ el bindings ============
removeSingle((l) => l.includes("openManualReconcileBtn: document.getElementById"), "el openManualReconcileBtn");
removeSingle((l) => l.includes("systemManualDetail: document.getElementById"), "el systemManualDetail");
removeBlockInclusive(
  (l) => l.includes("manualReconcileModal: document.getElementById"),
  (l) => l.includes("exportManualLogsBtn: document.getElementById"),
  "el manual bindings block"
);

// ============ renderSystemStatus ============
removeSingle((l) => l.includes("const manual = system.manual"), "rs const manual");
removeSingle((l) => l.includes("const manualRound = manual.round"), "rs const manualRound");
{
  const s = findLine((l) => l.includes("el.systemManualDetail,"));
  if (s < 0) throw new Error("NOT FOUND: setSystemLine manual anchor");
  let start = s;
  while (start > 0 && lines[start].trim() !== "setSystemLine(") start--;
  let end = s;
  while (end < lines.length && lines[end].trim() !== ");") end++;
  lines.splice(start, end - start + 1);
  console.log("OK setSystemLine manual block");
}
replaceSingle(
  (l) => l.includes("const errors = [sync.lastError, manual.lastError"),
  "      const errors = [sync.lastError, scrape.error, schedule.lastError].filter(Boolean);",
  "rs errors array"
);

// ============ renderCurrentUser ============
removeSingle((l) => l.includes('el.openManualReconcileBtn) el.openManualReconcileBtn.hidden = true;'), "rcu manual hidden true");
removeSingle((l) => l.includes('el.openManualReconcileBtn) el.openManualReconcileBtn.hidden = currentUser.role !== "admin";'), "rcu manual hidden admin");
removeSingle((l) => l.includes("el.manualReconcileModal) el.manualReconcileModal.hidden = true;"), "rcu manual modal hide");

// ============ sync panel helpers ============
{
  const s = findLine((l) => l.includes("function syncPanelElements(source) {"));
  if (s < 0) throw new Error("NOT FOUND: syncPanelElements");
  const e = findLine((l) => l.includes("function renderSyncPanelFilters(source) {"), s + 1);
  if (e < 0) throw new Error("NOT FOUND: renderSyncPanelFilters anchor");
  const replacement = [
    "    function syncPanelElements() {",
    "      return {",
    '        source: "realtime",',
    "        list: el.syncLogList,",
    "        tabs: el.syncLogActionTabs,",
    "        platformFilter: el.syncLogPlatformFilter,",
    "        status: el.syncLogsStatus,",
    "        prev: el.syncLogsPrevBtn,",
    "        next: el.syncLogsNextBtn,",
    "        pager: el.syncLogsPagerInfo,",
    "        summary: el.syncLogSummary,",
    "      };",
    "    }",
    "",
    "    function syncPanelStateValue(source, key) {",
    '      if (key === "page") return syncLogPage;',
    '      if (key === "totalPages") return syncLogTotalPages;',
    '      if (key === "total") return syncLogTotal;',
    '      if (key === "action") return syncLogAction;',
    '      if (key === "platformId") return syncLogPlatformId;',
    '      if (key === "summary") return syncLogTodaySummary;',
    '      return "";',
    "    }",
    "",
    "    function setSyncPanelState(source, patch) {",
    '      if ("page" in patch) syncLogPage = patch.page;',
    '      if ("totalPages" in patch) syncLogTotalPages = patch.totalPages;',
    '      if ("total" in patch) syncLogTotal = patch.total;',
    '      if ("action" in patch) syncLogAction = patch.action;',
    '      if ("platformId" in patch) syncLogPlatformId = patch.platformId;',
    '      if ("summary" in patch) syncLogTodaySummary = patch.summary;',
    "    }",
    "",
  ];
  lines.splice(s, e - s, ...replacement);
  console.log("OK sync panel helpers replaced");
}

// ============ manual functions ============
removeFunction("manualItemMatchesFilter", "fn manualItemMatchesFilter");
removeFunction("renderManualReconcileLogs", "fn renderManualReconcileLogs");
removeFunction("renderManualReconcile", "fn renderManualReconcile");
removeFunction("refreshManualReconcileStatus", "fn refreshManualReconcileStatus");
removeFunction("startManualReconcile", "fn startManualReconcile");
removeFunction("pauseManualReconcile", "fn pauseManualReconcile");
removeFunction("toggleManualReconcile", "fn toggleManualReconcile");
removeFunction("openManualReconcileModal", "fn openManualReconcileModal");
removeFunction("closeManualReconcileModal", "fn closeManualReconcileModal");
removeFunction("startManualReconcileClock", "fn startManualReconcileClock");

// ============ SSE ============
removeUntilTrimmed(
  (l) => l.includes('realtimeEventSource.addEventListener("manual-status"'),
  "});",
  "sse manual-status listener"
);
replaceBlock(
  (l) => l.includes('if (data.source === "manual") {'),
  (l) => l.includes('} else if (data.source === "realtime" || !data.source) {'),
  ['          if (data.source === "realtime" || !data.source) {'],
  "sse changes manual branch"
);

// ============ event bindings ============
removeSingle((l) => l.includes("el.openManualReconcileBtn.addEventListener"), "bind openManualReconcileBtn");
removeSingle((l) => l.includes("el.closeManualReconcileBtn.addEventListener"), "bind closeManualReconcileBtn");
removeSingle((l) => l.includes("el.manualReconcileToggleBtn.addEventListener"), "bind manualReconcileToggleBtn");
removeUntilTrimmed((l) => l.includes("el.manualReconcileTabs.addEventListener"), "});", "bind manualReconcileTabs");
removeSingle((l) => l.includes("el.manualLogPlatformFilter.addEventListener"), "bind manualLogPlatformFilter");
removeSingle((l) => l.includes("el.manualLogsPrevBtn.addEventListener"), "bind manualLogsPrevBtn");
removeSingle((l) => l.includes("el.manualLogsNextBtn.addEventListener"), "bind manualLogsNextBtn");
removeSingle((l) => l.includes("el.exportManualLogsBtn.addEventListener"), "bind exportManualLogsBtn");
removeUntilTrimmed((l) => l.includes("el.manualReconcileLogList.addEventListener"), "});", "bind manualReconcileLogList");
removeUntilTrimmed(
  (l) => l.includes('document.getElementById("manualReconcileModal").addEventListener'),
  "});",
  "bind manual modal backdrop"
);
removeSingle(
  (l) => l.includes('document.getElementById("manualReconcileModal").hidden) return closeManualReconcileModal();'),
  "bind escape manual modal"
);

// ============ init ============
removeSingle((l) => l.trim() === "refreshManualReconcileStatus();", "init refreshManualReconcileStatus");
removeSingle((l) => l.trim() === "startManualReconcileClock();", "init startManualReconcileClock");

// ============ additions: system status auto monitor ============
insertAfter(
  (l) => l.includes("let realtimeClockTimer = 0;"),
  ["    let systemStatusMonitorTimer = 0;"],
  "var systemStatusMonitorTimer"
);
insertAfterFunction(
  "startRealtimeClock",
  [
    "",
    "    function startSystemStatusMonitor() {",
    "      clearInterval(systemStatusMonitorTimer);",
    "      systemStatusMonitorTimer = setInterval(() => {",
    "        if (document.hidden) return;",
    "        if (!el.mysqlStatusBtn || el.mysqlStatusBtn.disabled) return;",
    "        loadSystemStatus({ silent: true });",
    "      }, 30000);",
    "    }",
  ],
  "fn startSystemStatusMonitor"
);
insertAfter(
  (l) => l.trim() === "connectRealtimeEvents();",
  [
    "        loadSystemStatus({ silent: true });",
    "        startSystemStatusMonitor();",
  ],
  "init auto system status"
);

// ============ account modal optimization ============
replaceSingleWithLines(
  (l) => l.trim() === "await loadAdminUsers({ silent: true });",
  [
    "        const targetUser = adminUsers.find((item) => String(item.id) === String(userId));",
    "        if (targetUser) {",
    "          targetUser.permissions = permissions;",
    "          renderAdminUsers();",
    "        } else {",
    "          await loadAdminUsers({ silent: true });",
    "        }",
  ],
  "perm local update"
);
replaceSingleWithLines(
  (l) => l.includes('document.getElementById("adminUserSearchInput").addEventListener("input", renderAdminUsers);'),
  [
    "      var adminUserSearchDebounceTimer = 0;",
    '      document.getElementById("adminUserSearchInput").addEventListener("input", function() {',
    "        clearTimeout(adminUserSearchDebounceTimer);",
    "        adminUserSearchDebounceTimer = setTimeout(renderAdminUsers, 180);",
    "      });",
  ],
  "admin user search debounce"
);

const out = lines.join("\n");
fs.writeFileSync(absolute, out, "utf8");
console.log("WROTE: " + absolute + " lines=" + lines.length);

// verification: count leftover manual references
const manualRe = /manualReconcile|ManualReconcile|manualLog|systemManualDetail|manual-status|manual-reconcile|openManualReconcileBtn/;
let leftover = 0;
for (let i = 0; i < lines.length; i++) {
  if (manualRe.test(lines[i])) {
    leftover++;
    console.log("LEFTOVER " + (i + 1) + ": " + lines[i].slice(0, 200));
  }
}
if (leftover) throw new Error("Leftover manual references: " + leftover);
console.log("VERIFY: no manual references remain");