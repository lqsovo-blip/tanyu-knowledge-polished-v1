import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";

const root = process.cwd();
const htmlPath = path.join(root, "outputs", "tanyu_knowledge_qa_browser.html");
const cookiePresetPath = path.join(root, "work", "tanyu_cookie_presets.local.json");
const scrapeSchedulePath = path.join(root, "work", "tanyu_scrape_schedule.local.json");
const realtimeSyncPath = path.join(root, "work", "tanyu_realtime_sync.local.json");
const manualReconcilePath = path.join(root, "work", "tanyu_manual_reconcile.local.json");
const realtimeDbPath = path.join(root, "work", "tanyu_realtime_sync.sqlite");
const usersPath = path.join(root, "work", "tanyu_users.local.json");
const sessionsPath = path.join(root, "work", "tanyu_sessions.local.json");
const operationLogsPath = path.join(root, "work", "tanyu_operation_logs.local.json");
const modelConfigPath = path.join(root, "work", "tanyu_model_config.local.json");
const tanyuApiBase = "https://agent.tanyuai.com";
const sessionCookieName = "tanyu_local_session";
const sessionMaxAgeSeconds = 7 * 24 * 60 * 60;
const defaultAdminId = "吕青山";
const defaultAdminPassword = "lqs1230.";
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || "127.0.0.1";
const config = {
  apiKey: process.env.OPENAI_API_KEY || "",
  model: process.env.OPENAI_MODEL || "deepseek-chat",
  baseUrl: normalizeBaseUrl(process.env.OPENAI_BASE_URL || "https://api.deepseek.com/v1"),
};
let scrapeJob = null;
let scrapeScheduleTimer = null;
let realtimeSyncTimer = null;
let realtimeSyncRunning = false;
let manualReconcileTimer = null;
let manualReconcileGeneration = 0;
let realtimeSyncDb = null;
let realtimeSyncGeneration = 0;
const realtimeClients = new Map();
const scrapeScheduleIntervalMs = 10 * 60 * 1000;
const realtimeSyncIntervalMs = 3000;
const manualReconcileIntervalMs = 8000;
const realtimeNewestPageSize = 60;
const realtimeDeleteScanIntervalMs = 30 * 60 * 1000;
const realtimeDeleteScanPagesPerCycle = 3;
const realtimeDeleteScanPageSize = 200;
const realtimeSyncLogItemLimit = 100;
const realtimeSyncLogKeep = 200;
const logRetentionMs = 3 * 24 * 60 * 60 * 1000;
const operationLogPageSize = 20;
const scrapeSchedule = {
  enabled: false,
  mode: "single",
  presetId: "",
  presetIds: [],
  intervalMs: scrapeScheduleIntervalMs,
  nextRunAt: null,
  lastRunAt: null,
  lastError: "",
  lastSkippedAt: null,
  lastSkippedReason: "",
};
const realtimeSync = {
  enabled: false,
  intervalMs: realtimeSyncIntervalMs,
  presetIds: [],
  platformLabels: [],
  nextRunAt: null,
  lastSyncAt: null,
  lastDeleteCheckAt: null,
  lastError: "",
  running: false,
  currentPlatform: "",
  round: { added: 0, updated: 0, deleted: 0 },
};
const manualReconcile = {
  enabled: false,
  intervalMs: manualReconcileIntervalMs,
  nextRunAt: null,
  lastRunAt: null,
  lastError: "",
  running: false,
  round: { added: 0, updated: 0, deleted: 0 },
};
const realtimeDeleteScan = {
  presetKey: "",
  scanId: "",
  platformIndex: 0,
  platformId: "",
  platformLabel: "",
  cursor: null,
  pagesScanned: 0,
  cardsSeen: 0,
  startedAt: null,
  lastCompletedAt: null,
};
const realtimeBaseline = {
  seeding: false,
  seededAt: null,
  lastError: "",
};

const knownPlatformLabels = {
  "2605315603630915736": "天猫1",
  "2605315603630915743": "天猫2",
  "2605315603630915722": "抖音",
  "2605315603630915729": "京东",
  "1901419852011174006": "拼多多",
};

const knownOutputPrefixes = {
  "2605315603630915736": "tanyu_knowledge",
};

const requiredCookieNames = [
  "tanyu-account-id",
  "tanyu-agent-account",
  "tanyu-group-account",
  "tanyu-group-id",
];

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function hashPassword(password, salt = randomBytes(16).toString("hex")) {
  return `${salt}:${sha256(`${salt}:${password}`)}`;
}

function verifyPassword(password, storedHash) {
  const [salt, expected] = String(storedHash || "").split(":");
  if (!salt || !expected) return false;
  const actual = sha256(`${salt}:${password}`);
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

async function readJsonFile(file, fallback) {
  try {
    const text = await readFile(file, "utf8");
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
}

function cleanText(value) {
  return String(value ?? "").replace(/\u00a0/g, " ").trim();
}

function pickKnowledgeTitle(card) {
  const candidates = [
    card?.title,
    card?.cardTitle,
    card?.knowledgeTitle,
    card?.knowledgeName,
    card?.cardName,
    card?.name,
    card?.basicInfo?.title,
    card?.basicInfo?.name,
    card?.baseInfo?.title,
    card?.baseInfo?.name,
    card?.detail?.title,
    card?.detail?.name,
  ];
  for (const value of candidates) {
    const title = cleanText(value);
    if (title) return title;
  }
  return "";
}

function publicUser(user, { includePassword = false } = {}) {
  if (!user) return null;
  const result = {
    id: user.id,
    name: user.name || user.id,
    role: user.role === "admin" ? "admin" : "platform",
    permissions: Array.isArray(user.permissions) ? user.permissions.map(String) : [],
    createdAt: user.createdAt || "",
    createdBy: user.createdBy || "",
  };
  if (includePassword) {
    result.password = user.passwordPlain || "";
    result.hasPasswordRecord = Boolean(user.passwordPlain);
  }
  return result;
}

async function loadUsers() {
  const data = await readJsonFile(usersPath, { users: [] });
  const users = Array.isArray(data) ? data : data.users || [];
  let changed = false;
  const normalized = users
    .filter((user) => user && user.id)
    .map((user) => ({
      id: String(user.id).trim(),
      name: String(user.name || user.realName || user.id).trim(),
      role: user.role === "admin" ? "admin" : "platform",
      passwordHash: String(user.passwordHash || ""),
      passwordPlain: typeof user.passwordPlain === "string" ? user.passwordPlain : "",
      createdAt: user.createdAt || new Date().toISOString(),
      createdBy: user.createdBy || "",
      permissions: Array.isArray(user.permissions) ? user.permissions.map(String) : (user.role === "admin" ? [] : []),
    }))
    .filter((user) => user.id && user.passwordHash);

  for (const user of normalized) {
    if (user.id === defaultAdminId && !user.passwordPlain) {
      user.passwordPlain = defaultAdminPassword;
      changed = true;
    }
  }

  if (!normalized.some((user) => user.id === defaultAdminId)) {
    normalized.push({
      id: defaultAdminId,
      name: defaultAdminId,
      role: "admin",
      passwordHash: hashPassword(defaultAdminPassword),
      passwordPlain: defaultAdminPassword,
      createdAt: new Date().toISOString(),
      createdBy: "system",
    });
    changed = true;
  }

  if (changed) await saveUsers(normalized);
  return normalized;
}

async function saveUsers(users) {
  await writeFile(usersPath, JSON.stringify({ users }, null, 2), "utf8");
}

async function loadSessions() {
  const data = await readJsonFile(sessionsPath, { sessions: [] });
  const rows = Array.isArray(data) ? data : data.sessions || [];
  const now = Date.now();
  return rows
    .filter((session) => session?.token && session?.userId && new Date(session.expiresAt).getTime() > now)
    .map((session) => ({
      token: String(session.token),
      userId: String(session.userId),
      createdAt: session.createdAt || new Date().toISOString(),
      expiresAt: session.expiresAt,
    }));
}

async function saveSessions(sessions) {
  await writeFile(sessionsPath, JSON.stringify({ sessions }, null, 2), "utf8");
}

function parseCookies(req) {
  const pairs = String(req.headers.cookie || "").split(/;\s*/).filter(Boolean);
  const cookies = new Map();
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    cookies.set(pair.slice(0, index), decodeURIComponent(pair.slice(index + 1)));
  }
  return cookies;
}

function sessionCookie(token) {
  return `${sessionCookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${sessionMaxAgeSeconds}`;
}

function expiredSessionCookie() {
  return `${sessionCookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

async function currentUser(req) {
  const token = parseCookies(req).get(sessionCookieName);
  if (!token) return null;
  const [users, sessions] = await Promise.all([loadUsers(), loadSessions()]);
  const session = sessions.find((item) => item.token === token);
  if (!session) return null;
  return users.find((user) => user.id === session.userId) || null;
}

async function createSession(user) {
  const sessions = await loadSessions();
  const token = randomBytes(32).toString("hex");
  sessions.push({
    token,
    userId: user.id,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + sessionMaxAgeSeconds * 1000).toISOString(),
  });
  await saveSessions(sessions);
  return token;
}

async function destroySession(req) {
  const token = parseCookies(req).get(sessionCookieName);
  if (!token) return;
  const sessions = await loadSessions();
  await saveSessions(sessions.filter((session) => session.token !== token));
}

function requireLoggedIn(res, user) {
  if (user) return true;
  sendJson(res, 401, { ok: false, error: "请先登录后再操作。" });
  return false;
}

function requireAdmin(res, user) {
  if (!requireLoggedIn(res, user)) return false;
  if (user.role === "admin") return true;
  sendJson(res, 403, { ok: false, error: "需要管理员权限。" });
  return false;
}

async function registerUser(payload, adminUser) {
  const id = String(payload.id || payload.realName || payload.name || "").trim();
  const password = String(payload.password || "");
  const role = payload.role === "admin" ? "admin" : "platform";
  if (!id) throw new Error("请填写实名 ID。");
  if (!password) throw new Error("请填写密码。");

  const users = await loadUsers();
  if (users.some((user) => user.id === id)) throw new Error("这个实名 ID 已经注册。");
  const user = {
    id,
    name: id,
    role,
    passwordHash: hashPassword(password),
    passwordPlain: password,
    permissions: Array.isArray(payload.permissions) ? payload.permissions.map(String) : [],
    createdAt: new Date().toISOString(),
    createdBy: adminUser?.id || "system",
  };
  users.push(user);
  await saveUsers(users);
  return publicUser(user);
}

async function resetUserPassword(payload, adminUser) {
  const id = String(payload.id || "").trim();
  const password = String(payload.password || "");
  if (!id) throw new Error("请选择要重置密码的账号。");
  if (!password) throw new Error("请填写新密码。");

  const users = await loadUsers();
  const user = users.find((item) => item.id === id);
  if (!user) throw new Error("没有找到这个账号。");
  user.passwordHash = hashPassword(password);
  user.passwordPlain = password;
  user.passwordUpdatedAt = new Date().toISOString();
  user.passwordUpdatedBy = adminUser?.id || "system";
  await saveUsers(users);
  return publicUser(user, { includePassword: true });
}

async function loadOperationLogs() {
  const data = await readJsonFile(operationLogsPath, { logs: [] });
  const rawLogs = (Array.isArray(data) ? data : data.logs || []).filter(Boolean);
  const logs = pruneOperationLogs(rawLogs);
  if (logs.length !== rawLogs.length) {
    await writeFile(operationLogsPath, JSON.stringify({ logs }, null, 2), "utf8");
  }
  return logs;
}

async function saveOperationLogs(logs) {
  await writeFile(operationLogsPath, JSON.stringify({ logs: pruneOperationLogs(logs) }, null, 2), "utf8");
}

function logRetentionCutoffMs() {
  return Date.now() - logRetentionMs;
}

function pruneOperationLogs(logs) {
  const cutoff = logRetentionCutoffMs();
  return (Array.isArray(logs) ? logs : []).filter((log) => {
    const at = Date.parse(log?.at || "");
    return Number.isFinite(at) && at >= cutoff;
  });
}

function operationLogKind(log) {
  const action = String(log?.action || "");
  if (action.includes("added")) return "added";
  if (action.includes("deleted")) return "deleted";
  if (action.includes("updated") || action === "apply_tanyu_config") return "updated";
  const label = String(log?.actionLabel || "");
  if (label.includes("新增")) return "added";
  if (label.includes("删除")) return "deleted";
  if (label.includes("修改") || label.includes("配置")) return "updated";
  return "";
}

function startOfShanghaiTodayMs() {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const year = Number(parts.find((part) => part.type === "year")?.value || 0);
  const month = Number(parts.find((part) => part.type === "month")?.value || 1);
  const day = Number(parts.find((part) => part.type === "day")?.value || 1);
  return Date.UTC(year, month - 1, day, -8, 0, 0, 0);
}

function todayOperationSummary(logs) {
  const start = startOfShanghaiTodayMs();
  const summary = { added: 0, updated: 0, deleted: 0, total: 0 };
  for (const log of logs) {
    const at = Date.parse(log?.at || "");
    if (!Number.isFinite(at) || at < start) continue;
    const kind = operationLogKind(log);
    if (kind === "added") summary.added += 1;
    if (kind === "updated") summary.updated += 1;
    if (kind === "deleted") summary.deleted += 1;
    if (kind) summary.total += 1;
  }
  return summary;
}

function filterOperationLogs(logs, { userId = "", platformId = "", action = "" } = {}) {
  const normalizedAction = action === "added" || action === "updated" || action === "deleted" ? action : "";
  return logs.filter((log) => {
    if (userId && log.userId !== userId) return false;
    if (platformId && String(log.platformId || "") !== platformId) return false;
    if (normalizedAction && operationLogKind(log) !== normalizedAction) return false;
    return true;
  });
}

function normalizeSyncLogSource(source = "") {
  return source === "manual" ? "manual" : "realtime";
}

function filterSyncDetailLogs(logs, { source = "realtime", platformId = "", action = "" } = {}) {
  const normalizedSource = normalizeSyncLogSource(source);
  return filterOperationLogs(
    logs.filter((log) => String(log?.source || "") === normalizedSource),
    { platformId, action },
  );
}

function operationLogActionLabel(log) {
  const kind = operationLogKind(log);
  if (kind === "added") return "新增知识卡片";
  if (kind === "updated") return log?.actionLabel || "修改知识卡片";
  if (kind === "deleted") return "删除知识卡片";
  return log?.actionLabel || "操作记录";
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function operationLogsCsv(logs, summary, filters = {}) {
  const rows = [
    ["导出范围", "近三天"],
    ["日志类型", filters.sourceLabel || "操作记录"],
    ["筛选动作", filters.action || "全部"],
    ["筛选平台", filters.platformLabel || filters.platformId || "全部平台"],
    ["今日新增", summary.added, "今日修改", summary.updated, "今日删除", summary.deleted],
    [],
    ["时间", "动作", "来源", "实名ID", "账号类型", "平台", "知识ID", "知识卡片", "片段ID", "修改前", "修改后", "摘要"],
  ];
  for (const log of logs) {
    rows.push([
      log.at || "",
      operationLogActionLabel(log),
      log.sourceLabel || operationSourceLabel(log.source || ""),
      log.userId || "",
      log.role || "",
      log.platformLabel || log.platformId || "",
      log.cardId || "",
      log.cardTitle || "",
      log.chunkId || "",
      log.beforePreview || "",
      log.afterPreview || "",
      log.summary || "",
    ]);
  }
  return "\ufeff" + rows.map((row) => row.map(csvCell).join(",")).join("\r\n");
}

function operationSourceLabel(source = "") {
  if (source === "manual") return "手工实时对账";
  if (source === "scrape") return "抓取同步";
  if (source === "config") return "用户配置";
  if (source === "realtime") return "实时同步";
  return "系统同步";
}

function knowledgeActionLabel(type = "") {
  if (type === "added") return "新增知识卡片";
  if (type === "updated") return "修改知识卡片";
  if (type === "deleted") return "删除知识卡片";
  return "同步知识卡片";
}

function knowledgeActionVerb(type = "") {
  if (type === "added") return "新增了";
  if (type === "updated") return "修改了";
  if (type === "deleted") return "删除了";
  return "同步了";
}

function previewFromRealtimeChange(change) {
  const item = change?.card?.item || {};
  return cleanText(item.a || item.preview || item.q || change?.card?.cardTitle || "").slice(0, 220);
}

function operationLogFromRealtimeChange(change, { source = "realtime", at = new Date().toISOString() } = {}) {
  const type = change?.type || "";
  const card = change?.card || {};
  const item = card.item || {};
  const cardTitle = cleanText(card.cardTitle || item.cardTitle || item.q || item.preview || "");
  const platformLabel = cleanText(card.platformLabel || item.platformLabel || "");
  const cardId = card.cardId || item.cardId || "";
  const sourceLabel = operationSourceLabel(source);
  const actionLabel = knowledgeActionLabel(type);
  const hasExplicitAfter = Object.prototype.hasOwnProperty.call(change || {}, "afterPreview")
    || Object.prototype.hasOwnProperty.call(change || {}, "afterText");
  const currentPreview = cleanText(
    type === "updated" && hasExplicitAfter
      ? (change.afterText || change.afterPreview)
      : (change?.afterText || change?.afterPreview || previewFromRealtimeChange(change)),
  ).slice(0, 6000);
  let beforePreview = type === "deleted"
    ? cleanText(change?.beforeText || change?.beforePreview || currentPreview).slice(0, 6000)
    : cleanText(change?.beforeText || change?.beforePreview || "").slice(0, 6000);
  let afterPreview = type === "deleted" ? "" : currentPreview;
  if (type === "updated") {
    if (!beforePreview && afterPreview) beforePreview = "原历史版本中无对应片段（本次新增片段）";
    if (beforePreview && !afterPreview) afterPreview = "当前版本中无对应片段（本次删除片段）";
    if (!beforePreview && !afterPreview) {
      beforePreview = "系统未返回可对比内容";
      afterPreview = "系统未返回可对比内容";
    }
  }
  return {
    id: randomUUID(),
    at,
    userId: "system-sync",
    name: sourceLabel,
    role: "system",
    action: type ? `knowledge_${type}` : "knowledge_synced",
    actionLabel,
    source,
    sourceLabel,
    platformId: card.platformId || item.platformId || "",
    platformLabel,
    cardId,
    cardTitle,
    pairNo: "",
    chunkId: change?.chunkId || "",
    chunkIndex: change?.chunkIndex ?? "",
    summary: `${sourceLabel}${knowledgeActionVerb(type)}知识卡片 ${cardTitle || cardId}`,
    beforePreview,
    afterPreview,
  };
}

async function appendRealtimeOperationLogs(changes, { source = "realtime", at = new Date().toISOString() } = {}) {
  const important = (Array.isArray(changes) ? changes : []).filter((change) =>
    change?.type === "added" || change?.type === "updated" || change?.type === "deleted"
  );
  if (!important.length) return [];
  const logs = await loadOperationLogs();
  const entries = important.map((change) => operationLogFromRealtimeChange(change, { source, at }));
  logs.push(...entries);
  await saveOperationLogs(logs.slice(-10000));
  return entries;
}

async function appendOperationLog(user, payload, result) {
  const item = payload?.item || {};
  const pair = payload?.pair || {};
  const cardTitle = String(item.cardTitle || result.cardTitle || "").trim();
  const platformLabel = String(result.platformLabel || item.platformLabel || "").trim();
  const logs = await loadOperationLogs();
  const entry = {
    id: randomUUID(),
    at: new Date().toISOString(),
    userId: user.id,
    name: user.name || user.id,
    role: user.role === "admin" ? "admin" : "platform",
    action: "knowledge_updated",
    actionLabel: "配置到探域后台",
    source: "config",
    sourceLabel: operationSourceLabel("config"),
    platformId: result.platformId || item.platformId || "",
    platformLabel,
    cardId: result.cardId || item.cardId || "",
    cardTitle,
    pairNo: pair.pairNo || "",
    chunkId: result.chunkId || pair.chunkId || "",
    chunkIndex: pair.chunkIndex || "",
    summary: `${user.name || user.id} 修改了知识卡片 ${cardTitle || result.cardId || item.cardId || ""}`,
    beforePreview: result.beforePreview || "",
    afterPreview: result.afterPreview || "",
  };
  logs.push(entry);
  await saveOperationLogs(logs.slice(-10000));
  return entry;
}

function recordConfigVersion(user, payload, result, log) {
  const beforeText = cleanText(result.beforePreview || "");
  const afterText = cleanText(result.afterPreview || "");
  const item = payload?.item || {};
  const db = realtimeDb();
  db.prepare(`
    INSERT INTO card_versions
      (created_at, source, type, platform_id, platform_label, card_id, card_title, chunk_id, chunk_index,
       before_text, after_text, before_hash, after_hash, before_raw_json, after_raw_json, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    log?.at || new Date().toISOString(),
    "config",
    "updated",
    result.platformId || item.platformId || "",
    result.platformLabel || item.platformLabel || "",
    result.cardId || item.cardId || "",
    result.cardTitle || item.cardTitle || "",
    result.chunkId || payload?.pair?.chunkId || "",
    payload?.pair?.chunkIndex ?? "",
    beforeText,
    afterText,
    textHash(beforeText),
    textHash(afterText),
    "",
    "",
    `配置写回用户：${user?.name || user?.id || ""}`,
  );
}

function loginHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>探域知识库工作台登录</title>
  <style>
    :root { color-scheme: light; --text:#17202a; --muted:#6b7280; --line:#d8dee8; --blue:#2563eb; --blue-soft:#eef5ff; --green:#087443; --green-soft:#e8f7ee; --red:#b42318; --red-soft:#fff0ed; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #f4f7fb; color: var(--text); font-family: "Microsoft YaHei", "PingFang SC", Arial, sans-serif; }
    .loginShell { width: min(420px, calc(100vw - 32px)); border: 1px solid var(--line); border-radius: 8px; background: #fff; box-shadow: 0 18px 50px rgba(15, 23, 32, 0.12); padding: 24px; }
    h1 { margin: 0 0 6px; font-size: 22px; }
    p { margin: 0 0 20px; color: var(--muted); line-height: 1.55; }
    form { display: grid; gap: 12px; }
    label { display: grid; gap: 6px; color: var(--muted); font-size: 13px; }
    input { width: 100%; border: 1px solid var(--line); border-radius: 8px; padding: 10px 11px; font-size: 15px; outline: none; }
    input:focus { border-color: var(--blue); box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.14); }
    button { border: 1px solid var(--blue); border-radius: 8px; background: var(--blue); color: #fff; padding: 10px 12px; font-weight: 700; cursor: pointer; }
    button:disabled { opacity: 0.68; cursor: wait; }
    .status { min-height: 22px; color: var(--muted); font-size: 13px; }
    .status.ok { color: var(--green); }
    .status.error { color: var(--red); }
    .loginNotice { position: fixed; left: 50%; top: 24px; transform: translateX(-50%) translateY(-8px); min-width: 280px; border: 1px solid #b9dfc9; border-radius: 8px; background: var(--green-soft); color: var(--green); padding: 10px 14px; text-align: center; font-size: 14px; font-weight: 700; box-shadow: 0 12px 32px rgba(8, 116, 67, 0.16); opacity: 0; pointer-events: none; transition: opacity 0.16s ease, transform 0.16s ease; }
    .loginNotice.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  </style>
</head>
<body>
  <main class="loginShell">
    <h1>探域知识库工作台</h1>
    <p>请先登录。账号注册由管理员完成，注册账号使用实名 ID。</p>
    <form id="loginForm">
      <label>实名 ID<input id="loginId" autocomplete="username" required></label>
      <label>密码<input id="loginPassword" type="password" autocomplete="current-password" required></label>
      <button id="loginBtn" type="submit">登录</button>
      <div class="status" id="loginStatus"></div>
    </form>
  </main>
  <div class="loginNotice" id="loginNotice">已进入 OA 知识库配置后台</div>
  <script>
    const form = document.getElementById("loginForm");
    const statusNode = document.getElementById("loginStatus");
    const button = document.getElementById("loginBtn");
    const notice = document.getElementById("loginNotice");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      button.disabled = true;
      button.textContent = "登录中...";
      statusNode.className = "status";
      statusNode.textContent = "正在登录，请稍候...";
      notice.classList.remove("show");
      try {
        const response = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: document.getElementById("loginId").value.trim(),
            password: document.getElementById("loginPassword").value,
          }),
        });
        const data = await response.json();
        if (!response.ok || !data.ok) throw new Error(data.error || "登录失败");
        button.textContent = "已登录";
        statusNode.className = "status ok";
        statusNode.textContent = "已登录，正在进入 OA 知识库配置后台...";
        notice.classList.add("show");
        setTimeout(() => location.replace("/"), 1200);
      } catch (error) {
        statusNode.className = "status error";
        button.disabled = false;
        statusNode.textContent = "登录失败：" + (error.message || "账号或密码不正确");
        button.textContent = "登录";
      }
    });
  </script>
</body>
</html>`;
}

function normalizeBaseUrl(value) {
  return String(value || "https://api.deepseek.com/v1").trim().replace(/\/+$/, "");
}

function keyPreview(value) {
  if (!value) return "";
  return "已配置";
}

async function loadModelConfig() {
  const data = await readJsonFile(modelConfigPath, {});
  if (!process.env.OPENAI_BASE_URL && typeof data.baseUrl === "string" && data.baseUrl.trim()) {
    config.baseUrl = normalizeBaseUrl(data.baseUrl);
  }
  if (!process.env.OPENAI_MODEL && typeof data.model === "string" && data.model.trim()) {
    config.model = data.model.trim();
  }
  if (!process.env.OPENAI_API_KEY && typeof data.apiKey === "string" && data.apiKey.trim()) {
    config.apiKey = data.apiKey.trim();
  }
}

async function persistModelConfig() {
  await writeFile(
    modelConfigPath,
    JSON.stringify({
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: config.apiKey,
      updatedAt: new Date().toISOString(),
    }, null, 2),
    "utf8",
  );
}

function outputPrefixFor(platformId) {
  return knownOutputPrefixes[platformId] || `tanyu_knowledge_platform_${platformId}`;
}


function parseCookieString(cookieString) {
  const map = {};
  for (const part of String(cookieString || "").split(";")) {
    const trimmed = part.trim();
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) continue;
    map[trimmed.slice(0, eqIndex).trim()] = trimmed.slice(eqIndex + 1).trim();
  }
  return map;
}

function cookieInputFromPreset(preset) {
  const cookie = String(preset.cookie || "").trim();
  if (cookie) return cookie;
  return requiredCookieNames
    .map((name) => (preset[name] ? `${name}=${preset[name]}` : ""))
    .filter(Boolean)
    .join("; ");
}

function configCookieInputFromPreset(preset) {
  return String(preset.configCookie || "").trim() || cookieInputFromPreset(preset);
}

function extensionCookieInputFromPreset(preset) {
  return String(preset.extensionCookie || "").trim() || configCookieInputFromPreset(preset);
}

async function loadCookiePresets() {
  let data = null;
  try {
    data = JSON.parse(await readFile(cookiePresetPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }

  const rows = Array.isArray(data) ? data : data.presets || [];
  return rows.map((preset, index) => {
    const normalized = normalizeCookieInput(cookieInputFromPreset(preset));
    const hasConfigCookie = Boolean(String(preset.configCookie || "").trim());
    // Defensive: if configCookie is unparseable, don't crash the whole load.
    // hasConfigCookie stays derived from the raw file value.
    let configCookie = "";
    try {
      configCookie = normalizeCookieInput(configCookieInputFromPreset(preset)).cookie;
    } catch (_) {
      // leave configCookie empty - hasConfigCookie already reflects raw file state
    }
    const platformId = String(preset.platformId || normalized.platformId || "").trim();
    const id = String(preset.id || platformId || `preset-${index + 1}`).trim();
    const label = String(preset.label || knownPlatformLabels[platformId] || platformId || id).trim();
    return {
      id,
      label,
      platformId,
      cookie: normalized.cookie,
      configCookie,
      hasConfigCookie,
      extensionCookie: String(preset.extensionCookie || "").trim(),
      hasExtensionCookie: Boolean(String(preset.extensionCookie || "").trim()),
    };
  });
}

async function saveCookiePresets(presets) {
  let data = null;
  try { data = JSON.parse(await readFile(cookiePresetPath, "utf8")); } catch (e) { data = { presets }; }
  const rows = Array.isArray(data) ? data : (data.presets || []);
  // ???presets ???????????? id ??? rows ????
  for (const p of (presets || [])) {
    const idx = rows.findIndex(r => String(r.id || r.platformId || "") === String(p.id || p.platformId || ""));
    if (idx >= 0) {
      // Only overwrite configCookie if caller explicitly provides a non-empty value
      if (typeof p.configCookie === "string" && p.configCookie.trim()) {
        rows[idx].configCookie = p.configCookie.trim();
      }
      // Only overwrite hasConfigCookie if caller explicitly sets it
      if (p.hasConfigCookie !== undefined) {
        rows[idx].hasConfigCookie = Boolean(p.hasConfigCookie);
      }
      if (p.extensionCookie !== undefined) rows[idx].extensionCookie = p.extensionCookie || "";
      rows[idx].hasExtensionCookie = Boolean(Boolean(p.hasExtensionCookie || p.extensionCookie));
    }
  }
  const out = Array.isArray(data) ? rows : { ...data, presets: rows };
  await writeFile(cookiePresetPath, JSON.stringify(out, null, 2), "utf8");
}

function publicCookiePreset(preset) {
  return {
    id: preset.id,
    label: preset.label,
    platformId: preset.platformId,
    hasConfigCookie: Boolean(preset.hasConfigCookie),
  };
}

function realtimeDb() {
  if (realtimeSyncDb) return realtimeSyncDb;
  realtimeSyncDb = new DatabaseSync(realtimeDbPath);
  realtimeSyncDb.exec(`
    CREATE TABLE IF NOT EXISTS cards (
      platform_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      title TEXT,
      updated_at TEXT,
      version TEXT,
      hash TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      scan_id TEXT,
      raw_json TEXT NOT NULL,
      PRIMARY KEY (platform_id, card_id)
    );
    CREATE INDEX IF NOT EXISTS idx_cards_platform_deleted ON cards(platform_id, deleted);
    CREATE TABLE IF NOT EXISTS live_changes (
      platform_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      type TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      change_json TEXT NOT NULL,
      PRIMARY KEY (platform_id, card_id)
    );
    CREATE INDEX IF NOT EXISTS idx_live_changes_changed_at ON live_changes(changed_at);
    CREATE TABLE IF NOT EXISTS sync_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'realtime',
      added_count INTEGER NOT NULL DEFAULT 0,
      updated_count INTEGER NOT NULL DEFAULT 0,
      deleted_count INTEGER NOT NULL DEFAULT 0,
      items_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS card_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'realtime',
      type TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      platform_label TEXT,
      card_id TEXT NOT NULL,
      card_title TEXT,
      chunk_id TEXT,
      chunk_index TEXT,
      before_text TEXT,
      after_text TEXT,
      before_hash TEXT,
      after_hash TEXT,
      before_raw_json TEXT,
      after_raw_json TEXT,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_card_versions_lookup ON card_versions(platform_id, card_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_card_versions_chunk ON card_versions(platform_id, card_id, chunk_id);
  `);
  try {
    realtimeSyncDb.exec("ALTER TABLE cards ADD COLUMN scan_id TEXT");
  } catch (error) {
    if (!/duplicate column/i.test(String(error?.message || error))) throw error;
  }
  try {
    realtimeSyncDb.exec("ALTER TABLE sync_logs ADD COLUMN source TEXT NOT NULL DEFAULT 'realtime'");
  } catch (error) {
    if (!/duplicate column/i.test(String(error?.message || error))) throw error;
  }
  return realtimeSyncDb;
}

async function loadRealtimeSyncState() {
  try {
    const data = JSON.parse(await readFile(realtimeSyncPath, "utf8"));
    realtimeSync.enabled = Boolean(data.enabled);
    realtimeSync.presetIds = Array.isArray(data.presetIds)
      ? data.presetIds.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    realtimeSync.intervalMs = realtimeSyncIntervalMs;
    realtimeSync.nextRunAt = data.nextRunAt || null;
    realtimeSync.lastSyncAt = data.lastSyncAt || null;
    realtimeSync.lastDeleteCheckAt = data.lastDeleteCheckAt || null;
    realtimeSync.lastError = data.lastError || "";
    realtimeSync.round = data.round || { added: 0, updated: 0, deleted: 0 };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function saveRealtimeSyncState() {
  await writeFile(
    realtimeSyncPath,
    JSON.stringify({
      enabled: realtimeSync.enabled,
      presetIds: realtimeSync.presetIds,
      intervalMs: realtimeSync.intervalMs,
      nextRunAt: realtimeSync.nextRunAt,
      lastSyncAt: realtimeSync.lastSyncAt,
      lastDeleteCheckAt: realtimeSync.lastDeleteCheckAt,
      lastError: realtimeSync.lastError,
      round: realtimeSync.round,
    }, null, 2),
    "utf8",
  );
}

async function loadManualReconcileState() {
  try {
    const data = JSON.parse(await readFile(manualReconcilePath, "utf8"));
    manualReconcile.enabled = Boolean(data.enabled);
    manualReconcile.intervalMs = manualReconcileIntervalMs;
    manualReconcile.nextRunAt = data.nextRunAt || null;
    manualReconcile.lastRunAt = data.lastRunAt || null;
    manualReconcile.lastError = data.lastError || "";
    manualReconcile.round = data.round || { added: 0, updated: 0, deleted: 0 };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function saveManualReconcileState() {
  await writeFile(
    manualReconcilePath,
    JSON.stringify({
      enabled: manualReconcile.enabled,
      intervalMs: manualReconcile.intervalMs,
      nextRunAt: manualReconcile.nextRunAt,
      lastRunAt: manualReconcile.lastRunAt,
      lastError: manualReconcile.lastError,
      round: manualReconcile.round,
    }, null, 2),
    "utf8",
  );
}

async function selectedRealtimePresets() {
  const presets = await loadCookiePresets();
  const ids = realtimeSync.presetIds.length ? new Set(realtimeSync.presetIds) : null;
  return ids ? presets.filter((preset) => ids.has(preset.id)) : presets;
}

async function publicRealtimeSyncState() {
  const presets = await selectedRealtimePresets();
  return {
    enabled: realtimeSync.enabled,
    running: realtimeSync.running,
    intervalMs: realtimeSync.intervalMs,
    nextRunAt: realtimeSync.enabled ? realtimeSync.nextRunAt : null,
    lastSyncAt: realtimeSync.lastSyncAt,
    lastDeleteCheckAt: realtimeSync.lastDeleteCheckAt,
    lastError: realtimeSync.lastError,
    currentPlatform: realtimeSync.currentPlatform,
    round: realtimeSync.round || { added: 0, updated: 0, deleted: 0 },
    presetIds: realtimeSync.presetIds,
    platformLabels: presets.map((preset) => preset.label),
    deleteScan: publicRealtimeDeleteScanState(),
    baseline: { ...realtimeBaseline },
    logs: realtimeSyncLogs(20, "realtime"),
  };
}

function publicManualReconcileState() {
  return {
    enabled: manualReconcile.enabled,
    running: manualReconcile.running,
    intervalMs: manualReconcile.intervalMs,
    nextRunAt: manualReconcile.enabled ? manualReconcile.nextRunAt : null,
    lastRunAt: manualReconcile.lastRunAt,
    lastError: manualReconcile.lastError,
    round: manualReconcile.round || { added: 0, updated: 0, deleted: 0 },
    logs: realtimeSyncLogs(20, "manual"),
  };
}

function publicRealtimeDeleteScanState() {
  return {
    platformId: realtimeDeleteScan.platformId,
    platformLabel: realtimeDeleteScan.platformLabel,
    pagesScanned: realtimeDeleteScan.pagesScanned,
    cardsSeen: realtimeDeleteScan.cardsSeen,
    startedAt: realtimeDeleteScan.startedAt,
    lastCompletedAt: realtimeDeleteScan.lastCompletedAt,
  };
}

function realtimeSyncLogs(limit = 30, source = "") {
  const max = Math.max(1, Math.min(20, Number(limit) || 20));
  const cutoffIso = new Date(logRetentionCutoffMs()).toISOString();
  realtimeDb().prepare("DELETE FROM sync_logs WHERE created_at < ?").run(cutoffIso);
  const rows = source
    ? realtimeDb()
      .prepare("SELECT id, created_at, source, added_count, updated_count, deleted_count, items_json FROM sync_logs WHERE source = ? AND created_at >= ? ORDER BY id DESC LIMIT ?")
      .all(source, cutoffIso, max)
    : realtimeDb()
      .prepare("SELECT id, created_at, source, added_count, updated_count, deleted_count, items_json FROM sync_logs WHERE created_at >= ? ORDER BY id DESC LIMIT ?")
      .all(cutoffIso, max);
  return rows.map((row) => {
    let items = [];
    try {
      items = JSON.parse(row.items_json || "[]");
    } catch {
      items = [];
    }
    return {
      id: row.id,
      createdAt: row.created_at,
      source: row.source || "realtime",
      added: row.added_count,
      updated: row.updated_count,
      deleted: row.deleted_count,
      items,
    };
  });
}

function userCanAccessPlatform(user, platformId) {
  if (!user || user.role === "admin") return true;
  const perms = Array.isArray(user.permissions) ? user.permissions.map(String) : [];
  return perms.includes(String(platformId || ""));
}

function recordRealtimeLiveChanges(changes, nowIso) {
  const important = changes.filter((change) =>
    change?.type === "added" || change?.type === "updated" || change?.type === "deleted"
  );
  if (!important.length) return;
  const db = realtimeDb();
  const existingStmt = db.prepare(
    "SELECT type FROM live_changes WHERE platform_id = ? AND card_id = ?",
  );
  const upsertStmt = db.prepare(`
    INSERT INTO live_changes (platform_id, card_id, type, changed_at, change_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(platform_id, card_id) DO UPDATE SET
      type = excluded.type,
      changed_at = excluded.changed_at,
      change_json = excluded.change_json
  `);
  const deleteStmt = db.prepare(
    "DELETE FROM live_changes WHERE platform_id = ? AND card_id = ?",
  );

  db.exec("BEGIN");
  try {
    for (const change of important) {
      const card = change.card || {};
      const platformId = card.platformId || card.item?.platformId || "";
      const cardId = card.cardId || card.item?.cardId || "";
      if (!platformId || !cardId) continue;
      const previous = existingStmt.get(platformId, cardId);
      if (change.type === "deleted" && previous?.type === "added") {
        deleteStmt.run(platformId, cardId);
        continue;
      }
      const type = previous?.type === "added" && change.type === "updated" ? "added" : change.type;
      const storedChange = { ...(type === change.type ? change : { ...change, type }), changedAt: nowIso };
      upsertStmt.run(platformId, cardId, type, nowIso, JSON.stringify(storedChange));
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function realtimeLiveChangesForUser(user, limit = 5000) {
  const max = Math.max(1, Math.min(50000, Number(limit) || 5000));
  const rows = realtimeDb()
    .prepare("SELECT platform_id, card_id, type, changed_at, change_json FROM live_changes ORDER BY changed_at ASC")
    .all();
  const allowedRows = rows.filter((row) =>
    (row.type === "added" || row.type === "updated" || row.type === "deleted") &&
    userCanAccessPlatform(user, row.platform_id)
  );
  const changes = [];
  const deletedRefs = [];
  const round = { added: 0, updated: 0, deleted: 0 };
  for (const row of allowedRows) {
    if (row.type === "added") round.added += 1;
    if (row.type === "updated") round.updated += 1;
    if (row.type === "deleted") {
      round.deleted += 1;
      deletedRefs.push({
        platformId: row.platform_id,
        cardId: row.card_id,
      });
    }
    if (changes.length >= max) continue;
    try {
      const change = JSON.parse(row.change_json || "{}");
      changes.push({ ...change, changedAt: change.changedAt || row.changed_at });
    } catch {
      changes.push({
        type: row.type,
        changedAt: row.changed_at,
        card: {
          platformId: row.platform_id,
          cardId: row.card_id,
        },
      });
    }
  }
  return {
    changes,
    deletedRefs,
    round,
    totalChanges: allowedRows.length,
    truncated: allowedRows.length > changes.length,
  };
}

async function rebuildRealtimeLiveChangesFromOutputs() {
  const db = realtimeDb();
  const presets = await loadCookiePresets();
  const upsertStmt = db.prepare(`
    INSERT INTO live_changes (platform_id, card_id, type, changed_at, change_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(platform_id, card_id) DO UPDATE SET
      type = excluded.type,
      changed_at = excluded.changed_at,
      change_json = excluded.change_json
  `);
  const nowIso = new Date().toISOString();
  db.exec("DELETE FROM live_changes");

  for (const preset of presets) {
    const prefix = outputPrefixFor(preset.platformId);
    const rawFile = path.join(root, "outputs", `${prefix}_raw_cards.json`);
    const baselineHashes = new Map();
    try {
      await stat(rawFile);
      await forEachJsonArrayObject(rawFile, async (card) => {
        const cardId = String(card?.id || "").trim();
        if (!cardId) return;
        baselineHashes.set(cardId, sha256(JSON.stringify(card)));
      });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }

    const rows = db.prepare(`
      SELECT card_id, title, hash, deleted, raw_json
      FROM cards
      WHERE platform_id = ?
    `).all(preset.platformId);

    db.exec("BEGIN");
    try {
      for (const row of rows) {
        const baseHash = baselineHashes.get(row.card_id);
        let change = null;
        if (row.deleted) {
          if (baseHash) change = storedDeletedChange(preset, row);
        } else if (!baseHash) {
          try {
            const card = JSON.parse(row.raw_json || "{}");
            if (card?.id || card?.content) change = { type: "added", card: cardSyncSummary(preset, card) };
          } catch {
            change = null;
          }
        }
        if (!change) continue;
        const card = change.card || {};
        const platformId = card.platformId || card.item?.platformId || preset.platformId;
        const cardId = card.cardId || card.item?.cardId || row.card_id;
        if (!platformId || !cardId) continue;
        upsertStmt.run(platformId, cardId, change.type, nowIso, JSON.stringify(change));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

function platformIdFromRealtimeChange(change) {
  const card = change?.card || {};
  return String(card.platformId || card.item?.platformId || "");
}

function cardIdFromRealtimeChange(change) {
  const card = change?.card || {};
  return String(card.cardId || card.item?.cardId || "");
}

function filterRealtimeLogForUser(log, user) {
  if (!log || user?.role === "admin") return log || null;
  const items = Array.isArray(log.items)
    ? log.items.filter((item) => userCanAccessPlatform(user, item.platformId))
    : [];
  if (!items.length) return null;
  return {
    ...log,
    added: items.filter((item) => item.type === "added").length,
    updated: items.filter((item) => item.type === "updated").length,
    deleted: items.filter((item) => item.type === "deleted").length,
    items,
  };
}

function filterRealtimePayloadForUser(payload, user) {
  if (user?.role === "admin") return payload;
  const changes = (Array.isArray(payload?.changes) ? payload.changes : [])
    .filter((change) => userCanAccessPlatform(user, platformIdFromRealtimeChange(change)));
  const deletedRefs = (Array.isArray(payload?.deletedRefs) ? payload.deletedRefs : [])
    .filter((item) => userCanAccessPlatform(user, item.platformId));
  const snapshots = (Array.isArray(payload?.snapshots) ? payload.snapshots : [])
    .filter((snapshot) => userCanAccessPlatform(user, snapshot.platformId));
  const round = { added: 0, updated: 0, deleted: 0 };
  for (const change of changes) {
    if (change.type === "added") round.added += 1;
    if (change.type === "updated") round.updated += 1;
    if (change.type === "deleted") round.deleted += 1;
  }
  const log = filterRealtimeLogForUser(payload?.log, user);
  if (!changes.length && !deletedRefs.length && !snapshots.length && !log) return null;
  return {
    ...payload,
    changes,
    deletedRefs,
    snapshots,
    round,
    log,
    totalChanges: changes.length,
    truncated: Boolean(payload?.truncated) && changes.length >= 1000,
  };
}

function realtimePayloadForClient(event, payload, user) {
  if (event === "status" || event === "manual-status") {
    return user?.role === "admin" ? payload : null;
  }
  if (event === "operation-log") {
    return user?.role === "admin" ? payload : null;
  }
  if (event === "changes") return filterRealtimePayloadForUser(payload, user);
  return payload;
}

function broadcastRealtime(event, payload) {
  for (const [res, client] of realtimeClients) {
    const clientPayload = realtimePayloadForClient(event, payload, client.user);
    if (!clientPayload) continue;
    const body = `event: ${event}\ndata: ${JSON.stringify(clientPayload)}\n\n`;
    try {
      res.write(body);
    } catch {
      realtimeClients.delete(res);
    }
  }
}

async function broadcastRealtimeStatus() {
  broadcastRealtime("status", await publicRealtimeSyncState());
}

function broadcastManualReconcileStatus() {
  broadcastRealtime("manual-status", publicManualReconcileState());
}

function parseShanghaiUnix(ts) {
  if (!ts) return undefined;
  const m = String(ts).match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return Math.floor(Date.parse(ts) / 1000);
  const [, y, mo, d, h, mi, s] = m.map(Number);
  return Math.floor(Date.UTC(y, mo - 1, d, h - 8, mi, s) / 1000);
}

async function forEachJsonArrayObject(file, onObject) {
  const stream = createReadStream(file, { encoding: "utf8", highWaterMark: 1024 * 1024 });
  let current = "";
  let depth = 0;
  let inString = false;
  let escaping = false;
  let started = false;

  for await (const chunk of stream) {
    for (let index = 0; index < chunk.length; index += 1) {
      const char = chunk[index];

      if (!started) {
        if (char === "{") {
          started = true;
          depth = 1;
          current = "{";
        }
        continue;
      }

      current += char;

      if (inString) {
        if (escaping) escaping = false;
        else if (char === "\\") escaping = true;
        else if (char === "\"") inString = false;
        continue;
      }

      if (char === "\"") {
        inString = true;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          await onObject(JSON.parse(current));
          current = "";
          started = false;
        }
      }
    }
  }
}

async function fetchKnowledgePageForSync(preset, cursor = null, pageSize = 50) {
  const payload = {
    mode: "searchKnowledge",
    sortIfNew: true,
    searchView: "KNOWLEDGE",
    pageSize,
    spu: [],
  };
  if (cursor?.lastId) payload.lastId = cursor.lastId;
  if (cursor?.lastUpdatedAt) payload.lastUpdatedAt = parseShanghaiUnix(cursor.lastUpdatedAt);
  return tanyuRequest("/api/kbe/v1/knowledge-card/page", {
    cookie: preset.cookie,
    method: "POST",
    data: payload,
  });
}

async function realtimeBaselineSources() {
  const presets = await loadCookiePresets();
  return presets.map((preset) => {
    const prefix = outputPrefixFor(preset.platformId);
    return {
      platformId: preset.platformId,
      platformLabel: preset.label,
      file: path.join(root, "outputs", `${prefix}_qa_items.json`),
      rawFile: path.join(root, "outputs", `${prefix}_raw_cards.json`),
    };
  });
}

function cardFromQaItem(item, platform) {
  return {
    id: item.cardId || "",
    title: item.cardTitle || "",
    type: item.cardType || "",
    ifOpen: Boolean(item.ifOpen),
    ifBelievable: Boolean(item.ifBelievable),
    labels: Array.isArray(item.labels) ? item.labels : [],
    lastUpdatedAt: item.lastUpdatedAt || "",
    content: item.rawContent
      ? [{
          id: item.chunkId || "",
          index: item.chunkIndex ?? "",
          content: item.rawContent,
          chunkLength: String(item.rawContent || "").length,
        }]
      : [],
  };
}

async function seedRealtimeBaselineFromOutputs() {
  if (realtimeBaseline.seeding) return;
  realtimeBaseline.seeding = true;
  realtimeBaseline.lastError = "";
  const baselineIso = "1970-01-01T00:00:00.000Z";
  try {
    const db = realtimeDb();
    const insertRaw = db.prepare(`
      INSERT INTO cards
        (platform_id, card_id, title, updated_at, version, hash, deleted, first_seen_at, last_seen_at, scan_id, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?)
      ON CONFLICT(platform_id, card_id) DO UPDATE SET
        title = excluded.title,
        updated_at = excluded.updated_at,
        version = excluded.version,
        hash = excluded.hash,
        raw_json = excluded.raw_json
      WHERE cards.hash LIKE 'baseline:%' AND cards.deleted = 0
    `);
    const insertFallback = db.prepare(`
      INSERT OR IGNORE INTO cards
        (platform_id, card_id, title, updated_at, version, hash, deleted, first_seen_at, last_seen_at, scan_id, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, NULL, ?)
    `);
    for (const source of await realtimeBaselineSources()) {
      let data = null;
      try {
        data = JSON.parse(await readFile(source.file, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      const expectedCount = Number(data?.stats?.cardCount || 0);
      const existing = db.prepare(
        "SELECT COUNT(*) AS count, SUM(CASE WHEN hash LIKE 'baseline:%' THEN 1 ELSE 0 END) AS baselineCount FROM cards WHERE platform_id = ?",
      ).get(source.platformId);
      if (expectedCount && Number(existing?.count || 0) >= expectedCount && !Number(existing?.baselineCount || 0)) {
        continue;
      }

      let seededFromRaw = false;
      try {
        await stat(source.rawFile);
        db.exec("BEGIN");
        let batch = 0;
        try {
          await forEachJsonArrayObject(source.rawFile, async (card) => {
            const cardId = String(card?.id || "").trim();
            if (!cardId) return;
            const rawJson = JSON.stringify(card);
            insertRaw.run(
              source.platformId,
              cardId,
              pickKnowledgeTitle(card),
              card.lastUpdatedAt || "",
              String(card.version ?? ""),
              sha256(rawJson),
              baselineIso,
              baselineIso,
              rawJson,
            );
            batch += 1;
            if (batch >= 5000) {
              db.exec("COMMIT");
              db.exec("BEGIN");
              batch = 0;
            }
          });
          db.exec("COMMIT");
          seededFromRaw = true;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      if (seededFromRaw) continue;

      const seen = new Set();
      db.exec("BEGIN");
      let batch = 0;
      try {
        for (const item of data.items || []) {
          const cardId = String(item?.cardId || "").trim();
          if (!cardId || seen.has(cardId)) continue;
          seen.add(cardId);
          const card = cardFromQaItem(item, source);
          const rawJson = JSON.stringify(card);
          insertFallback.run(
            source.platformId,
            cardId,
            pickKnowledgeTitle(card),
            item.lastUpdatedAt || "",
            "",
            `baseline:${sha256(rawJson)}`,
            baselineIso,
            baselineIso,
            rawJson,
          );
          batch += 1;
          if (batch >= 5000) {
            db.exec("COMMIT");
            db.exec("BEGIN");
            batch = 0;
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
    realtimeBaseline.seededAt = new Date().toISOString();
  } catch (error) {
    realtimeBaseline.lastError = safeErrorMessage(error);
  } finally {
    realtimeBaseline.seeding = false;
    await broadcastRealtimeStatus().catch(() => {});
  }
}

function normalizeKnowledgeText(value) {
  return String(value ?? "")
    .replace(/\\\\\\n/g, "\n")
    .replace(/\\\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\+\n/g, "\n")
    .replace(/\\+$/gm, "")
    .replace(/\u00a0/g, " ")
    .replace(/\r\n/g, "\n")
    .trim();
}

function parseKnowledgeQA(raw) {
  const text = normalizeKnowledgeText(raw).replace(/\n{3,}/g, "\n\n");
  const aMatch = text.match(/(?:^|\n)\s*[AaＡａ]\s*[:：]\s*/);
  if (!aMatch) return null;

  const aStart = (aMatch.index ?? 0) + aMatch[0].length;
  const before = text.slice(0, aMatch.index).trim();
  const after = text.slice(aStart).trim();
  if (!after) return null;

  const q = before
    .replace(/^\s*[QqＱｑ]\s*[;:：]?\s*/gm, "")
    .replace(/^\s*Q\s*/gm, "")
    .split("\n")
    .map((line) =>
      line
        .trim()
        .replace(/^(?:[QqＱｑ]\s*[;:：]?\s*)+/, "")
        .replace(/^[-*]\s+/, "")
        .replace(/^\*+|\*+$/g, "")
        .trim(),
    )
    .filter(Boolean)
    .join("\n");

  return { q: q || before, a: after, text };
}

function compactDisplayText(value, limit = 900) {
  const text = normalizeKnowledgeText(value).replace(/\n{3,}/g, "\n\n");
  return text.length > limit ? `${text.slice(0, limit)}...` : text;
}

function labelsForKnowledgeCard(card) {
  return card.labelInfos?.map((item) => item.label).filter(Boolean) || card.labels || [];
}

function inferBuyerIntentFromCard({ title, cardType, labels, chunks }) {
  const source = [title, cardType, ...(labels || []), ...(chunks || [])]
    .filter(Boolean)
    .join("\n")
    .slice(0, 2400);
  const rules = [
    [/发货|物流|快递|配送|到货|包邮|运费|次日达|现货/, "买家咨询发货、物流或配送时效"],
    [/价格|优惠|券|活动|便宜|差价|保价|价保|满减/, "买家咨询价格、优惠或价保"],
    [/售后|退换|退款|退货|换新|维修|质保|保修|不满意|试用/, "买家咨询售后、退换或质保政策"],
    [/尺寸|尺码|大小|规格|型号|容量|重量|长度|宽度|高度/, "买家咨询规格、尺寸或型号"],
    [/颜色|款式|外观|版本|新款|经典款/, "买家咨询颜色、款式或版本"],
    [/材质|面料|成分|皮质|金属|塑料|硅胶/, "买家咨询材质或产品成分"],
    [/安装|使用|操作|连接|蓝牙|配对|设置|教程|佩戴|清洗/, "买家咨询使用方法、安装或连接操作"],
    [/兼容|适用|通用|支持|苹果|安卓|华为|小米|电脑|手机/, "买家咨询兼容性或适用范围"],
    [/正品|授权|品牌|官方|原装|认证|3C|质检/, "买家咨询正品、认证或产品资质"],
    [/库存|有货|缺货|补货|预售/, "买家咨询库存或补货情况"],
    [/赠品|配件|包装|清单|包含|自带/, "买家咨询赠品、配件或包装清单"],
  ];
  for (const [pattern, intent] of rules) {
    if (pattern.test(source)) return intent;
  }
  if (title) return `买家咨询「${title}」相关信息`;
  return "买家咨询该知识卡片中的商品或服务信息";
}

function realtimeValueCount(value) {
  if (value == null) return 0;
  if (Array.isArray(value)) return value.length;
  if (typeof value === "object") {
    return Object.values(value).some((item) => realtimeValueCount(item) > 0) ? 1 : 0;
  }
  return value ? 1 : 0;
}

function realtimeConditionLabel(value) {
  const labels = {
    INCLUDE: "包含",
    EXCLUDE: "不包含",
    EQUAL: "等于",
    NOT_EQUAL: "不等于",
    CONTAINS: "包含",
    NOT_CONTAINS: "不包含",
  };
  return labels[value] || value || "-";
}

function realtimeOrderStatusLabel(value) {
  const labels = {
    WAIT_PAY: "待付款",
    WAIT_SHIP: "待发货",
    WAIT_RECEIVE: "待收货",
    FINISHED: "交易完成",
    CLOSED: "交易关闭",
    PRE_SALE: "售前",
    SALE: "售中",
    AFTER_SALE: "售后中",
    REFUNDING: "退款中",
    REFUNDED: "已退款",
  };
  return labels[value] || value || "-";
}

function realtimeClippedList(values, formatter, limit = 3) {
  const list = Array.isArray(values) ? values.filter((item) => item != null) : [];
  if (!list.length) return "";
  const shown = list.slice(0, limit).map(formatter).filter(Boolean);
  const rest = list.length > limit ? `；等 ${list.length} 个` : "";
  return `${shown.join("；")}${rest}`;
}

function realtimeFormatSpu(item) {
  const skuIds = Array.isArray(item?.skuIds) ? item.skuIds : [];
  const full = arguments[1]?.full === true;
  const shownSkuIds = full ? skuIds : skuIds.slice(0, 2);
  const skuText = skuIds.length
    ? `SKU ${shownSkuIds.join("、")}${!full && skuIds.length > 2 ? ` 等 ${skuIds.length} 个` : ""}`
    : "全部 SKU";
  return `店铺ID ${item?.thirdShopId || "-"} / 商品ID ${item?.spuId || "-"} / ${skuText}`;
}

function realtimeFormatShop(item) {
  const cids = Array.isArray(item?.cids) ? item.cids : [];
  const full = arguments[1]?.full === true;
  const shownCids = full ? cids : cids.slice(0, 2);
  return `店铺ID ${item?.thirdShopId || item || "-"}${cids.length ? ` / 类目 ${shownCids.join("、")}${!full && cids.length > 2 ? ` 等 ${cids.length} 个` : ""}` : ""}`;
}

function realtimeFormatRule(item) {
  const keywords = Array.isArray(item?.keywords) ? item.keywords.join("、") : "";
  return `${item?.field || "字段"} ${realtimeConditionLabel(item?.condition)} ${keywords || "-"}`;
}

function realtimeFormatProductCondition(value) {
  if (!value || typeof value !== "object") return "";
  return realtimeFormatSpu(value, arguments[1]);
}

function realtimeFormatObject(value) {
  if (Array.isArray(value)) {
    return realtimeClippedList(value, (item) => (typeof item === "object" ? JSON.stringify(item) : String(item)), 4);
  }
  if (value && typeof value === "object") {
    const text = JSON.stringify(value);
    return arguments[1]?.full === true ? text : compactDisplayText(text, 260);
  }
  return value ? String(value) : "";
}

function realtimeConditionDetailList(value, formatter) {
  const list = Array.isArray(value) ? value.filter((item) => item != null) : [value].filter((item) => item != null);
  return list
    .map((item) => formatter(item, { full: true }))
    .map((item) => normalizeKnowledgeText(item))
    .filter(Boolean);
}

function realtimeSummarizeConditionDetails(details, limit) {
  if (!details.length) return "";
  const safeLimit = Math.max(1, Number(limit || 3));
  const shown = details.slice(0, safeLimit);
  const rest = details.length > safeLimit ? `；等 ${details.length} 个` : "";
  return `${shown.join("；")}${rest}`;
}

function realtimeAddConditionRow(rows, scope, type, value, formatter, limit) {
  const count = realtimeValueCount(value);
  if (!count) return;
  const details = realtimeConditionDetailList(value, formatter);
  const safeLimit = Math.max(1, Number(limit || 3));
  const fullInlineText = details.join("；");
  const needsFullText = details.length > safeLimit || fullInlineText.length > 180;
  const text = needsFullText ? realtimeSummarizeConditionDetails(details, safeLimit) : fullInlineText;
  const fullText = needsFullText && scope === "in" ? details.join("\n") : "";
  rows.push([scope, type, count, compactDisplayText(text, 320), fullText]);
}

function realtimeAddConditionBlock(rows, scope, condition) {
  if (!condition || typeof condition !== "object") return;
  realtimeAddConditionRow(rows, scope, "spu", condition.spu, realtimeFormatSpu, 3);
  realtimeAddConditionRow(rows, scope, "group", condition.productGroupId, (item) => `分组ID ${item}`, 4);
  realtimeAddConditionRow(rows, scope, "rule", condition.rules, realtimeFormatRule, 3);
  realtimeAddConditionRow(rows, scope, "seller", condition.sellerGroup, (item) => `客服组 ${typeof item === "object" ? JSON.stringify(item) : item}`, 3);
  realtimeAddConditionRow(rows, scope, "shop", condition.shop, realtimeFormatShop, 4);
  realtimeAddConditionRow(rows, scope, "platform", condition.platform, (item) => `平台 ${typeof item === "object" ? JSON.stringify(item) : item}`, 4);
}

function realtimeCardConditions(card) {
  const rows = [];
  realtimeAddConditionBlock(rows, "in", card.includeCondition);
  realtimeAddConditionBlock(rows, "ex", card.excludeCondition);
  realtimeAddConditionRow(rows, "pc", "product", card.productCondition, realtimeFormatProductCondition, 1);
  realtimeAddConditionRow(rows, "time", "time", card.timeliness, realtimeFormatObject, 1);
  realtimeAddConditionRow(rows, "cycle", "cycle", card.cycleTimeliness, realtimeFormatObject, 1);
  realtimeAddConditionRow(rows, "order", "order", card.orderStatus, (item) => realtimeOrderStatusLabel(item), 6);
  return rows;
}

function realtimeConditionObjects(card) {
  return realtimeCardConditions(card).map((condition) => ({
    scope: condition[0] || "",
    type: condition[1] || "",
    count: condition[2] || 0,
    text: condition[3] || "",
    fullText: condition[4] || condition[3] || "",
  }));
}

function realtimeItemFromCard(preset, card) {
  const chunks = Array.isArray(card.content) ? card.content : [];
  const labels = labelsForKnowledgeCard(card);
  const qaPairs = [];
  const nonQaChunks = [];
  const sampleTexts = [];

  for (const chunk of chunks) {
    const rawContent = normalizeKnowledgeText(chunk?.content);
    if (!rawContent) continue;
    if (sampleTexts.length < 3) sampleTexts.push(compactDisplayText(rawContent, 140));
    const parsed = parseKnowledgeQA(rawContent);
    if (parsed) {
      qaPairs.push({
        pairNo: qaPairs.length + 1,
        chunkId: chunk.id || "",
        chunkIndex: chunk.index ?? "",
        q: compactDisplayText(parsed.q, 1200),
        a: compactDisplayText(parsed.a, 1800),
        rawContent: compactDisplayText(parsed.text, 900),
      });
    } else {
      nonQaChunks.push({
        chunkNo: nonQaChunks.length + 1,
        chunkId: chunk.id || "",
        chunkIndex: chunk.index ?? "",
        rawContent: compactDisplayText(rawContent, 900),
      });
    }
  }

  const title = pickKnowledgeTitle(card);
  const inferredIntent = inferBuyerIntentFromCard({
    title,
    cardType: card.type || "",
    labels,
    chunks: nonQaChunks.length ? nonQaChunks.slice(0, 4).map((chunk) => chunk.rawContent) : sampleTexts,
  });
  const firstQa = qaPairs[0] || null;
  const firstNonQa = nonQaChunks[0] || null;
  const hasQa = qaPairs.length > 0;

  return {
    key: "",
    index: 0,
    platformNo: 0,
    globalNo: 0,
    platformId: preset.platformId,
    platformLabel: preset.label,
    cardId: card.id || "",
    cardTitle: title,
    cardType: card.type || "",
    ifOpen: Boolean(card.ifOpen),
    ifBelievable: Boolean(card.ifBelievable),
    labels,
    labelsRaw: labels.join("\u001f"),
    lastUpdatedAt: card.lastUpdatedAt || "",
    hasQa,
    qaCount: qaPairs.length,
    nonQaCount: nonQaChunks.length,
    chunkCount: chunks.length,
    inferredIntent,
    q: firstQa?.q || inferredIntent,
    a: firstQa?.a || "",
    preview: hasQa ? firstQa.q : firstNonQa?.rawContent || sampleTexts.join("\n"),
    qaPairs,
    nonQaChunks: nonQaChunks.slice(0, 8),
    conditionRows: realtimeConditionObjects(card),
    hydrated: true,
  };
}

function cardSyncSummary(preset, card) {
  const chunks = Array.isArray(card.content) ? card.content : [];
  let qaCount = 0;
  let nonQaCount = 0;
  for (const chunk of chunks) {
    const text = cleanText(chunk?.content);
    if (!text) continue;
    if (/(^|\n)\s*[AaA：:]\s*/.test(text)) qaCount += 1;
    else nonQaCount += 1;
  }
  return {
    platformId: preset.platformId,
    platformLabel: preset.label,
    cardId: card.id || "",
    cardTitle: pickKnowledgeTitle(card),
    cardType: card.type || "",
    ifOpen: Boolean(card.ifOpen),
    ifBelievable: Boolean(card.ifBelievable),
    lastUpdatedAt: card.lastUpdatedAt || "",
    qaCount,
    nonQaCount,
    chunkCount: chunks.length,
    item: realtimeItemFromCard(preset, card),
  };
}

function realtimeChunkText(chunk) {
  return normalizeKnowledgeText(chunk?.content || "");
}

function realtimeChunkKey(chunk, index) {
  const id = String(chunk?.id || "").trim();
  if (id) return `id:${id}`;
  const chunkIndex = chunk?.index ?? "";
  if (chunkIndex !== "" && chunkIndex != null) return `index:${chunkIndex}`;
  return `pos:${index}`;
}

function realtimeChunkInfo(chunk, index) {
  return {
    key: realtimeChunkKey(chunk, index),
    id: String(chunk?.id || "").trim(),
    index: chunk?.index ?? "",
    digest: String(chunk?.knowledgeDigest || "").trim(),
    text: realtimeChunkText(chunk),
  };
}

function realtimeCardChunks(card) {
  return (Array.isArray(card?.content) ? card.content : [])
    .map((chunk, index) => realtimeChunkInfo(chunk, index))
    .filter((chunk) => chunk.text || chunk.id || chunk.digest);
}

function realtimeCardFullText(card) {
  return realtimeCardChunks(card).map((chunk) => chunk.text).filter(Boolean).join("\n\n");
}

function realtimePreviewText(value, limit = 900) {
  return compactDisplayText(value, limit);
}

function realtimeCardMetaDiffPreview(oldCard, newCard) {
  const fields = [
    ["知识卡片名称", () => pickKnowledgeTitle(oldCard), () => pickKnowledgeTitle(newCard)],
    ["知识类型", () => oldCard?.type || "", () => newCard?.type || ""],
    ["标签", () => JSON.stringify(labelsForKnowledgeCard(oldCard)), () => JSON.stringify(labelsForKnowledgeCard(newCard))],
    ["是否启用", () => String(Boolean(oldCard?.ifOpen)), () => String(Boolean(newCard?.ifOpen))],
    ["可信状态", () => String(Boolean(oldCard?.ifBelievable)), () => String(Boolean(newCard?.ifBelievable))],
    ["包含条件", () => JSON.stringify(oldCard?.includeCondition || null), () => JSON.stringify(newCard?.includeCondition || null)],
    ["排除条件", () => JSON.stringify(oldCard?.excludeCondition || null), () => JSON.stringify(newCard?.excludeCondition || null)],
    ["生效时间", () => JSON.stringify(oldCard?.timeliness || null), () => JSON.stringify(newCard?.timeliness || null)],
    ["循环时效", () => JSON.stringify(oldCard?.cycleTimeliness || null), () => JSON.stringify(newCard?.cycleTimeliness || null)],
    ["订单状态限制", () => JSON.stringify(oldCard?.orderStatus || null), () => JSON.stringify(newCard?.orderStatus || null)],
  ];
  for (const [label, beforeGetter, afterGetter] of fields) {
    const before = cleanText(beforeGetter());
    const after = cleanText(afterGetter());
    if (before === after) continue;
    return {
      beforePreview: realtimePreviewText(`${label}：${before || "空"}`),
      afterPreview: realtimePreviewText(`${label}：${after || "空"}`),
      beforeText: `${label}：${before || "空"}`,
      afterText: `${label}：${after || "空"}`,
      chunkId: "",
      chunkIndex: "",
    };
  }
  const beforeText = realtimeCardFullText(oldCard);
  const afterText = realtimeCardFullText(newCard);
  const fallbackText = "知识卡片配置变化，未读取到正文内容。";
  return {
    beforePreview: realtimePreviewText(beforeText || fallbackText),
    afterPreview: realtimePreviewText(afterText || fallbackText),
    beforeText: beforeText || fallbackText,
    afterText: afterText || fallbackText,
    chunkId: "",
    chunkIndex: "",
  };
}

function realtimeCardDiffPreview(oldCard, newCard) {
  const oldChunks = realtimeCardChunks(oldCard);
  const newChunks = realtimeCardChunks(newCard);
  const oldByKey = new Map(oldChunks.map((chunk) => [chunk.key, chunk]));
  const newByKey = new Map(newChunks.map((chunk) => [chunk.key, chunk]));

  for (const next of newChunks) {
    const previous = oldByKey.get(next.key);
    if (!previous) {
      return {
        beforePreview: "原历史版本中无对应片段（本次新增片段）",
        afterPreview: realtimePreviewText(next.text),
        beforeText: "原历史版本中无对应片段（本次新增片段）",
        afterText: next.text,
        chunkId: next.id,
        chunkIndex: next.index,
      };
    }
    if (previous.text !== next.text) {
      return {
        beforePreview: realtimePreviewText(previous.text),
        afterPreview: realtimePreviewText(next.text),
        beforeText: previous.text,
        afterText: next.text,
        chunkId: next.id || previous.id,
        chunkIndex: next.index || previous.index,
      };
    }
  }

  for (const previous of oldChunks) {
    if (newByKey.has(previous.key)) continue;
    return {
      beforePreview: realtimePreviewText(previous.text),
      afterPreview: "当前版本中无对应片段（本次删除片段）",
      beforeText: previous.text,
      afterText: "当前版本中无对应片段（本次删除片段）",
      chunkId: previous.id,
      chunkIndex: previous.index,
    };
  }

  return realtimeCardMetaDiffPreview(oldCard, newCard);
}

function upsertRealtimeCard(preset, card, nowIso, { scanId = "" } = {}) {
  if (!card?.id) return null;
  const db = realtimeDb();
  const rawJson = JSON.stringify(card);
  const hash = sha256(rawJson);
  const existing = db.prepare(
    "SELECT hash, deleted, first_seen_at, raw_json FROM cards WHERE platform_id = ? AND card_id = ?",
  ).get(preset.platformId, card.id);
  const changeType = !existing || existing.deleted
    ? "added"
    : (existing.hash === hash ? "" : "updated");
  db.prepare(`
    INSERT INTO cards (platform_id, card_id, title, updated_at, version, hash, deleted, first_seen_at, last_seen_at, scan_id, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    ON CONFLICT(platform_id, card_id) DO UPDATE SET
      title = excluded.title,
      updated_at = excluded.updated_at,
      version = excluded.version,
      hash = excluded.hash,
      deleted = 0,
      last_seen_at = excluded.last_seen_at,
      scan_id = COALESCE(excluded.scan_id, cards.scan_id),
      raw_json = excluded.raw_json
  `).run(
    preset.platformId,
    card.id,
    pickKnowledgeTitle(card),
    card.lastUpdatedAt || "",
    String(card.version ?? ""),
    hash,
    existing ? (existing.first_seen_at || nowIso) : nowIso,
    nowIso,
    scanId || null,
    rawJson,
  );
  if (!changeType) return null;
  let diff = { beforePreview: "", afterPreview: "", beforeText: "", afterText: "", chunkId: "", chunkIndex: "" };
  if (changeType === "updated" && existing?.raw_json) {
    try {
      diff = realtimeCardDiffPreview(JSON.parse(existing.raw_json || "{}"), card);
    } catch {
      diff = { beforePreview: "", afterPreview: "", beforeText: "", afterText: "", chunkId: "", chunkIndex: "" };
    }
  }
  return {
    type: changeType,
    card: cardSyncSummary(preset, card),
    oldRawJson: existing?.raw_json || "",
    newRawJson: rawJson,
    ...diff,
  };
}

function storedDeletedChange(preset, row) {
  let item = null;
  let beforePreview = "";
  let beforeText = "";
  try {
    const card = JSON.parse(row.raw_json || "{}");
    if (card?.id || card?.content) {
      item = realtimeItemFromCard(preset, card);
      const firstChunk = realtimeCardChunks(card)[0];
      beforeText = firstChunk?.text || item?.a || item?.preview || item?.q || row.title || "";
      beforePreview = realtimePreviewText(beforeText);
    }
  } catch {
    item = null;
  }
  return {
    type: "deleted",
    card: {
      platformId: preset.platformId,
      platformLabel: preset.label,
      cardId: row.card_id,
      cardTitle: row.title || item?.cardTitle || "",
      item,
    },
    beforePreview,
    beforeText,
    afterText: "当前版本中无对应卡片（本次删除卡片）",
    oldRawJson: row.raw_json || "",
    newRawJson: "",
  };
}

function resetRealtimeDeleteScan(presets) {
  realtimeDeleteScan.presetKey = presets.map((preset) => preset.id).join("|");
  realtimeDeleteScan.scanId = "";
  realtimeDeleteScan.platformIndex = 0;
  realtimeDeleteScan.platformId = "";
  realtimeDeleteScan.platformLabel = "";
  realtimeDeleteScan.cursor = null;
  realtimeDeleteScan.pagesScanned = 0;
  realtimeDeleteScan.cardsSeen = 0;
  realtimeDeleteScan.startedAt = null;
}

function beginRealtimeDeletePlatformScan(preset, nowIso) {
  realtimeDeleteScan.scanId = `${preset.platformId}:${Date.now()}`;
  realtimeDeleteScan.platformId = preset.platformId;
  realtimeDeleteScan.platformLabel = preset.label;
  realtimeDeleteScan.cursor = null;
  realtimeDeleteScan.pagesScanned = 0;
  realtimeDeleteScan.cardsSeen = 0;
  realtimeDeleteScan.startedAt = nowIso;
}

function completeRealtimeDeletePlatformScan(preset, nowIso) {
  const db = realtimeDb();
  const staleRows = db.prepare(`
    SELECT card_id, title, raw_json
    FROM cards
    WHERE platform_id = ?
      AND deleted = 0
      AND (scan_id IS NULL OR scan_id != ?)
  `).all(preset.platformId, realtimeDeleteScan.scanId);
  const markDeleted = db.prepare(
    "UPDATE cards SET deleted = 1, last_seen_at = ? WHERE platform_id = ? AND card_id = ?",
  );
  const changes = [];
  for (const row of staleRows) {
    markDeleted.run(nowIso, preset.platformId, row.card_id);
    changes.push(storedDeletedChange(preset, row));
  }
  realtimeDeleteScan.lastCompletedAt = nowIso;
  return changes;
}

function detectRecentDeletedCards(preset, results, nowIso) {
  if (!Array.isArray(results) || !results.length) return [];
  const last = results.at(-1);
  if (!last?.lastUpdatedAt) return [];
  const cutoff = parseShanghaiUnix(last.lastUpdatedAt);
  if (!Number.isFinite(cutoff)) return [];
  const currentIds = new Set(results.map((card) => String(card?.id || "")).filter(Boolean));
  const db = realtimeDb();
  const previousRows = db.prepare(`
    SELECT card_id, title, updated_at, raw_json
    FROM cards
    WHERE platform_id = ? AND deleted = 0
    ORDER BY updated_at DESC, card_id DESC
    LIMIT ?
  `).all(preset.platformId, realtimeNewestPageSize);
  const markDeleted = db.prepare(
    "UPDATE cards SET deleted = 1, last_seen_at = ? WHERE platform_id = ? AND card_id = ?",
  );
  const changes = [];
  for (const row of previousRows) {
    if (!row.card_id || currentIds.has(String(row.card_id))) continue;
    const rowTime = parseShanghaiUnix(row.updated_at);
    if (!Number.isFinite(rowTime) || rowTime < cutoff) continue;
    markDeleted.run(nowIso, preset.platformId, row.card_id);
    changes.push(storedDeletedChange(preset, row));
  }
  return changes;
}

function shouldRunBackgroundDeleteScan() {
  const marker = realtimeDeleteScan.startedAt ||
    realtimeDeleteScan.lastCompletedAt ||
    realtimeSync.lastDeleteCheckAt ||
    realtimeSync.lastSyncAt ||
    "";
  const markerTime = marker ? Date.parse(marker) : 0;
  return Number.isFinite(markerTime) && markerTime > 0 && Date.now() - markerTime >= realtimeDeleteScanIntervalMs;
}

async function runRealtimeDeleteScanStep(presets, nowIso, changes, snapshots, { full = false, force = false } = {}) {
  if (!presets.length) return;
  if (!full && !force) {
    const lastCompleted = realtimeDeleteScan.lastCompletedAt || realtimeSync.lastDeleteCheckAt || realtimeDeleteScan.startedAt || "";
    const lastTime = lastCompleted ? Date.parse(lastCompleted) : 0;
    if (Number.isFinite(lastTime) && lastTime && Date.now() - lastTime < realtimeDeleteScanIntervalMs) return;
  }
  const presetKey = presets.map((preset) => preset.id).join("|");
  if (realtimeDeleteScan.presetKey !== presetKey) resetRealtimeDeleteScan(presets);
  let pagesLeft = full ? 100000 : realtimeDeleteScanPagesPerCycle;
  let safety = presets.length + pagesLeft + 2;

  while (pagesLeft > 0 && safety > 0) {
    safety -= 1;
    const preset = presets[realtimeDeleteScan.platformIndex % presets.length];
    if (!realtimeDeleteScan.scanId || realtimeDeleteScan.platformId !== preset.platformId) {
      beginRealtimeDeletePlatformScan(preset, nowIso);
    }

    realtimeSync.currentPlatform = `${preset.label} 删除检测`;

    const page = await fetchKnowledgePageForSync(preset, realtimeDeleteScan.cursor, realtimeDeleteScanPageSize);
    const results = page.results || [];
    pagesLeft -= 1;
    realtimeDeleteScan.pagesScanned += 1;
    realtimeDeleteScan.cardsSeen += results.length;

    if (results.length) {
      for (const card of results) {
        const change = upsertRealtimeCard(preset, card, nowIso, { scanId: realtimeDeleteScan.scanId });
        if (change) changes.push(change);
      }
    }

    const last = results.at(-1);
    const finished = !results.length || !last?.id || !last?.lastUpdatedAt || results.length < realtimeDeleteScanPageSize;
    if (!finished) {
      realtimeDeleteScan.cursor = { lastId: last.id, lastUpdatedAt: last.lastUpdatedAt };
      continue;
    }

    changes.push(...completeRealtimeDeletePlatformScan(preset, nowIso));
    realtimeDeleteScan.platformIndex += 1;
    if (realtimeDeleteScan.platformIndex >= presets.length) {
      realtimeDeleteScan.platformIndex = 0;
      realtimeSync.lastDeleteCheckAt = nowIso;
    }
    realtimeDeleteScan.scanId = "";
    realtimeDeleteScan.platformId = "";
    realtimeDeleteScan.platformLabel = "";
    realtimeDeleteScan.cursor = null;
    realtimeDeleteScan.pagesScanned = 0;
    realtimeDeleteScan.cardsSeen = 0;
    realtimeDeleteScan.startedAt = null;
  }
}

function realtimeLogPreview(change) {
  const card = change.card || {};
  const item = card.item || {};
  const qa = Array.isArray(item.qaPairs) && item.qaPairs.length ? item.qaPairs[0] : null;
  const fallbackPreview = item.preview || qa?.q || card.cardTitle || "";
  const hasExplicitAfter = Object.prototype.hasOwnProperty.call(change || {}, "afterPreview");
  const preview = change.type === "updated" && hasExplicitAfter
    ? change.afterPreview
    : (change.afterPreview || fallbackPreview);
  return {
    type: change.type,
    platformLabel: card.platformLabel || item.platformLabel || "",
    platformId: card.platformId || item.platformId || "",
    cardId: card.cardId || item.cardId || "",
    cardTitle: card.cardTitle || item.cardTitle || "",
    chunkId: change.chunkId || "",
    chunkIndex: change.chunkIndex ?? "",
    q: qa?.q || item.q || item.inferredIntent || "",
    a: qa?.a || item.a || fallbackPreview || "",
    preview,
    beforePreview: change.beforePreview || "",
    afterPreview: change.afterPreview || "",
  };
}

function writeRealtimeSyncLog(nowIso, round, changes, { force = false, source = "realtime" } = {}) {
  const important = changes.filter((change) =>
    change.type === "added" || change.type === "updated" || change.type === "deleted"
  );
  if (!important.length && !force) return null;
  const items = important.slice(0, realtimeSyncLogItemLimit).map(realtimeLogPreview);
  const db = realtimeDb();
  const result = db.prepare(`
    INSERT INTO sync_logs (created_at, source, added_count, updated_count, deleted_count, items_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    nowIso,
    source || "realtime",
    Number(round.added || 0),
    Number(round.updated || 0),
    Number(round.deleted || 0),
    JSON.stringify(items),
  );
  db.prepare(`
    DELETE FROM sync_logs
    WHERE created_at < ?
       OR id NOT IN (SELECT id FROM sync_logs ORDER BY id DESC LIMIT ?)
  `).run(new Date(logRetentionCutoffMs()).toISOString(), realtimeSyncLogKeep);
  return {
    id: Number(result.lastInsertRowid || 0),
    createdAt: nowIso,
    source: source || "realtime",
    added: Number(round.added || 0),
    updated: Number(round.updated || 0),
    deleted: Number(round.deleted || 0),
    items,
  };
}

function roundFromChanges(changes) {
  const round = { added: 0, updated: 0, deleted: 0 };
  for (const change of Array.isArray(changes) ? changes : []) {
    if (change.type === "added") round.added += 1;
    if (change.type === "updated") round.updated += 1;
    if (change.type === "deleted") round.deleted += 1;
  }
  return round;
}

function deletedRefsFromChanges(changes) {
  return (Array.isArray(changes) ? changes : [])
    .filter((change) => change.type === "deleted")
    .map((change) => ({
      platformId: platformIdFromRealtimeChange(change),
      cardId: cardIdFromRealtimeChange(change),
    }))
    .filter((item) => item.platformId && item.cardId);
}

function textHash(value = "") {
  const text = String(value || "");
  return text ? sha256(text) : "";
}

function recordKnowledgeVersions(changes, { source = "realtime", at = new Date().toISOString() } = {}) {
  const important = (Array.isArray(changes) ? changes : []).filter((change) =>
    change?.type === "added" || change?.type === "updated" || change?.type === "deleted"
  );
  if (!important.length) return 0;
  const db = realtimeDb();
  const stmt = db.prepare(`
    INSERT INTO card_versions
      (created_at, source, type, platform_id, platform_label, card_id, card_title, chunk_id, chunk_index,
       before_text, after_text, before_hash, after_hash, before_raw_json, after_raw_json, note)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.exec("BEGIN");
  let count = 0;
  try {
    for (const change of important) {
      const card = change.card || {};
      const item = card.item || {};
      const type = change.type || "";
      const beforeText = cleanText(change.beforeText || change.beforePreview || (type === "added" ? "原历史版本中无对应卡片（本次新增卡片）" : ""));
      const afterText = cleanText(change.afterText || change.afterPreview || (type === "deleted" ? "当前版本中无对应卡片（本次删除卡片）" : previewFromRealtimeChange(change)));
      stmt.run(
        at,
        source || "realtime",
        type,
        card.platformId || item.platformId || "",
        card.platformLabel || item.platformLabel || "",
        card.cardId || item.cardId || "",
        card.cardTitle || item.cardTitle || "",
        change.chunkId || "",
        change.chunkIndex ?? "",
        beforeText,
        afterText,
        textHash(beforeText),
        textHash(afterText),
        change.oldRawJson || "",
        change.newRawJson || "",
        change.note || "",
      );
      count += 1;
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return count;
}

async function publishKnowledgeChanges(changes, {
  source = "realtime",
  nowIso = new Date().toISOString(),
  manual = false,
  reconcileDeletes = false,
  forceLog = false,
} = {}) {
  const important = (Array.isArray(changes) ? changes : []).filter((change) =>
    change?.type === "added" || change?.type === "updated" || change?.type === "deleted"
  );
  const round = roundFromChanges(important);
  const versionCount = recordKnowledgeVersions(important, { source, at: nowIso });
  recordRealtimeLiveChanges(important, nowIso);
  const operationEntries = await appendRealtimeOperationLogs(important, { source, at: nowIso });
  const log = writeRealtimeSyncLog(nowIso, round, important, { force: forceLog, source });
  const eventChanges = important.slice(0, 1000);
  const deletedRefs = deletedRefsFromChanges(important);
  if (important.length || deletedRefs.length || log) {
    broadcastRealtime("changes", {
      manual,
      reconcileDeletes,
      source,
      round,
      changes: eventChanges,
      snapshots: [],
      deletedRefs,
      log,
      operationLogCount: operationEntries.length,
      versionCount,
      totalChanges: important.length,
      truncated: important.length > eventChanges.length,
    });
  }
  return { round, log, operationEntries, versionCount };
}

async function runRealtimeSyncCycle({ reconcileDeletes = false, manual = false, source = "realtime" } = {}) {
  if (realtimeSyncRunning) {
    await saveRealtimeSyncState();
    await broadcastRealtimeStatus();
    return realtimeSync.round;
  }
  realtimeSyncRunning = true;
  realtimeSync.running = true;
  realtimeSync.lastError = "";
  realtimeSync.round = { added: 0, updated: 0, deleted: 0 };
  const changes = [];
  const snapshots = [];
  const nowIso = new Date().toISOString();
  try {
    const presets = await selectedRealtimePresets();
    realtimeSync.platformLabels = presets.map((preset) => preset.label);
    realtimeSync.currentPlatform = presets.length > 1 ? "??????" : (presets[0]?.label || "");

    // ????????????????
    const platformErrors = [];
    for (const preset of presets) {
      try {
        const page = await fetchKnowledgePageForSync(preset, null, realtimeNewestPageSize);
        const results = page.results || [];
        changes.push(...detectRecentDeletedCards(preset, results, nowIso));
        for (const card of results) {
          const change = upsertRealtimeCard(preset, card, nowIso);
          if (change) changes.push(change);
        }
      } catch (e) {
        platformErrors.push(preset.label + ": " + (e.message || "????"));
      }
    }
    if (platformErrors.length > 0) {
      realtimeSync.lastError = "??????: " + platformErrors.join("; ");
    }
    if (reconcileDeletes || shouldRunBackgroundDeleteScan()) {
      await runRealtimeDeleteScanStep(presets, nowIso, changes, snapshots, { force: reconcileDeletes });
    }

    for (const change of changes) {
      if (change.type === "added") realtimeSync.round.added += 1;
      if (change.type === "updated") realtimeSync.round.updated += 1;
      if (change.type === "deleted") realtimeSync.round.deleted += 1;
      change.changedAt = nowIso;
    }
    realtimeSync.lastSyncAt = nowIso;
    if (reconcileDeletes) realtimeSync.lastDeleteCheckAt = nowIso;
    realtimeSync.currentPlatform = "";
    await saveRealtimeSyncState();
    const versionCount = recordKnowledgeVersions(changes, { source, at: nowIso });
    recordRealtimeLiveChanges(changes, nowIso);
    const operationEntries = await appendRealtimeOperationLogs(changes, { source, at: nowIso });
    const log = writeRealtimeSyncLog(nowIso, realtimeSync.round, changes, {
      force: Boolean(manual && reconcileDeletes),
      source,
    });
    const eventChanges = changes.slice(0, 1000);
    const deletedRefs = changes
      .filter((change) => change.type === "deleted")
      .map((change) => ({
        platformId: change.card?.platformId || change.card?.item?.platformId || "",
        cardId: change.card?.cardId || change.card?.item?.cardId || "",
      }))
      .filter((item) => item.platformId && item.cardId);
    if (changes.length || deletedRefs.length) {
      broadcastRealtime("changes", {
        manual,
        reconcileDeletes,
        source,
        round: realtimeSync.round,
        changes: eventChanges,
        snapshots,
        deletedRefs,
        log,
        operationLogCount: operationEntries.length,
        versionCount,
        totalChanges: changes.length,
        truncated: changes.length > eventChanges.length,
      });
    }
    await broadcastRealtimeStatus();
    return realtimeSync.round;
  } catch (error) {
    realtimeSync.lastError = safeErrorMessage(error);
    await saveRealtimeSyncState();
    await broadcastRealtimeStatus();
    throw error;
  } finally {
    realtimeSyncRunning = false;
    realtimeSync.running = false;
    realtimeSync.currentPlatform = "";
    await broadcastRealtimeStatus();
  }
}

async function armRealtimeSync({ persist = true, generation = realtimeSyncGeneration } = {}) {
  if (realtimeSyncTimer) {
    clearTimeout(realtimeSyncTimer);
    realtimeSyncTimer = null;
  }
  if (!realtimeSync.enabled) {
    realtimeSync.nextRunAt = null;
    if (persist) await saveRealtimeSyncState();
    await broadcastRealtimeStatus();
    return;
  }
  realtimeSync.nextRunAt = new Date(Date.now() + realtimeSync.intervalMs).toISOString();
  if (persist) await saveRealtimeSyncState();
  realtimeSyncTimer = setTimeout(() => {
    if (generation !== realtimeSyncGeneration || !realtimeSync.enabled) return;
    runRealtimeSyncCycle({ manual: false })
      .catch(() => {})
      .finally(() => {
        if (generation !== realtimeSyncGeneration || !realtimeSync.enabled) return;
        armRealtimeSync({ persist: true, generation }).catch(() => {});
      });
  }, realtimeSync.intervalMs);
  await broadcastRealtimeStatus();
}

async function configureRealtimeSync(payload) {
  const presets = await loadCookiePresets();
  const validIds = new Set(presets.map((preset) => preset.id));
  realtimeSyncGeneration += 1;
  const generation = realtimeSyncGeneration;
  realtimeSync.enabled = Boolean(payload.enabled);
  realtimeSync.presetIds = Array.isArray(payload.presetIds)
    ? payload.presetIds.map((id) => String(id || "").trim()).filter((id) => validIds.has(id))
    : presets.map((preset) => preset.id);
  realtimeSync.intervalMs = realtimeSyncIntervalMs;
  realtimeSync.lastError = "";
  await armRealtimeSync({ persist: true, generation });
  if (realtimeSync.enabled) {
    runRealtimeSyncCycle({ manual: true }).catch(() => {});
  }
  return publicRealtimeSyncState();
}

async function runManualReconcileCycle({ manual = false } = {}) {
  if (manualReconcile.running) {
    await saveManualReconcileState();
    broadcastManualReconcileStatus();
    return manualReconcile.round;
  }
  manualReconcile.running = true;
  manualReconcile.lastError = "";
  manualReconcile.round = { added: 0, updated: 0, deleted: 0 };
  broadcastManualReconcileStatus();
  try {
    const round = await runRealtimeSyncCycle({ reconcileDeletes: true, manual, source: "manual" });
    manualReconcile.round = round || { added: 0, updated: 0, deleted: 0 };
    manualReconcile.lastRunAt = new Date().toISOString();
    await saveManualReconcileState();
    broadcastManualReconcileStatus();
    return manualReconcile.round;
  } catch (error) {
    manualReconcile.lastError = safeErrorMessage(error);
    await saveManualReconcileState();
    broadcastManualReconcileStatus();
    throw error;
  } finally {
    manualReconcile.running = false;
    broadcastManualReconcileStatus();
  }
}

async function armManualReconcile({ persist = true, generation = manualReconcileGeneration } = {}) {
  if (manualReconcileTimer) {
    clearTimeout(manualReconcileTimer);
    manualReconcileTimer = null;
  }
  if (!manualReconcile.enabled) {
    manualReconcile.nextRunAt = null;
    if (persist) await saveManualReconcileState();
    broadcastManualReconcileStatus();
    return;
  }
  manualReconcile.nextRunAt = new Date(Date.now() + manualReconcile.intervalMs).toISOString();
  if (persist) await saveManualReconcileState();
  manualReconcileTimer = setTimeout(() => {
    if (generation !== manualReconcileGeneration || !manualReconcile.enabled) return;
    runManualReconcileCycle({ manual: false })
      .catch(() => {})
      .finally(() => {
        if (generation !== manualReconcileGeneration || !manualReconcile.enabled) return;
        armManualReconcile({ persist: true, generation }).catch(() => {});
      });
  }, manualReconcile.intervalMs);
  broadcastManualReconcileStatus();
}

async function configureManualReconcile(enabled) {
  manualReconcileGeneration += 1;
  const generation = manualReconcileGeneration;
  manualReconcile.enabled = Boolean(enabled);
  manualReconcile.intervalMs = manualReconcileIntervalMs;
  manualReconcile.lastError = "";
  await armManualReconcile({ persist: true, generation });
  if (manualReconcile.enabled) {
    runManualReconcileCycle({ manual: true })
      .catch(() => {})
      .finally(() => {
        if (generation !== manualReconcileGeneration || !manualReconcile.enabled) return;
        armManualReconcile({ persist: true, generation }).catch(() => {});
      });
  }
  return publicManualReconcileState();
}

async function loadScrapeSchedule() {
  try {
    const data = JSON.parse(await readFile(scrapeSchedulePath, "utf8"));
    scrapeSchedule.enabled = Boolean(data.enabled);
    scrapeSchedule.mode = data.mode === "multi" ? "multi" : "single";
    scrapeSchedule.presetId = String(data.presetId || "");
    scrapeSchedule.presetIds = Array.isArray(data.presetIds)
      ? data.presetIds.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    scrapeSchedule.intervalMs = scrapeScheduleIntervalMs;
    scrapeSchedule.nextRunAt = data.nextRunAt || null;
    scrapeSchedule.lastRunAt = data.lastRunAt || null;
    scrapeSchedule.lastError = data.lastError || "";
    scrapeSchedule.lastSkippedAt = data.lastSkippedAt || null;
    scrapeSchedule.lastSkippedReason = data.lastSkippedReason || "";
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

async function saveScrapeSchedule() {
  await writeFile(scrapeSchedulePath, JSON.stringify(scrapeSchedule, null, 2), "utf8");
}

async function findCookiePreset(presetId) {
  const id = String(presetId || "").trim();
  if (!id) return null;
  const presets = await loadCookiePresets();
  return presets.find((preset) => preset.id === id) || null;
}

async function findConfigPresetByPlatformId(platformId) {
  const id = String(platformId || "").trim();
  if (!id) return null;
  const presets = await loadCookiePresets();
  return presets.find((preset) => preset.platformId === id) || null;
}

async function publicScrapeSchedule() {
  const presets = await loadCookiePresets();
  const preset = presets.find((item) => item.id === scrapeSchedule.presetId) || null;
  const presetIds = scrapeSchedule.mode === "multi"
    ? (scrapeSchedule.presetIds.length ? scrapeSchedule.presetIds : presets.map((item) => item.id))
    : [];
  const presetLabels = presetIds
    .map((id) => presets.find((item) => item.id === id)?.label || id)
    .filter(Boolean);
  return {
    enabled: scrapeSchedule.enabled,
    mode: scrapeSchedule.mode,
    presetId: scrapeSchedule.presetId,
    presetLabel: preset?.label || "",
    presetIds,
    presetLabels,
    intervalMs: scrapeSchedule.intervalMs,
    nextRunAt: scrapeSchedule.enabled ? scrapeSchedule.nextRunAt : null,
    lastRunAt: scrapeSchedule.lastRunAt,
    lastError: scrapeSchedule.lastError,
    lastSkippedAt: scrapeSchedule.lastSkippedAt,
    lastSkippedReason: scrapeSchedule.lastSkippedReason,
  };
}

function clearScrapeScheduleTimer() {
  if (scrapeScheduleTimer) {
    clearTimeout(scrapeScheduleTimer);
    scrapeScheduleTimer = null;
  }
}

async function armScrapeSchedule({ persist = true } = {}) {
  clearScrapeScheduleTimer();
  const hasScheduleTarget = scrapeSchedule.mode === "multi"
    ? scrapeSchedule.presetIds.length > 0
    : Boolean(scrapeSchedule.presetId);
  if (!scrapeSchedule.enabled || !hasScheduleTarget) {
    scrapeSchedule.nextRunAt = null;
    if (persist) await saveScrapeSchedule();
    return;
  }

  const now = Date.now();
  const currentNext = scrapeSchedule.nextRunAt ? new Date(scrapeSchedule.nextRunAt).getTime() : 0;
  const nextTime = Number.isFinite(currentNext) && currentNext > now
    ? currentNext
    : now + scrapeSchedule.intervalMs;
  scrapeSchedule.nextRunAt = new Date(nextTime).toISOString();
  if (persist) await saveScrapeSchedule();

  scrapeScheduleTimer = setTimeout(() => {
    runScheduledScrape().catch((error) => {
      scrapeSchedule.lastError = safeErrorMessage(error);
      scrapeSchedule.nextRunAt = new Date(Date.now() + scrapeSchedule.intervalMs).toISOString();
      saveScrapeSchedule()
        .catch(() => {})
        .finally(() => armScrapeSchedule({ persist: false }).catch(() => {}));
    });
  }, Math.max(1000, nextTime - now));
}

async function configureScrapeSchedule(payload) {
  const enabled = Boolean(payload.enabled);
  if (!enabled) {
    scrapeSchedule.enabled = false;
    scrapeSchedule.nextRunAt = null;
    scrapeSchedule.lastError = "";
    clearScrapeScheduleTimer();
    await saveScrapeSchedule();
    return publicScrapeSchedule();
  }

  const mode = payload.mode === "multi" ? "multi" : "single";
  const presets = await loadCookiePresets();

  scrapeSchedule.enabled = true;
  scrapeSchedule.mode = mode;
  scrapeSchedule.intervalMs = scrapeScheduleIntervalMs;
  scrapeSchedule.nextRunAt = new Date(Date.now() + scrapeSchedule.intervalMs).toISOString();
  scrapeSchedule.lastError = "";
  scrapeSchedule.lastSkippedReason = "";

  if (mode === "multi") {
    const requestedIds = Array.isArray(payload.presetIds)
      ? payload.presetIds.map((id) => String(id || "").trim()).filter(Boolean)
      : [];
    const selectedIds = requestedIds.length ? requestedIds : presets.map((preset) => preset.id);
    const validIds = [];
    for (const id of selectedIds) {
      const preset = presets.find((item) => item.id === id);
      if (!preset) throw new Error(`没有找到平台预设：${id}`);
      validIds.push(preset.id);
    }
    if (!validIds.length) throw new Error("没有可用于多平台定时抓取的平台预设。");
    scrapeSchedule.presetIds = validIds;
    scrapeSchedule.presetId = "";
  } else {
    const presetId = String(payload.presetId || scrapeSchedule.presetId || "").trim();
    const preset = presets.find((item) => item.id === presetId);
    if (!preset) throw new Error("请先选择要定时自动抓取的平台。");
    scrapeSchedule.presetId = preset.id;
    scrapeSchedule.presetIds = [];
  }

  await armScrapeSchedule();
  return publicScrapeSchedule();
}

async function startPresetScrape(presetId, trigger = "自动抓取") {
  const preset = await findCookiePreset(presetId);
  if (!preset) throw new Error("没有找到这个平台预设，请刷新页面后重试。");
  return startScrape({
    cookie: preset.cookie,
    platformLabel: preset.label,
    platformId: preset.platformId,
    trigger,
  });
}

function scrapeTaskFromPreset(preset) {
  const normalized = normalizeCookieInput(preset.cookie);
  const platformId = String(preset.platformId || normalized.platformId || "").trim();
  if (!platformId) throw new Error(`平台「${preset.label || preset.id}」缺少平台 ID。`);
  const platformLabel = String(preset.label || knownPlatformLabels[platformId] || platformId).trim();
  return {
    id: preset.id,
    label: platformLabel,
    platformLabel,
    platformId,
    cookie: normalized.cookie,
    outputPrefix: outputPrefixFor(platformId),
    pageSize: 100,
    maxPages: 5000,
    status: "pending",
    error: "",
    stats: null,
  };
}

async function startMultiPresetScrape(payload = {}) {
  if (isScrapeBusy()) {
    throw new Error("已有抓取任务正在运行，请等待完成后再开始。");
  }

  const presets = await loadCookiePresets();
  const requestedIds = Array.isArray(payload.presetIds)
    ? payload.presetIds.map((id) => String(id || "").trim()).filter(Boolean)
    : [];
  const selected = requestedIds.length
    ? requestedIds.map((id) => {
        const preset = presets.find((item) => item.id === id);
        if (!preset) throw new Error(`没有找到平台预设：${id}`);
        return preset;
      })
    : presets;
  const tasks = selected.map(scrapeTaskFromPreset);
  if (!tasks.length) throw new Error("没有可抓取的平台预设。");
  const trigger = String(payload.trigger || "多平台一键抓取").trim();

  const job = {
    id: String(Date.now()),
    mode: "multi",
    status: "running",
    phase: "multi_scraping",
    trigger,
    platformLabel: "多平台",
    platformId: "multi",
    outputPrefix: "multi",
    startedAt: new Date().toISOString(),
    currentIndex: 0,
    totalPlatforms: tasks.length,
    queue: tasks,
    logs: [],
    progress: null,
    stats: null,
    error: "",
  };
  scrapeJob = job;
  appendJobLog(job, `${trigger}已启动，共 ${tasks.length} 个平台。`);
  runNextMultiScrape(job).catch((error) => {
    job.status = "failed";
    job.phase = "multi_failed";
    job.error = safeErrorMessage(error);
    job.finishedAt = new Date().toISOString();
  });
  return job;
}

async function runNextMultiScrape(job) {
  if (job.status !== "running" || job.mode !== "multi") return;
  const task = job.queue[job.currentIndex];
  if (!task) {
    job.platformLabel = "多平台";
    job.platformId = "multi";
    job.outputPrefix = "multi";
    job.progress = null;
    const completed = job.queue.filter((item) => item.status === "completed");
    job.stats = {
      platformCount: completed.length,
      cardCount: completed.reduce((sum, item) => sum + Number(item.stats?.cardCount || 0), 0),
      qaCount: completed.reduce((sum, item) => sum + Number(item.stats?.qaCount || 0), 0),
      nonQaCount: completed.reduce((sum, item) => sum + Number(item.stats?.nonQaCount || 0), 0),
    };
    appendJobLog(job, "全部平台抓取完成，正在统一重建页面并静态同步...");
    runBuild(job);
    return;
  }

  task.status = "running";
  task.error = "";
  job.phase = "multi_scraping";
  job.platformLabel = task.platformLabel;
  job.platformId = task.platformId;
  job.outputPrefix = task.outputPrefix;
  job.progress = null;
  appendJobLog(job, `[${job.currentIndex + 1}/${job.totalPlatforms}] 开始抓取：${task.platformLabel}`);

  spawnScrapeProcess(job, task, async (code) => {
    if (code !== 0) {
      task.status = "failed";
      task.error = `抓取进程退出码：${code}`;
      job.status = "failed";
      job.phase = "multi_scrape_failed";
      job.error = `${task.platformLabel} 抓取失败：${task.error}`;
      job.finishedAt = new Date().toISOString();
      appendJobLog(job, job.error);
      return;
    }

    try {
      task.stats = await finalizeScrapeOutput(job, task);
      task.status = "completed";
      appendJobLog(
        job,
        `[${job.currentIndex + 1}/${job.totalPlatforms}] ${task.platformLabel} 完成：${Number(task.stats?.cardCount || 0).toLocaleString("zh-CN")} 张卡片，${Number(task.stats?.qaCount || 0).toLocaleString("zh-CN")} 条 Q/A。`,
      );
      job.currentIndex += 1;
      runNextMultiScrape(job).catch((error) => {
        job.status = "failed";
        job.phase = "multi_failed";
        job.error = safeErrorMessage(error);
        job.finishedAt = new Date().toISOString();
      });
    } catch (error) {
      task.status = "failed";
      task.error = safeErrorMessage(error);
      job.status = "failed";
      job.phase = "multi_finalize_failed";
      job.error = `${task.platformLabel} 收尾失败：${task.error}`;
      job.finishedAt = new Date().toISOString();
      appendJobLog(job, job.error);
    }
  });
}

async function runScheduledScrape() {
  if (!scrapeSchedule.enabled) return;

  if (scrapeJob && scrapeJob.status === "running") {
    scrapeSchedule.lastSkippedAt = new Date().toISOString();
    scrapeSchedule.lastSkippedReason = "上一轮抓取还在运行，本次定时已跳过。";
    scrapeSchedule.nextRunAt = new Date(Date.now() + scrapeSchedule.intervalMs).toISOString();
    await saveScrapeSchedule();
    await armScrapeSchedule({ persist: false });
    return;
  }

  try {
    if (scrapeSchedule.mode === "multi") {
      await startMultiPresetScrape({
        presetIds: scrapeSchedule.presetIds,
        trigger: "每10分钟多平台自动抓取",
      });
    } else {
      await startPresetScrape(scrapeSchedule.presetId, "每10分钟定时自动抓取");
    }
    scrapeSchedule.lastRunAt = new Date().toISOString();
    scrapeSchedule.lastError = "";
    scrapeSchedule.lastSkippedReason = "";
  } catch (error) {
    scrapeSchedule.lastError = safeErrorMessage(error);
  } finally {
    scrapeSchedule.nextRunAt = new Date(Date.now() + scrapeSchedule.intervalMs).toISOString();
    await saveScrapeSchedule();
    await armScrapeSchedule({ persist: false });
  }
}

function normalizeCookieInput(input) {
  const text = String(input || "").trim();
  if (!text) throw new Error("请先粘贴 Cookie。");

  const aliases = {
    "anyu-account-id": "tanyu-account-id",
    "tanyu-account-id": "tanyu-account-id",
    "tanyu-agent-account": "tanyu-agent-account",
    "tanyu-group-account": "tanyu-group-account",
    "tanyu-group-id": "tanyu-group-id",
  };
  const cookies = new Map();

  for (const part of text.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const rawName = part.slice(0, index).trim();
    const name = aliases[rawName] || rawName;
    if (aliases[rawName] || aliases[name]) cookies.set(name, part.slice(index + 1).trim());
  }

  for (const line of text.split(/\r?\n/)) {
    const pieces = line.trim().split(/\s+/).filter(Boolean);
    if (pieces.length < 2) continue;
    const name = aliases[pieces[0]];
    if (name) cookies.set(name, pieces[1]);
  }

  const missing = requiredCookieNames.filter((name) => !cookies.get(name));
  if (missing.length) {
    throw new Error(`Cookie 缺少字段：${missing.join("、")}`);
  }

  return {
    cookie: requiredCookieNames.map((name) => `${name}=${cookies.get(name)}`).join("; "),
    platformId: cookies.get("tanyu-group-id"),
  };
}

function sendJson(res, statusCode, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
  res.end(body);
}

function sendText(res, statusCode, body, contentType = "text/plain; charset=utf-8") {
  res.writeHead(statusCode, {
    "content-type": contentType,
    "cache-control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1024 * 1024) throw new Error("请求内容过大");
  }
  return body ? JSON.parse(body) : {};
}

function extractOutputText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }

  const parts = [];
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      const text = content?.text || content?.content || content?.value;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

function extractChatText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => part?.text || part?.content || "")
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

function safeErrorMessage(error) {
  return String(error?.message || error || "润色失败").replace(/sk-[A-Za-z0-9_*.-]{8,}/g, "sk-***");
}

function systemPrompt() {
  return [
    "你是电商售前客服话术优化助手。",
    "只优化给定 A 回复，不改变 Q 的买家意图。",
    "只能基于给定 Q/A、平台、标题、标签信息，不编造价格、库存、赠品、物流时效、售后政策或承诺。",
    "保留原有事实与限制；不确定的信息用温和方式引导买家以页面或客服确认结果为准。",
    "语气自然、清楚、有服务感，适合电商聊天窗口。",
  ].join("\n");
}

function endpointCandidates(pathname) {
  const base = config.baseUrl;
  const normalizedPath = pathname.replace(/^\/+/, "");
  const candidates = [`${base}/${normalizedPath}`];
  if (!/\/v1(?:\/)?$/i.test(base)) {
    candidates.push(`${base}/v1/${normalizedPath}`);
  }
  return [...new Set(candidates)];
}

async function postJson(endpoint, body, _apiKey) {
  const key = _apiKey || config.apiKey;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + key,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = null;
  }
  return { data, endpoint, ok: response.ok, status: response.status, text };
}

function responseMessage(result) {
  return (
    result.data?.error?.message ||
    result.data?.message ||
    result.text?.slice(0, 500) ||
    `HTTP ${result.status}`
  );
}

function isAuthFailure(message) {
  return /incorrect api key|invalid api key|unauthorized|authentication|permission denied|forbidden/i.test(
    message,
  );
}

function isEndpointMismatch(result, message) {
  return (
    result.status === 404 ||
    result.status === 405 ||
    /not found|cannot post|unknown request|unsupported endpoint|no route|invalid url/i.test(message)
  );
}

function makeResponseBody(payload, _model) {
  const modelName = _model || config.model;
  return {
    model: modelName,
    max_output_tokens: 900,
    input: [
      {
        role: "system",
        content: systemPrompt(),
      },
      {
        role: "user",
        content: buildPrompt(payload),
      },
    ],
  };
}

function makeChatBody(payload, _model) {
  const modelName = _model || config.model;
  return {
    model: modelName,
    max_tokens: 900,
    messages: [
      {
        role: "system",
        content: systemPrompt(),
      },
      {
        role: "user",
        content: buildPrompt(payload),
      },
    ],
  };
}

function buildPrompt(payload) {
  const item = payload.item || {};
  const labels = Array.isArray(item.labels) ? item.labels.join("、") : "";
  const sourceType = payload.sourceType === "draft" ? "draft" : "qa";
  const answerLabel = sourceType === "draft"
    ? "参考原文/摘要（当前未写 A，请生成可直接回复买家的话术）："
    : "当前回复 A：";
  return [
    `平台：${item.platformLabel || "-"}`,
    `平台内编号：${item.platformNo || "-"}`,
    `全局编号：${item.globalNo || "-"}`,
    `卡片标题：${item.cardTitle || "-"}`,
    `标签：${labels || "-"}`,
    "",
    "买家咨询意图 Q：",
    item.q || "-",
    "",
    answerLabel,
    item.a || "-",
    "",
    "润色风格：",
    payload.styleInstruction || "自然亲切，清楚简洁。",
    "",
    "补充要求：",
    payload.customInstruction || "无",
    "",
    "请直接输出优化后的 A 回复话术，不要输出解释、标题、编号或 Markdown。",
  ].join("\n");
}

function splitIntentLines(text) {
  return String(text || "")
    .split(/\r?\n+/)
    .map((line) => line.replace(/^\s*Q\s*[:：]\s*/i, "").trim())
    .filter(Boolean);
}

function qaContentFromPolish(q, a) {
  const qLines = splitIntentLines(q);
  const qText = (qLines.length ? qLines : ["买家咨询"]).map((line) => `Q:${line}`).join("\n");
  return `${qText}\n\nA:${String(a || "").trim()}\n`;
}

function compactForMatch(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function findKnowledgeChunkIndex(content, { chunkId, chunkIndex, sourceText, q, allowFallback }) {
  if (chunkId) {
    const byId = content.findIndex((chunk) => chunk.id === chunkId);
    if (byId >= 0) return byId;
  }

  const indexNumber = Number(chunkIndex);
  if (Number.isInteger(indexNumber) && indexNumber > 0 && indexNumber <= content.length) {
    return indexNumber - 1;
  }

  const source = compactForMatch(sourceText);
  if (source) {
    const bySource = content.findIndex((chunk) => {
      const text = compactForMatch(chunk.content);
      return text === source || text.includes(source) || source.includes(text);
    });
    if (bySource >= 0) return bySource;
  }

  const qText = compactForMatch(q);
  if (qText) {
    const byQuestion = content.findIndex((chunk) => compactForMatch(chunk.content).includes(qText));
    if (byQuestion >= 0) return byQuestion;
  }

  if (allowFallback && content.length === 1) return 0;
  return -1;
}

function normalizeKnowledgeContent(content) {
  return (Array.isArray(content) ? content : []).map((chunk) => {
    const text = String(chunk?.content || "");
    return {
      id: chunk?.id || "",
      content: text,
      chunkLength: Number(chunk?.chunkLength) || text.length,
    };
  });
}

function scrubTanyuPayload(card) {
  const labels = Array.isArray(card.labels)
    ? card.labels
    : (card.labelInfos || []).map((item) => item.value || item.label).filter(Boolean);
  const body = {
    ...card,
    labels,
    content: normalizeKnowledgeContent(card.content),
  };
  if (!body.timeliness) delete body.timeliness;
  if (!body.cycleTimeliness) delete body.cycleTimeliness;
  if (!Array.isArray(body.orderStatus)) body.orderStatus = [];
  return body;
}

async function tanyuRequest(pathname, { cookie, method = "GET", params, data } = {}) {
  const url = new URL(pathname, tanyuApiBase);
  for (const [key, value] of Object.entries(params || {})) {
    if (value != null && value !== "") url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, {
    method,
    headers: {
      cookie,
      "content-type": "application/json",
      referer: "https://agent.tanyuai.com/v2/agent-builder/knowledge-base",
      "user-agent": "Mozilla/5.0",
    },
    body: data == null ? undefined : JSON.stringify(data),
  });
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = null;
  }
  if (!response.ok) {
    throw new Error(`探域接口请求失败：HTTP ${response.status} ${text.slice(0, 200)}`);
  }
  if (!body || body.success === false || body.code === 0) {
    throw new Error(body?.msg || body?.message || text.slice(0, 200) || "探域接口返回失败");
  }
  return body.data ?? body;
}

async function configStatus(platformId) {
  const preset = await findConfigPresetByPlatformId(platformId);
  return {
    platformId: platformId || "",
    platformLabel: preset?.label || "",
    hasConfigCookie: Boolean(preset?.hasConfigCookie),
  };
}

async function applyTanyuConfig(payload) {
  if (!payload?.confirmed) throw new Error("请先确认要写回探域后台。");
  const item = payload.item || {};
  const pair = payload.pair || {};
  const platformId = String(item.platformId || payload.platformId || "").trim();
  const cardId = String(item.cardId || payload.cardId || "").trim();
  const chunkId = String(pair.chunkId || payload.chunkId || "").trim();
  const result = String(payload.result || "").trim();
  const q = String(pair.q || item.q || "").trim();

  if (!platformId) throw new Error("缺少平台 ID，无法选择配置 Cookie。");
  if (!cardId) throw new Error("缺少知识卡片 ID。");
  if (!q) throw new Error("缺少 Q 买家咨询意图。");
  if (!result) throw new Error("请先生成或填写润色结果。");

  const preset = await findConfigPresetByPlatformId(platformId);
  if (!preset) throw new Error("没有找到这个平台的 Cookie 预设。");
  if (!preset.hasConfigCookie) throw new Error(`平台「${preset.label}」还没有配置写回后台专用 Cookie。`);

  const detail = await tanyuRequest("/api/kbe/v1/knowledge-card/detail", {
    cookie: preset.configCookie,
    params: { id: cardId },
  });
  const card = { ...detail };
  const content = normalizeKnowledgeContent(card.content);
  const targetIndex = findKnowledgeChunkIndex(content, {
    chunkId,
    chunkIndex: pair.chunkIndex,
    sourceText: pair.a || item.a || "",
    q,
    allowFallback: Boolean(pair.allowFallback || !chunkId),
  });
  if (targetIndex < 0) {
    throw new Error("探域后台最新卡片中没有定位到要写回的片段，建议先重新抓取后再配置。");
  }

  const nextContent = qaContentFromPolish(q, result);
  const previousContent = content[targetIndex].content;
  const resolvedChunkId = content[targetIndex].id || chunkId;
  content[targetIndex] = {
    ...content[targetIndex],
    content: nextContent,
    chunkLength: nextContent.length,
  };

  const updateBody = scrubTanyuPayload({
    ...card,
    content,
  });
  const updateResult = await tanyuRequest("/api/kbe/v1/knowledge-card/update", {
    cookie: preset.configCookie,
    method: "POST",
    data: updateBody,
  });

  return {
    cardId,
    chunkId: resolvedChunkId,
    platformId,
    platformLabel: preset.label,
    cardTitle: cleanText(item.cardTitle) || pickKnowledgeTitle(card),
    pairNo: pair.pairNo || "",
    chunkIndex: pair.chunkIndex || "",
    updatedAt: new Date().toISOString(),
    beforePreview: previousContent,
    afterPreview: nextContent,
    response: updateResult,
  };
}

function trimJobLogs(job) {
  if (job.logs.length > 240) job.logs.splice(0, job.logs.length - 240);
}

function appendJobLog(job, text) {
  const clean = String(text || "")
    .replace(/tanyu-[a-z-]+=([^;\s]+)/g, "tanyu-cookie=***")
    .replace(/sk-[A-Za-z0-9_*.-]{8,}/g, "sk-***");
  for (const line of clean.split(/\r?\n/)) {
    if (!line.trim()) continue;
    job.logs.push(line);
    const match = line.match(/page=(\d+)\s+returned=(\d+)\s+added=(\d+)\s+cards=(\d+)/);
    if (match) {
      job.progress = {
        page: Number(match[1]),
        returned: Number(match[2]),
        added: Number(match[3]),
        cards: Number(match[4]),
      };
    }
  }
  trimJobLogs(job);
}

function publicScrapeJob() {
  if (!scrapeJob) return { status: "idle" };
  return {
    id: scrapeJob.id,
    status: scrapeJob.status,
    phase: scrapeJob.phase,
    mode: scrapeJob.mode || "single",
    platformLabel: scrapeJob.platformLabel,
    platformId: scrapeJob.platformId,
    trigger: scrapeJob.trigger || "",
    outputPrefix: scrapeJob.outputPrefix,
    currentIndex: scrapeJob.currentIndex ?? null,
    totalPlatforms: scrapeJob.totalPlatforms ?? null,
    queue: scrapeJob.queue?.map((item) => ({
      id: item.id,
      label: item.label,
      platformId: item.platformId,
      status: item.status || "pending",
      error: item.error || "",
      stats: item.stats || null,
    })) || [],
    startedAt: scrapeJob.startedAt,
    finishedAt: scrapeJob.finishedAt || null,
    error: scrapeJob.error || "",
    progress: scrapeJob.progress || null,
    stats: scrapeJob.stats || null,
    reloadRequired: Boolean(scrapeJob.reloadRequired),
    logs: scrapeJob.logs.slice(-80),
  };
}

function isScrapeBusy() {
  return Boolean(scrapeJob && scrapeJob.status === "running");
}

async function updatePlatformManifest(source) {
  const manifestPath = path.join(root, "outputs", "tanyu_platform_sources.json");
  let sources = [];
  try {
    const current = JSON.parse(await readFile(manifestPath, "utf8"));
    sources = Array.isArray(current) ? current : current.sources || [];
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  const byId = new Map();
  for (const item of sources) {
    if (item?.id) byId.set(String(item.id), item);
  }
  byId.set(String(source.id), source);

  await writeFile(
    manifestPath,
    JSON.stringify({ sources: Array.from(byId.values()) }, null, 2),
    "utf8",
  );
}

async function syncRealtimeFromRawOutput(task, { source = "scrape" } = {}) {
  const rawFile = path.join(root, "outputs", `${task.outputPrefix}_raw_cards.json`);
  await stat(rawFile);
  const preset = {
    platformId: task.platformId,
    label: task.platformLabel || knownPlatformLabels[task.platformId] || task.platformId,
  };
  const db = realtimeDb();
  const nowIso = new Date().toISOString();
  const scanId = `${source}:${preset.platformId}:${Date.now()}`;
  const changes = [];
  let cardCount = 0;

  const existingStmt = db.prepare(
    "SELECT hash, deleted, first_seen_at, raw_json FROM cards WHERE platform_id = ? AND card_id = ?",
  );
  const upsertStmt = db.prepare(`
    INSERT INTO cards (platform_id, card_id, title, updated_at, version, hash, deleted, first_seen_at, last_seen_at, scan_id, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
    ON CONFLICT(platform_id, card_id) DO UPDATE SET
      title = excluded.title,
      updated_at = excluded.updated_at,
      version = excluded.version,
      hash = excluded.hash,
      deleted = 0,
      last_seen_at = excluded.last_seen_at,
      scan_id = excluded.scan_id,
      raw_json = excluded.raw_json
  `);

  db.exec("BEGIN");
  let batch = 0;
  try {
    await forEachJsonArrayObject(rawFile, async (card) => {
      const cardId = String(card?.id || "").trim();
      if (!cardId) return;
      const rawJson = JSON.stringify(card);
      const hash = sha256(rawJson);
      const existing = existingStmt.get(preset.platformId, cardId);
      const changeType = !existing || existing.deleted
        ? "added"
        : (existing.hash === hash ? "" : "updated");
      let diff = { beforePreview: "", afterPreview: "", beforeText: "", afterText: "", chunkId: "", chunkIndex: "" };
      if (changeType === "updated" && existing?.raw_json) {
        try {
          diff = realtimeCardDiffPreview(JSON.parse(existing.raw_json || "{}"), card);
        } catch {
          diff = { beforePreview: "", afterPreview: "", beforeText: "", afterText: "", chunkId: "", chunkIndex: "" };
        }
      }
      upsertStmt.run(
        preset.platformId,
        cardId,
        pickKnowledgeTitle(card),
        card.lastUpdatedAt || "",
        String(card.version ?? ""),
        hash,
        existing ? (existing.first_seen_at || nowIso) : nowIso,
        nowIso,
        scanId,
        rawJson,
      );
      if (changeType) {
        changes.push({
          type: changeType,
          card: cardSyncSummary(preset, card),
          oldRawJson: existing?.raw_json || "",
          newRawJson: rawJson,
          ...diff,
        });
      }
      cardCount += 1;
      batch += 1;
      if (batch >= 5000) {
        db.exec("COMMIT");
        db.exec("BEGIN");
        batch = 0;
      }
    });
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const staleRows = db.prepare(`
    SELECT card_id, title, raw_json
    FROM cards
    WHERE platform_id = ?
      AND deleted = 0
      AND (scan_id IS NULL OR scan_id != ?)
  `).all(preset.platformId, scanId);
  if (staleRows.length) {
    const markDeleted = db.prepare(
      "UPDATE cards SET deleted = 1, last_seen_at = ? WHERE platform_id = ? AND card_id = ?",
    );
    db.exec("BEGIN");
    try {
      for (const row of staleRows) {
        markDeleted.run(nowIso, preset.platformId, row.card_id);
        changes.push(storedDeletedChange(preset, row));
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  const published = await publishKnowledgeChanges(changes, { source, nowIso });
  return {
    cardCount,
    round: published.round,
    operationLogCount: published.operationEntries.length,
    changeCount: changes.length,
  };
}

async function finalizeScrapeOutput(job, task) {
  const qaFile = path.join(root, "outputs", `${task.outputPrefix}_qa_items.json`);
  const data = JSON.parse(await readFile(qaFile, "utf8"));
  task.stats = data.stats || null;
  await updatePlatformManifest({
    file: `outputs/${task.outputPrefix}_qa_items.json`,
    label: task.platformLabel,
    id: task.platformId,
  });
  task.sync = await syncRealtimeFromRawOutput(task, { source: "scrape" });
  appendJobLog(
    job,
    `${task.platformLabel} 静态同步完成：新增 ${task.sync.round.added} / 修改 ${task.sync.round.updated} / 删除 ${task.sync.round.deleted}。`,
  );
  return task.stats;
}

function runBuild(job) {
  job.phase = "rebuilding";
  appendJobLog(job, "抓取完成，正在重建话术工作台页面并静态同步...");
  const child = spawn(process.execPath, [
    "--max-old-space-size=4096",
    path.join(root, "work", "build_platform_qa_web.mjs"),
  ], {
    cwd: root,
    env: process.env,
    windowsHide: true,
  });
  job.child = child;
  child.stdout.on("data", (chunk) => appendJobLog(job, chunk));
  child.stderr.on("data", (chunk) => appendJobLog(job, chunk));
  child.on("error", (error) => {
    job.status = "failed";
    job.phase = "rebuild_failed";
    job.error = safeErrorMessage(error);
    job.finishedAt = new Date().toISOString();
  });
  child.on("exit", (code) => {
    job.child = null;
    if (job.phase === "cancelled") return;
    if (code === 0) {
      job.status = "completed";
      job.phase = "done";
      job.reloadRequired = true;
      appendJobLog(job, "页面重建完成，前端将静态同步最新数据，不会强制刷新。");
    } else {
      job.status = "failed";
      job.phase = "rebuild_failed";
      job.error = `页面重建失败，退出码：${code}`;
    }
    job.finishedAt = new Date().toISOString();
  });
}

async function finishScrapeJob(job, code) {
  if (code !== 0) {
    job.status = "failed";
    job.phase = "scrape_failed";
    job.error = `抓取进程退出码：${code}`;
    job.finishedAt = new Date().toISOString();
    return;
  }

  try {
    job.stats = await finalizeScrapeOutput(job, job);
    runBuild(job);
  } catch (error) {
    job.status = "failed";
    job.phase = "finalize_failed";
    job.error = safeErrorMessage(error);
    job.finishedAt = new Date().toISOString();
  }
}

function spawnScrapeProcess(job, task, onExit) {
  const child = spawn(process.execPath, [path.join(root, "work", "scrape_tanyu_kb.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      TANYU_COOKIE: task.cookie,
      OUTPUT_PREFIX: task.outputPrefix,
      PLATFORM_LABEL: task.platformLabel,
      PLATFORM_ID: task.platformId,
      PAGE_SIZE: String(task.pageSize || 100),
      MAX_PAGES: String(task.maxPages || 5000),
      SKIP_NON_QA_MARKDOWN: "1",
    },
    windowsHide: true,
  });
  job.child = child;
  child.stdout.on("data", (chunk) => appendJobLog(job, chunk));
  child.stderr.on("data", (chunk) => appendJobLog(job, chunk));
  child.on("error", (error) => {
    job.status = "failed";
    job.phase = "spawn_failed";
    job.error = safeErrorMessage(error);
    job.finishedAt = new Date().toISOString();
    task.status = "failed";
    task.error = job.error;
  });
  child.on("exit", (code) => {
    job.child = null;
    if (job.phase === "cancelled") return;
    onExit(code).catch((error) => {
      job.status = "failed";
      job.phase = "finalize_failed";
      job.error = safeErrorMessage(error);
      job.finishedAt = new Date().toISOString();
      task.status = "failed";
      task.error = job.error;
    });
  });
  return child;
}

function startScrape(payload) {
  if (isScrapeBusy()) {
    throw new Error("已有抓取任务正在运行，请等待完成后再开始。");
  }

  const normalized = normalizeCookieInput(payload.cookie);
  const platformId = String(payload.platformId || normalized.platformId || "").trim();
  if (!platformId) throw new Error("请填写平台 ID，或在 Cookie 中包含 tanyu-group-id。");
  const platformLabel = String(payload.platformLabel || knownPlatformLabels[platformId] || platformId).trim();
  const outputPrefix = outputPrefixFor(platformId);
  const pageSize = Math.max(1, Math.min(200, Number(payload.pageSize || 100)));
  const maxPages = Math.max(1, Math.min(10000, Number(payload.maxPages || 5000)));
  const trigger = String(payload.trigger || "手动抓取").trim();

  const job = {
    id: String(Date.now()),
    status: "running",
    phase: "scraping",
    trigger,
    platformLabel,
    platformId,
    outputPrefix,
    startedAt: new Date().toISOString(),
    logs: [],
    progress: null,
    stats: null,
    error: "",
  };
  scrapeJob = job;

  const child = spawn(process.execPath, [path.join(root, "work", "scrape_tanyu_kb.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      TANYU_COOKIE: normalized.cookie,
      OUTPUT_PREFIX: outputPrefix,
      PLATFORM_LABEL: platformLabel,
      PLATFORM_ID: platformId,
      PAGE_SIZE: String(pageSize),
      MAX_PAGES: String(maxPages),
      SKIP_NON_QA_MARKDOWN: "1",
    },
    windowsHide: true,
  });
  job.child = child;
  appendJobLog(job, `${trigger}：${platformLabel}（${platformId}）`);

  child.stdout.on("data", (chunk) => appendJobLog(job, chunk));
  child.stderr.on("data", (chunk) => appendJobLog(job, chunk));
  child.on("error", (error) => {
    job.status = "failed";
    job.phase = "spawn_failed";
    job.error = safeErrorMessage(error);
    job.finishedAt = new Date().toISOString();
  });
  child.on("exit", (code) => {
    job.child = null;
    if (job.phase === "cancelled") return;
    finishScrapeJob(job, code).catch((error) => {
      job.status = "failed";
      job.phase = "finalize_failed";
      job.error = safeErrorMessage(error);
      job.finishedAt = new Date().toISOString();
    });
  });

  return job;
}

async function polish(payload) {
  const apiKey = payload?.apiKey?.trim() || config.apiKey;
  const model = payload?.model?.trim() || config.model;
  const baseUrl = payload?.baseUrl?.trim() ? normalizeBaseUrl(payload.baseUrl) : config.baseUrl;
  if (!apiKey) {
    throw new Error("本地服务没有配置 API Key，请先在右侧模型配置里保存。");
  }
  if (!payload?.item?.q || !payload?.item?.a) {
    throw new Error("缺少当前 Q/A 内容");
  }

  const errors = [];
  for (const endpoint of endpointCandidates("responses")) {
    const result = await postJson(endpoint, makeResponseBody(payload, model), apiKey);
    if (result.ok) {
      const text = extractOutputText(result.data);
      if (text) return text;
      errors.push(`${endpoint}：模型没有返回可用文本`);
      continue;
    }

    const message = responseMessage(result);
    errors.push(`${endpoint}：${message}`);
    if (isAuthFailure(message)) {
      throw new Error(
        `模型鉴权失败。当前请求地址：${baseUrl}；模型：${model}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：${message}`,
      );
    }
    if (!isEndpointMismatch(result, message)) break;
  }

  for (const endpoint of endpointCandidates("chat/completions")) {
    const result = await postJson(endpoint, makeChatBody(payload, model), apiKey);
    if (result.ok) {
      const text = extractChatText(result.data);
      if (text) return text;
      errors.push(`${endpoint}：模型没有返回可用文本`);
      continue;
    }

    const message = responseMessage(result);
    errors.push(`${endpoint}：${message}`);
    if (isAuthFailure(message)) {
      throw new Error(
        `模型鉴权失败。当前请求地址：${baseUrl}；模型：${model}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：${message}`,
      );
    }
    if (!isEndpointMismatch(result, message)) break;
  }

  throw new Error(`模型服务调用失败。已尝试 Responses 与 Chat Completions。最后错误：${errors.at(-1) || "未知错误"}`);
}

async function handle(req, res) {
  const url = new URL(req.url || "/", `http://${host}:${port}`);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/tanyu_knowledge_qa_browser.html")) {
    const user = await currentUser(req);
    if (!user) {
      sendText(res, 200, loginHtml(), "text/html; charset=utf-8");
      return;
    }
    const html = await readFile(htmlPath, "utf8");
    sendText(res, 200, html, "text/html; charset=utf-8");
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/auth/me") {
    const user = await currentUser(req);
    sendJson(res, 200, {
      ok: true,
      authenticated: Boolean(user),
      user: publicUser(user),
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    const user = await currentUser(req);
    const htmlStats = await stat(htmlPath).catch(() => null);
    sendJson(res, 200, {
      ok: true,
      service: "tanyu-knowledge",
      authenticated: Boolean(user),
      htmlUpdatedAt: htmlStats?.mtime?.toISOString() || null,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/auth/login") {
    try {
      const payload = await readJsonBody(req);
      const id = String(payload.id || payload.name || "").trim();
      const password = String(payload.password || "");
      const users = await loadUsers();
      const user = users.find((item) => item.id === id);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        sendJson(res, 401, { ok: false, error: "实名 ID 或密码不正确。" });
        return;
      }
      if (user.role !== "admin") {
        const userPerms = Array.isArray(user.permissions) ? user.permissions : [];
        if (!userPerms.length) {
          sendJson(res, 403, { ok: false, error: "您没有权限请联系管理员索要" });
          return;
        }
      }
      const token = await createSession(user);
      sendJson(res, 200, { ok: true, user: publicUser(user) }, { "set-cookie": sessionCookie(token) });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/auth/logout") {
    await destroySession(req);
    sendJson(res, 200, { ok: true }, { "set-cookie": expiredSessionCookie() });
    return;
  }

  const authUser = await currentUser(req);

  if (req.method === "POST" && url.pathname === "/api/cookie/sync") {
    try {
      const payload = await readJsonBody(req);
      const rawCookie = String(payload.cookie || "").trim();
      if (!rawCookie) throw new Error("Illegal cookie");
      const cookieMap = parseCookieString(rawCookie);
      const groupId = cookieMap["tanyu-group-id"];
      if (!groupId) throw new Error("Cookie Illegall tanyu-group-id, switch account at agent.tanyuai.com");
      const force = Boolean(payload.force);
      const presets = await loadCookiePresets();
      const matched = [];
      let updated = 0;
      let skipped = 0;
      for (const preset of presets) {
        if (String(preset.platformId || "") !== groupId) continue;
        // Guard: skip if existing extensionCookie is still valid (unless force=true)
        if (!force && preset.extensionCookie && preset.extensionCookie.trim()) {
          try {
            const verifyResp = await fetch("https://agent.tanyuai.com/api/kbe/v1/knowledge-card/page", {
              method: "POST",
              headers: {
                cookie: preset.extensionCookie,
                "content-type": "application/json",
                referer: "https://agent.tanyuai.com/v2/agent-builder/knowledge-base",
                "user-agent": "Mozilla/5.0",
              },
              body: JSON.stringify({ pageNo: 1, pageSize: 1 }),
            });
            const verifyText = await verifyResp.text();
            const verifyJson = verifyText ? JSON.parse(verifyText) : {};
            const stillValid = verifyResp.status === 200 && (verifyJson.code === 1 || verifyJson.success === true);
            if (stillValid) {
              skipped++;
              matched.push({ id: preset.id, label: preset.label, platformId: preset.platformId, skipped: true });
              continue;
            }
          } catch (_) {
            // verify failed -- existing cookie is broken, proceed to overwrite
          }
        }
        const acctId = cookieMap["tanyu-account-id"] || "";
        const agentAcct = cookieMap["tanyu-agent-account"] || "";
        const groupAcct = cookieMap["tanyu-group-account"] || "";
        preset.extensionCookie = "tanyu-account-id=" + acctId + "; tanyu-agent-account=" + agentAcct + "; tanyu-group-account=" + groupAcct + "; tanyu-group-id=" + groupId;
        preset.hasExtensionCookie = Boolean(agentAcct);
        updated++;
        matched.push({ id: preset.id, label: preset.label, platformId: preset.platformId });
      }
      await saveCookiePresets(presets);
      sendJson(res, 200, { ok: true, matched: matched.length, updated, skipped, platforms: matched });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/cookie/verify") {
    try {
      const payload = await readJsonBody(req);
      const platformIds = Array.isArray(payload.platformIds) ? payload.platformIds : [];
      const presets = await loadCookiePresets();
      const results = [];
      let verified = 0, failed = 0;
      for (const platformId of platformIds) {
        const preset = presets.find(p => String(p.platformId || "") === String(platformId));
        if (!preset || !preset.extensionCookie && !preset.configCookie) {
          results.push({ platformId, valid: false, message: "???Cookie" });
          failed++; continue;
        }
        try {
          const r = await fetch("https://agent.tanyuai.com/api/kbe/v1/knowledge-card/page", {
            method: "POST",
            headers: {
              cookie: preset.extensionCookie || preset.configCookie,
              "content-type": "application/json",
              referer: "https://agent.tanyuai.com/v2/agent-builder/knowledge-base",
              "user-agent": "Mozilla/5.0",
            },
            body: JSON.stringify({ pageNo: 1, pageSize: 1 }),
          });
          const text = await r.text();
          const json = text ? JSON.parse(text) : {};
          const valid = r.status === 200 && (json.code === 1 || json.success === true);
          results.push({ platformId, platformLabel: preset.label, valid, message: valid ? "??" : ("??: " + (json.msg || "HTTP" + r.status)) });
          valid ? verified++ : failed++;
        } catch (e) {
          results.push({ platformId, platformLabel: preset.label, valid: false, message: "????: " + e.message });
          failed++;
        }
      }
      sendJson(res, 200, { ok: true, verified, failed, results });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/cookie/status") {
    try {
      const presets = await loadCookiePresets();
      const platforms = presets.map(p => ({
        platformId: p.platformId,
        label: p.label,
        hasConfigCookie: Boolean(p.configCookie && p.configCookie.trim()),
        hasExtensionCookie: Boolean(p.extensionCookie && p.extensionCookie.trim()),
        hasCookie: Boolean(p.cookie && p.cookie.trim()),
        configCookiePreview: (p.configCookie || "").substring(0, 80),
        extensionCookiePreview: (p.extensionCookie || "").substring(0, 80),
      }));
      sendJson(res, 200, { ok: true, platforms });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }



  if (req.method === "GET" && url.pathname === "/api/realtime-sync/events") {
    if (!requireLoggedIn(res, authUser)) return;
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    realtimeClients.set(res, { user: authUser });
    if (authUser.role === "admin") {
      res.write(`event: status\ndata: ${JSON.stringify(await publicRealtimeSyncState())}\n\n`);
      res.write(`event: manual-status\ndata: ${JSON.stringify(publicManualReconcileState())}\n\n`);
    }
    req.on("close", () => realtimeClients.delete(res));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/realtime-sync/status") {
    if (!requireAdmin(res, authUser)) return;
    sendJson(res, 200, { ok: true, sync: await publicRealtimeSyncState() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/realtime-sync/live-changes") {
    if (!requireLoggedIn(res, authUser)) return;
    const limit = Number(url.searchParams.get("limit") || 5000);
    sendJson(res, 200, { ok: true, ...realtimeLiveChangesForUser(authUser, limit) });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/manual-reconcile/status") {
    if (!requireAdmin(res, authUser)) return;
    sendJson(res, 200, { ok: true, manual: publicManualReconcileState() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/manual-reconcile/logs") {
    if (!requireAdmin(res, authUser)) return;
    const limit = Math.min(20, Number(url.searchParams.get("limit") || 20));
    sendJson(res, 200, { ok: true, logs: realtimeSyncLogs(limit, "manual") });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/manual-reconcile/start") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const manual = await configureManualReconcile(true);
      sendJson(res, 200, { ok: true, manual });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/manual-reconcile/pause") {
    if (!requireAdmin(res, authUser)) return;
    try {
      manualReconcileGeneration += 1;
      manualReconcile.enabled = false;
      manualReconcile.lastError = "";
      await armManualReconcile({ persist: true });
      sendJson(res, 200, { ok: true, manual: publicManualReconcileState() });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/realtime-sync/start") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const payload = await readJsonBody(req);
      if (payload.confirmed !== true) {
        throw new Error("请通过页面按钮确认开启实时同步。");
      }
      const sync = await configureRealtimeSync({ enabled: true, presetIds: payload.presetIds });
      sendJson(res, 200, { ok: true, sync });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/realtime-sync/pause") {
    if (!requireAdmin(res, authUser)) return;
    try {
      realtimeSyncGeneration += 1;
      realtimeSync.enabled = false;
      realtimeSync.lastError = "";
      await armRealtimeSync({ persist: true });
      sendJson(res, 200, { ok: true, sync: await publicRealtimeSyncState() });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/realtime-sync/reconcile-delete") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const round = await runRealtimeSyncCycle({ reconcileDeletes: true, manual: true, source: "manual" });
      sendJson(res, 200, { ok: true, round, sync: await publicRealtimeSyncState() });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/sync-logs") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const pageSize = operationLogPageSize;
      const page = Math.max(1, Number(url.searchParams.get("page") || 1));
      const limit = Math.min(5000, Math.max(pageSize, Number(url.searchParams.get("limit") || 5000)));
      const source = normalizeSyncLogSource(String(url.searchParams.get("source") || "realtime").trim());
      const action = String(url.searchParams.get("action") || "").trim();
      const platformId = String(url.searchParams.get("platformId") || "").trim();
      const allLogs = await loadOperationLogs();
      const sourceLogs = allLogs.filter((log) => String(log?.source || "") === source);
      const summaryBase = filterSyncDetailLogs(sourceLogs, { source, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      const filtered = filterSyncDetailLogs(sourceLogs, { source, platformId, action });
      const ordered = filtered.slice(-limit).reverse();
      const total = ordered.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const currentPage = Math.min(page, totalPages);
      const start = (currentPage - 1) * pageSize;
      sendJson(res, 200, {
        ok: true,
        source,
        sourceLabel: operationSourceLabel(source),
        logs: ordered.slice(start, start + pageSize),
        page: currentPage,
        pageSize,
        total,
        totalPages,
        todaySummary,
        retentionDays: 3,
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/sync-logs/export") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const source = normalizeSyncLogSource(String(url.searchParams.get("source") || "realtime").trim());
      const action = String(url.searchParams.get("action") || "").trim();
      const platformId = String(url.searchParams.get("platformId") || "").trim();
      const platformLabel = String(url.searchParams.get("platformLabel") || "").trim();
      const allLogs = await loadOperationLogs();
      const sourceLogs = allLogs.filter((log) => String(log?.source || "") === source);
      const summaryBase = filterSyncDetailLogs(sourceLogs, { source, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      const logs = filterSyncDetailLogs(sourceLogs, { source, platformId, action }).slice(-5000).reverse();
      const sourceLabel = operationSourceLabel(source);
      const csv = operationLogsCsv(logs, todaySummary, { action, platformId, platformLabel, sourceLabel });
      const filename = encodeURIComponent(`${source}_sync_logs_${new Date().toISOString().slice(0, 10)}.csv`);
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "cache-control": "no-store",
        "content-disposition": `attachment; filename*=UTF-8''${filename}`,
      });
      res.end(csv);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/auth/register") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const payload = await readJsonBody(req);
      const user = await registerUser(payload, authUser);
      sendJson(res, 200, { ok: true, user });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/auth/users") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const users = await loadUsers();
      sendJson(res, 200, { ok: true, users: users.map((user) => publicUser(user, { includePassword: true })) });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/auth/users/password") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const payload = await readJsonBody(req);
      const user = await resetUserPassword(payload, authUser);
      sendJson(res, 200, { ok: true, user });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "DELETE" && url.pathname === "/api/auth/users") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const payload = await readJsonBody(req);
      const userId = String(payload.id || "").trim();
      if (!userId) throw new Error("请提供要删除的账号 ID");
      if (userId === authUser.id) throw new Error("不能删除自己的账号");
      const users = await loadUsers();
      const index = users.findIndex((u) => u.id === userId);
      if (index < 0) throw new Error("没有找到这个账号");
      users.splice(index, 1);
      await saveUsers(users);
      sendJson(res, 200, { ok: true, deleted: userId });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "PUT" && url.pathname === "/api/auth/users/permissions") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const payload = await readJsonBody(req);
      const userId = String(payload.id || "").trim();
      const permissions = Array.isArray(payload.permissions) ? payload.permissions.map(String) : [];
      if (!userId) throw new Error("请提供账号 ID");
      const users = await loadUsers();
      const user = users.find((u) => u.id === userId);
      if (!user) throw new Error("没有找到这个账号");
      user.permissions = permissions;
      await saveUsers(users);
      sendJson(res, 200, { ok: true, user: publicUser(user) });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/operation-logs") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const pageSize = operationLogPageSize;
      const page = Math.max(1, Number(url.searchParams.get("page") || 1));
      const limit = Math.min(5000, Math.max(pageSize, Number(url.searchParams.get("limit") || 5000)));
      const userId = String(url.searchParams.get("userId") || "").trim();
      const action = String(url.searchParams.get("action") || "").trim();
      const platformId = String(url.searchParams.get("platformId") || "").trim();
      let logs = await loadOperationLogs();
      const summaryBase = filterOperationLogs(logs, { userId, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      logs = filterOperationLogs(logs, { userId, platformId, action });
      const ordered = logs.slice(-limit).reverse();
      const total = ordered.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const currentPage = Math.min(page, totalPages);
      const start = (currentPage - 1) * pageSize;
      sendJson(res, 200, {
        ok: true,
        logs: ordered.slice(start, start + pageSize),
        page: currentPage,
        pageSize,
        total,
        totalPages,
        todaySummary,
        retentionDays: 3,
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/operation-logs/export") {
    if (!requireAdmin(res, authUser)) return;
    try {
      const userId = String(url.searchParams.get("userId") || "").trim();
      const action = String(url.searchParams.get("action") || "").trim();
      const platformId = String(url.searchParams.get("platformId") || "").trim();
      const platformLabel = String(url.searchParams.get("platformLabel") || "").trim();
      let logs = await loadOperationLogs();
      const summaryBase = filterOperationLogs(logs, { userId, platformId });
      const todaySummary = todayOperationSummary(summaryBase);
      logs = filterOperationLogs(logs, { userId, platformId, action }).slice(-5000).reverse();
      const csv = operationLogsCsv(logs, todaySummary, { action, platformId, platformLabel });
      const filename = encodeURIComponent(`operation_logs_${new Date().toISOString().slice(0, 10)}.csv`);
      res.writeHead(200, {
        "content-type": "text/csv; charset=utf-8",
        "cache-control": "no-store",
        "content-disposition": `attachment; filename*=UTF-8''${filename}`,
      });
      res.end(csv);
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (url.pathname.startsWith("/api/") && !requireLoggedIn(res, authUser)) {
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/status") {
    const htmlStats = await stat(htmlPath).catch(() => null);
    sendJson(res, 200, {
      ok: true,
      hasApiKey: Boolean(config.apiKey),
      apiKey: config.apiKey,
      keyPreview: keyPreview(config.apiKey),
      model: config.model,
      baseUrl: config.baseUrl,
      htmlUpdatedAt: htmlStats?.mtime?.toISOString() || null,
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/config") {
    try {
      const payload = await readJsonBody(req);
      if (typeof payload.baseUrl === "string" && payload.baseUrl.trim()) {
        config.baseUrl = normalizeBaseUrl(payload.baseUrl);
      }
      if (typeof payload.model === "string" && payload.model.trim()) {
        config.model = payload.model.trim();
      }
      if (typeof payload.apiKey === "string" && payload.apiKey.trim()) {
        config.apiKey = payload.apiKey.trim();
      }
      await persistModelConfig();
      sendJson(res, 200, {
        ok: true,
        hasApiKey: Boolean(config.apiKey),
        apiKey: config.apiKey,
        keyPreview: keyPreview(config.apiKey),
        model: config.model,
        baseUrl: config.baseUrl,
      });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/scrape/status") {
    sendJson(res, 200, { ok: true, job: publicScrapeJob() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/scrape/schedule") {
    try {
      sendJson(res, 200, { ok: true, schedule: await publicScrapeSchedule() });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/scrape/schedule") {
    try {
      const payload = await readJsonBody(req);
      const schedule = await configureScrapeSchedule(payload);
      sendJson(res, 200, { ok: true, schedule });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }


  if (req.method === "GET" && url.pathname === "/api/scrape/presets") {
    try {
      const presets = await loadCookiePresets();
      sendJson(res, 200, { ok: true, presets: presets.map(publicCookiePreset) });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/scrape/preset") {
    try {
      const payload = await readJsonBody(req);
      const presetId = String(payload.presetId || "").trim();
      if (!presetId) throw new Error("请先选择要自动抓取的平台。");
      const job = await startPresetScrape(presetId, "自动抓取一次");
      sendJson(res, 200, { ok: true, job: publicScrapeJob(job) });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/scrape/multi") {
    try {
      const payload = await readJsonBody(req);
      await startMultiPresetScrape(payload);
      sendJson(res, 200, { ok: true, job: publicScrapeJob() });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/scrape") {
    try {
      const payload = await readJsonBody(req);
      const job = startScrape(payload);
      sendJson(res, 200, { ok: true, job: publicScrapeJob(job) });
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/scrape/cancel") {
    if (scrapeJob?.status === "running") {
      if (scrapeJob.child) {
        scrapeJob.child.kill();
        scrapeJob.child = null;
      }
      scrapeJob.status = "failed";
      scrapeJob.phase = "cancelled";
      scrapeJob.error = "已取消抓取任务";
      scrapeJob.finishedAt = new Date().toISOString();
      appendJobLog(scrapeJob, "抓取任务已取消。");
      sendJson(res, 200, { ok: true, job: publicScrapeJob() });
      return;
    }
    sendJson(res, 400, { ok: false, error: "当前没有可取消的抓取任务" });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/tanyu-config/status") {
    try {
      const platformId = url.searchParams.get("platformId") || "";
      sendJson(res, 200, { ok: true, config: await configStatus(platformId) });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/tanyu-config/apply") {
    try {
      const payload = await readJsonBody(req);
      const result = await applyTanyuConfig(payload);
      const log = await appendOperationLog(authUser, payload, result);
      recordConfigVersion(authUser, payload, result, log);
      broadcastRealtime("operation-log", { log, count: 1 });
      sendJson(res, 200, { ok: true, result, log });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/polish") {
    try {
      const payload = await readJsonBody(req);
      const result = await polish(payload);
      sendJson(res, 200, { ok: true, result, model: config.model });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
  });
});

await loadScrapeSchedule();
await loadRealtimeSyncState();
await loadManualReconcileState();
realtimeDb();
await loadModelConfig();
await loadUsers();
await armScrapeSchedule({ persist: false });
await armRealtimeSync({ persist: false });
await armManualReconcile({ persist: false });
setTimeout(() => {
  seedRealtimeBaselineFromOutputs().catch(() => {});
}, 1000);

server.listen(port, host, () => {
  console.log(`Tanyu polish server listening on http://${host}:${port}`);
  console.log(`Model: ${config.model}`);
  console.log(`Base URL: ${config.baseUrl}`);
  console.log(`API key configured: ${config.apiKey ? "yes" : "no"}`);
});

