import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import {
  adjustKnowledgePlatformStatsInMysql,
  ensureMysqlSchema,
  getKnowledgeCardDetailFromMysql,
  getKnowledgeCardsDetailFromMysql,
  loadKnowledgeDashboardStatsFromMysql,
  loadCookiePresetsFromMysql,
  mysqlReady,
  mysqlStatus,
  queryKnowledgeCardsFromMysql,
  replaceKnowledgeChunksForCardsInMysql,
  refreshKnowledgeListCacheToMysql,
  refreshKnowledgePlatformStatsToMysql,
  saveCookiePresetsToMysql,
  upsertKnowledgeCardsToMysql,
} from "./mysql_db.mjs";
import { normalizeKnowledgeText, cleanQuestionLine, parseKnowledgeQA } from "./knowledge_parser.mjs";
import { ocrImagesForContent, preserveImagesInResult, preserveMediaPerLogicScript, buildOcrContextBlock, imagePreserveRule } from "./ocr_helper.mjs";

const root = process.cwd();
const htmlPath = path.join(root, "outputs", "tanyu_knowledge_qa_browser.html");
const mysqlWorkbenchHtmlPath = path.join(root, "outputs", "tanyu_knowledge_mysql_workbench.html");
const cookiePresetPath = path.join(root, "work", "tanyu_cookie_presets.local.json");
const scrapeSchedulePath = path.join(root, "work", "tanyu_scrape_schedule.local.json");
const realtimeSyncPath = path.join(root, "work", "tanyu_realtime_sync.local.json");
const realtimeDbPath = path.join(root, "work", "tanyu_realtime_sync.sqlite");
const usersPath = path.join(root, "work", "tanyu_users.local.json");
const sessionsPath = path.join(root, "work", "tanyu_sessions.local.json");
const operationLogsPath = path.join(root, "work", "tanyu_operation_logs.local.json");
const syncChangesPath = path.join(root, "work", "tanyu_sync_changes.local.json");
const modelConfigPath = path.join(root, "work", "tanyu_model_config.local.json");
const modelSecretPath = path.join(root, "work", ".model_secret.key");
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
let realtimeSyncDb = null;
let realtimeSyncGeneration = 0;
const realtimeClients = new Map();
const realtimeLiveChangesCache = new Map();
let realtimeCleanupTimer = null;
let realtimeCleanupRunning = false;
let realtimeLastVacuumAt = 0;
const scrapeScheduleIntervalMs = 10 * 60 * 1000;
const realtimeSyncIntervalMs = 30000;
const realtimeLiveChangesCacheTtlMs = 8000;
const realtimeLiveChangesDefaultLimit = 2000;
const realtimeLiveChangesMaxLimit = 10000;
const liveChangesRetentionMs = 7 * 24 * 60 * 60 * 1000;
const liveChangesRetentionMaxRows = 5000;
const cardVersionsRetentionMs = 30 * 24 * 60 * 60 * 1000;
const cardVersionsRetentionMaxRows = 20000;
const realtimeCleanupIntervalMs = 10 * 60 * 1000;
const realtimeVacuumIntervalMs = 60 * 60 * 1000;
const scrapeMaxRetries = 1;
const scrapeRetryDelayMs = 5000;
const realtimeNewestPageSize = 60;
const realtimeDeleteScanIntervalMs = 30 * 60 * 1000;
const realtimeDeleteScanPagesPerCycle = 3;
const realtimeDeleteScanPageSize = 200;
const realtimeSyncLogItemLimit = 100;
const realtimeSyncLogKeep = 200;
const logRetentionMs = 3 * 24 * 60 * 60 * 1000;
const operationLogPageSize = 20;
const knowledgeDetailCacheTtlMs = 60 * 1000;
const knowledgeDetailCacheMax = 1000;
const knowledgeDetailCache = new Map();
const knowledgeListResponseCacheTtlMs = 60 * 1000;
const knowledgeListResponseCacheMax = 300;
const knowledgeListResponseCache = new Map();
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

function knowledgeDetailCacheKey(platformId, cardId) {
  return `${platformId}:${cardId}`;
}

function getKnowledgeDetailCache(platformId, cardId) {
  const key = knowledgeDetailCacheKey(platformId, cardId);
  const entry = knowledgeDetailCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > knowledgeDetailCacheTtlMs) {
    knowledgeDetailCache.delete(key);
    return null;
  }
  return entry.detail;
}

function setKnowledgeDetailCache(platformId, cardId, detail) {
  if (!detail) return;
  const key = knowledgeDetailCacheKey(platformId, cardId);
  knowledgeDetailCache.set(key, { at: Date.now(), detail });
  if (knowledgeDetailCache.size > knowledgeDetailCacheMax) {
    const overflow = knowledgeDetailCache.size - knowledgeDetailCacheMax;
    for (const oldKey of knowledgeDetailCache.keys()) {
      knowledgeDetailCache.delete(oldKey);
      if (knowledgeDetailCache.size <= knowledgeDetailCacheMax || knowledgeDetailCacheMax - knowledgeDetailCache.size >= overflow) break;
    }
  }
}

function clearKnowledgeDetailCache(refs = []) {
  const rows = Array.isArray(refs) ? refs : [];
  if (!rows.length) {
    knowledgeDetailCache.clear();
    return;
  }
  for (const ref of rows) {
    const platformId = String(ref?.platformId || "").trim();
    const cardId = String(ref?.cardId || "").trim();
    if (platformId && cardId) knowledgeDetailCache.delete(knowledgeDetailCacheKey(platformId, cardId));
  }
}

function knowledgeListResponseCacheKey(user, scope, query) {
  return JSON.stringify({
    userId: user?.id || "",
    role: user?.role || "",
    platformId: scope?.platformId || "all",
    platformIds: Array.isArray(scope?.platformIds) ? scope.platformIds.slice().sort() : [],
    search: query.search || "",
    qaStatus: query.qaStatus || "",
    cardType: query.cardType || "",
    openStatus: query.openStatus || "",
    trustStatus: query.trustStatus || "",
    page: Number(query.page || 1),
    pageSize: Number(query.pageSize || 200),
    includeStats: query.includeStats !== false,
  });
}

function getKnowledgeListResponseCache(key) {
  const entry = knowledgeListResponseCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > knowledgeListResponseCacheTtlMs) {
    knowledgeListResponseCache.delete(key);
    return null;
  }
  return entry.value;
}

function setKnowledgeListResponseCache(key, value, meta = {}) {
  knowledgeListResponseCache.set(key, {
    at: Date.now(),
    value,
    platformId: meta.platformId || "all",
    platformIds: Array.isArray(meta.platformIds) ? meta.platformIds.map(String) : [],
  });
  while (knowledgeListResponseCache.size > knowledgeListResponseCacheMax) {
    knowledgeListResponseCache.delete(knowledgeListResponseCache.keys().next().value);
  }
}

function clearKnowledgeListResponseCache(platformIds = []) {
  const affected = new Set((Array.isArray(platformIds) ? platformIds : [platformIds]).map(String).filter(Boolean));
  if (!affected.size) {
    knowledgeListResponseCache.clear();
    return;
  }
  for (const [key, entry] of knowledgeListResponseCache.entries()) {
    if (!entry || entry.platformId === "all") {
      knowledgeListResponseCache.delete(key);
      continue;
    }
    if (affected.has(String(entry.platformId || ""))) {
      knowledgeListResponseCache.delete(key);
      continue;
    }
    const scopedIds = Array.isArray(entry.platformIds) ? entry.platformIds.map(String) : [];
    if (!scopedIds.length || scopedIds.some((id) => affected.has(id))) {
      knowledgeListResponseCache.delete(key);
    }
  }
}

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
  const userPerms = Array.isArray(user.permissions) ? user.permissions.map(String) : [];
  const result = {
    id: user.id,
    name: user.name || user.id,
    role: user.role === "admin" ? "admin" : "platform",
    permissions: userPerms,
    hasPermissions: user.role === "admin" || userPerms.length > 0,
    createdAt: user.createdAt || "",
    createdBy: user.createdBy || "",
  };
  if (includePassword) {
    result.password = user.passwordPlain || "";
    result.hasPasswordRecord = Boolean(user.passwordPlain);
  }
  return result;
}

let usersCache = null;
let usersWriteChain = Promise.resolve();

async function loadUsers() {
  if (usersCache) return usersCache;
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
  usersCache = normalized;
  return usersCache;
}

async function saveUsers(users) {
  usersCache = users;
  const snapshot = JSON.stringify({ users }, null, 2);
  usersWriteChain = usersWriteChain.then(() => writeFile(usersPath, snapshot, "utf8"));
  return usersWriteChain;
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

function userPlatformScope(user, requestedPlatform = "all") {
  const requestId = String(requestedPlatform || "all").trim() || "all";
  if (user?.role === "admin") {
    return {
      platformId: requestId,
      platformIds: [],
      allowed: true,
    };
  }
  const platformIds = Array.isArray(user?.permissions) ? user.permissions.map(String).filter(Boolean) : [];
  if (!platformIds.length) {
    return { platformId: "all", platformIds, allowed: false, error: "您没有权限请联系管理员索要" };
  }
  if (platformIds.includes("*")) {
    // 根据 platformIds 过滤知识卡片，仅保留匹配 platform_id IN ('*') 的知识卡片
    return { platformId: requestId === "all" ? "all" : requestId, platformIds: [], allowed: true };
  }
  if (requestId !== "all" && !platformIds.includes(requestId)) {
    return { platformId: requestId, platformIds, allowed: false, error: "您没有该平台权限，请联系管理员。" };
  }
  return {
    platformId: requestId === "all" ? "all" : requestId,
    platformIds,
    allowed: true,
  };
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
    await writeFile(operationLogsPath, JSON.stringify({ logs }), "utf8");
  }
  return logs;
}

async function saveOperationLogs(logs) {
  await writeFile(operationLogsPath, JSON.stringify({ logs: pruneOperationLogs(logs) }, null, 2), "utf8");
}

async function loadSyncChanges() {
  const data = await readJsonFile(syncChangesPath, { logs: [] });
  const rawLogs = (Array.isArray(data) ? data : data.logs || []).filter(Boolean);
  const logs = pruneOperationLogs(rawLogs);
  if (logs.length !== rawLogs.length) {
    await writeFile(syncChangesPath, JSON.stringify({ logs }), "utf8");
  }
  return logs;
}

async function saveSyncChanges(logs) {
  await writeFile(syncChangesPath, JSON.stringify({ logs: pruneOperationLogs(logs) }, null, 2), "utf8");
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
  return "realtime";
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
  const logs = await loadSyncChanges();
  const entries = important.map((change) => operationLogFromRealtimeChange(change, { source, at }));
  logs.push(...entries);
  await saveSyncChanges(logs.slice(-3000));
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
        const MAX_ATTEMPTS = 3;
    const RETRY_DELAY_MS = 3000;
    let loginAttempt = 0;

    function looksLikeHtmlErrorPage(text) {
      return /<!doctype\s+html|<html[\s>]|no-js\s+ie6\s+oldie|cloudflare|cf-error|just a moment/i.test(String(text || ""));
    }

    async function submitLogin() {
      loginAttempt++;
      const id = document.getElementById("loginId").value.trim();
      const password = document.getElementById("loginPassword").value;
      if (!id || !password) {
        statusNode.className = "status error";
        statusNode.textContent = "请输入实名 ID 和密码";
        button.disabled = false;
        button.textContent = "登录";
        return;
      }
      statusNode.className = "status";
      statusNode.textContent = loginAttempt > 1
        ? "服务正在重启或网络异常，正在自动重试 " + loginAttempt + "/" + MAX_ATTEMPTS + " 次"
        : "正在登录...";
      try {
        const response = await fetch("/api/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ id, password }),
        });
        const text = await response.text();
        if (looksLikeHtmlErrorPage(text)) {
          const error = new Error("服务正在重启或网络异常，请稍候再试");
          error.retryable = true;
          throw error;
        }
        let data = {};
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          const error = new Error("服务器返回了非 JSON 响应（可能正在重启）");
          error.retryable = true;
          throw error;
        }
        if (!response.ok || !data.ok) throw new Error(data.error || "登录失败");
        button.textContent = "登录成功";
        statusNode.className = "status ok";
        statusNode.textContent = "已进入 OA 知识库配置后台，正在跳转...";
        notice.classList.add("show");
        setTimeout(() => location.replace("/"), 1200);
      } catch (error) {
        const retryable = error && (error.retryable === true || error instanceof TypeError);
        if (retryable && loginAttempt < MAX_ATTEMPTS) {
          statusNode.textContent = "重试中：" + (error.message || "网络异常") + "，" + Math.round(RETRY_DELAY_MS / 1000) + " 秒后自动重试...";
          button.disabled = false;
          button.textContent = "重试";
          setTimeout(submitLogin, RETRY_DELAY_MS);
          return;
        }
        statusNode.className = "status error";
        button.disabled = false;
        statusNode.textContent = "登录失败：" + (error.message || "网络异常或服务未就绪");
        button.textContent = "登录";
      }
    }

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      button.disabled = true;
      button.textContent = "登录中...";
      statusNode.className = "status";
      statusNode.textContent = "正在登录...";
      notice.classList.remove("show");
      loginAttempt = 0;
      submitLogin();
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
  const s = String(value);
  if (s.length <= 8) return "****";
  return s.slice(0, 4) + "****" + s.slice(-4);
}

let cachedModelEncryptionKey = null;
async function modelEncryptionKey() {
  if (cachedModelEncryptionKey) return cachedModelEncryptionKey;
  const envSecret = String(process.env.TANYU_MODEL_SECRET || "").trim();
  if (envSecret) {
    cachedModelEncryptionKey = createHash("sha256").update(envSecret).digest();
    return cachedModelEncryptionKey;
  }
  try {
    let raw = "";
    try {
      raw = String((await readFile(modelSecretPath, "utf8")) || "").trim();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (!raw) {
      raw = randomBytes(32).toString("hex");
      await writeFile(modelSecretPath, raw, { encoding: "utf8", mode: 0o600 });
    }
    cachedModelEncryptionKey = createHash("sha256").update(raw).digest();
    return cachedModelEncryptionKey;
  } catch (error) {
    console.warn("[model-secret] 无法获取加密密钥，API Key 加密失败", safeErrorMessage(error));
    return null;
  }
}

async function encryptSecret(plain) {
  const value = String(plain || "");
  if (!value) return "";
  const key = await modelEncryptionKey();
  if (!key) return value;
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    enc: "aes-256-gcm",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: encrypted.toString("base64"),
  };
}

async function decryptSecret(value) {
  if (typeof value === "string") return value;
  if (!value || value.enc !== "aes-256-gcm") return "";
  const key = await modelEncryptionKey();
  if (!key) return "";
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(value.iv, "base64"));
    decipher.setAuthTag(Buffer.from(value.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(value.data, "base64")), decipher.final()]).toString("utf8");
  } catch (error) {
    console.warn("[model-secret] API Key 解密失败", safeErrorMessage(error));
    return "";
  }
}

async function loadModelConfig() {
  const data = await readJsonFile(modelConfigPath, {});
  if (!process.env.OPENAI_BASE_URL && typeof data.baseUrl === "string" && data.baseUrl.trim()) {
    config.baseUrl = normalizeBaseUrl(data.baseUrl);
  }
  if (!process.env.OPENAI_MODEL && typeof data.model === "string" && data.model.trim()) {
    config.model = data.model.trim();
  }
  if (!process.env.OPENAI_API_KEY && data.apiKey) {
    const decrypted = await decryptSecret(data.apiKey);
    if (typeof decrypted === "string" && decrypted.trim()) {
      config.apiKey = decrypted.trim();
    }
  }
  // 旧版明文 Key 自动迁移为加密存储
  if (!process.env.OPENAI_API_KEY && typeof data.apiKey === "string" && data.apiKey.trim() && (await modelEncryptionKey())) {
    await persistModelConfig();
  }
}

async function persistModelConfig() {
  await writeFile(
    modelConfigPath,
    JSON.stringify({
      baseUrl: config.baseUrl,
      model: config.model,
      apiKey: await encryptSecret(config.apiKey),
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

function readCookieInputFromPreset(preset) {
  const candidates = [
    preset?.extensionCookie,
    preset?.configCookie,
    preset?.cookie,
    cookieInputFromPreset(preset || {}),
  ];
  for (const candidate of candidates) {
    const value = String(candidate || "").trim();
    if (!value) continue;
    try {
      return normalizeCookieInput(value).cookie;
    } catch {
      // Try the next available cookie source. A stale plugin cookie should not block manual cookies.
    }
  }
  return normalizeCookieInput(extensionCookieInputFromPreset(preset || {})).cookie;
}

function configCookieCandidates(preset) {
  const candidates = [];
  const seen = new Set();
  const push = (value, source) => {
    try {
      const cookie = normalizeCookieInput(value || "").cookie;
      if (!seen.has(cookie)) {
        seen.add(cookie);
        candidates.push({ cookie, source });
      }
    } catch {
      // 无法解析的 Cookie 源直接跳过
    }
  };
  push(preset?.extensionCookie, "extensionCookie");
  push(preset?.configCookie, "configCookie");
  push(preset?.cookie, "cookie");
  push(cookieInputFromPreset(preset || {}), "cookieInput");
  return candidates;
}

async function loadCookiePresets() {
  let rows = null;
  try {
    if (await mysqlReady()) {
      const mysqlRows = await loadCookiePresetsFromMysql();
      if (mysqlRows.length) rows = mysqlRows;
    }
  } catch {
    rows = null;
  }

  if (!rows) {
    let data = null;
    try {
      data = JSON.parse(await readFile(cookiePresetPath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return [];
      throw error;
    }
    rows = Array.isArray(data) ? data : data.presets || [];
  }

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
  // 将 presets 按 id 去重后生成 rows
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
  try {
    if (await mysqlReady()) await saveCookiePresetsToMysql(rows);
  } catch {
    // Keep JSON fallback writable even if MySQL is temporarily unavailable.
  }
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
  realtimeSyncDb.exec("PRAGMA journal_mode=WAL;");
  // WAL 模式下 NORMAL 是官方推荐配置：提交不逐条 fsync，仅在 checkpoint 落盘，
  // 避免这台机器上每条 UPDATE 约 26ms 的 fsync 开销（删除扫描 600 条曾卡 15s+）。
  realtimeSyncDb.exec("PRAGMA synchronous=NORMAL;");
  realtimeSyncDb.exec("PRAGMA busy_timeout=15000;");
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
    CREATE INDEX IF NOT EXISTS idx_cards_plat_del_upd ON cards(platform_id, deleted, updated_at DESC, card_id DESC);
    CREATE INDEX IF NOT EXISTS idx_cards_plat_del_scan ON cards(platform_id, deleted, scan_id);
    CREATE TABLE IF NOT EXISTS live_changes (
      platform_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      type TEXT NOT NULL,
      changed_at TEXT NOT NULL,
      change_json TEXT NOT NULL,
      PRIMARY KEY (platform_id, card_id)
    );
    CREATE INDEX IF NOT EXISTS idx_live_changes_changed_at ON live_changes(changed_at);
    CREATE INDEX IF NOT EXISTS idx_live_changes_platform_changed ON live_changes(platform_id, changed_at);
    CREATE INDEX IF NOT EXISTS idx_live_changes_platform_type ON live_changes(platform_id, type);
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
    CREATE INDEX IF NOT EXISTS idx_card_versions_created_at ON card_versions(created_at);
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
    realtimeSync.enabled = true; // always auto-enabled on boot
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

async function selectedRealtimePresets() {
  const presets = await loadCookiePresets();
  const ids = realtimeSync.presetIds.length ? new Set(realtimeSync.presetIds) : null;
  return ids ? presets.filter((preset) => ids.has(preset.id)) : presets;
}

async function publicRealtimeSyncState({ includeLogs = false } = {}) {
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
    logs: includeLogs ? realtimeSyncLogs(20, "realtime") : [],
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
  return perms.includes("*") || perms.includes(String(platformId || ""));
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
      const rawChange = type === change.type ? change : { ...change, type };
      const { oldRawJson: _oldRaw, newRawJson: _newRaw, ...slimChange } = rawChange;
      const storedChange = { ...slimChange, changedAt: nowIso };
      upsertStmt.run(platformId, cardId, type, nowIso, JSON.stringify(storedChange));
    }
    db.exec("COMMIT");
    realtimeLiveChangesCache.clear();
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

﻿function setRealtimeLiveChangesCache(key, payload) {
  realtimeLiveChangesCache.set(key, { at: Date.now(), payload });
  while (realtimeLiveChangesCache.size > 200) {
    const first = realtimeLiveChangesCache.keys().next().value;
    realtimeLiveChangesCache.delete(first);
  }
}

function realtimeLiveChangesForUser(user, limit = realtimeLiveChangesDefaultLimit) {

  const max = Math.max(1, Math.min(realtimeLiveChangesMaxLimit, Number(limit) || realtimeLiveChangesDefaultLimit));
  const cacheKey = String(user?.id || user?.name || "anon") + ":" + max;
  const cached = realtimeLiveChangesCache.get(cacheKey);
  if (cached && Date.now() - cached.at < realtimeLiveChangesCacheTtlMs) {
    return cached.payload;
  }
  const db = realtimeDb();
  const platformRows = db.prepare("SELECT DISTINCT platform_id FROM live_changes").all();
  const allowedPlatforms = platformRows
    .map((row) => String(row.platform_id || ""))
    .filter((platformId) => platformId && userCanAccessPlatform(user, platformId));
  const emptyPayload = {
    changes: [],
    deletedRefs: [],
    round: { added: 0, updated: 0, deleted: 0 },
    totalChanges: 0,
    truncated: false,
  };
  if (!allowedPlatforms.length) {
    setRealtimeLiveChangesCache(cacheKey, emptyPayload);
    return emptyPayload;
  }
  const perPlatformLimit = Math.max(1, Math.ceil(max / allowedPlatforms.length));
  const listStmt = db.prepare(
    "SELECT platform_id, card_id, type, changed_at, change_json FROM live_changes WHERE platform_id = ? ORDER BY changed_at DESC LIMIT ?",
  );
  const rawRows = [];
  for (const platformId of allowedPlatforms) {
    rawRows.push(...listStmt.all(platformId, perPlatformLimit));
  }
  rawRows.sort((a, b) => (a.changed_at < b.changed_at ? 1 : a.changed_at > b.changed_at ? -1 : 0));

  const changes = [];
  const deletedRefs = [];
  const round = { added: 0, updated: 0, deleted: 0 };
  const placeholders = allowedPlatforms.map(() => "?").join(",");
  const countRows = db.prepare(
    "SELECT type, COUNT(*) AS n FROM live_changes WHERE platform_id IN (" + placeholders + ") GROUP BY type",
  ).all(...allowedPlatforms);
  let totalChanges = 0;
  for (const row of countRows) {
    if (row.type === "added") round.added = Number(row.n) || 0;
    if (row.type === "updated") round.updated = Number(row.n) || 0;
    if (row.type === "deleted") round.deleted = Number(row.n) || 0;
    totalChanges += Number(row.n) || 0;
  }
  const deletedRows = db.prepare(
    "SELECT platform_id, card_id FROM live_changes WHERE platform_id IN (" + placeholders + ") AND type = 'deleted'",
  ).all(...allowedPlatforms);
  for (const row of deletedRows) {
    deletedRefs.push({ platformId: row.platform_id, cardId: row.card_id });
  }
  for (const row of rawRows) {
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
  const payload = {
    changes,
    deletedRefs,
    round,
    totalChanges,
    truncated: totalChanges > changes.length,
  };
  setRealtimeLiveChangesCache(cacheKey, payload);
  return payload;
}

function pruneRealtimeData({ vacuum = false } = {}) {
  const db = realtimeDb();
  const deleted = { liveChanges: 0, cardVersions: 0, vacuumed: false };
  const liveCutoff = new Date(Date.now() - liveChangesRetentionMs).toISOString();
  deleted.liveChanges += Number(db.prepare("DELETE FROM live_changes WHERE changed_at < ?").run(liveCutoff).changes || 0);
  const liveTotal = Number(db.prepare("SELECT COUNT(*) AS n FROM live_changes").get().n || 0);
  const liveOverflow = Math.max(0, liveTotal - liveChangesRetentionMaxRows);
  if (liveOverflow > 0) {
    deleted.liveChanges += Number(db.prepare(
      "DELETE FROM live_changes WHERE changed_at < (SELECT changed_at FROM live_changes ORDER BY changed_at DESC LIMIT 1 OFFSET ?)",
    ).run(liveChangesRetentionMaxRows - 1).changes || 0);
  }
  const versionsCutoff = new Date(Date.now() - cardVersionsRetentionMs).toISOString();
  deleted.cardVersions += Number(db.prepare("DELETE FROM card_versions WHERE created_at < ?").run(versionsCutoff).changes || 0);
  const versionsTotal = Number(db.prepare("SELECT COUNT(*) AS n FROM card_versions").get().n || 0);
  const versionsOverflow = Math.max(0, versionsTotal - cardVersionsRetentionMaxRows);
  if (versionsOverflow > 0) {
    deleted.cardVersions += Number(db.prepare(
      "DELETE FROM card_versions WHERE id < (SELECT id FROM card_versions ORDER BY id DESC LIMIT 1 OFFSET ?)",
    ).run(cardVersionsRetentionMaxRows - 1).changes || 0);
  }
  realtimeLiveChangesCache.clear();
  const totalDeleted = Number(deleted.liveChanges || 0) + Number(deleted.cardVersions || 0);
  if (vacuum || (totalDeleted > 5000 && Date.now() - realtimeLastVacuumAt > realtimeVacuumIntervalMs)) {
    realtimeLastVacuumAt = Date.now();
    const t0 = Date.now();
    db.exec("VACUUM");
    deleted.vacuumed = true;
    console.log("[realtime] SQLite VACUUM done in " + (Date.now() - t0) + "ms, total pruned rows: " + totalDeleted);
  }
  if (totalDeleted > 0) {
    console.log("[realtime] pruned live_changes=" + deleted.liveChanges + ", card_versions=" + deleted.cardVersions + ", vacuumed=" + deleted.vacuumed);
  }
  return deleted;
}

async function armRealtimeCleanup() {
  if (realtimeCleanupTimer) {
    clearTimeout(realtimeCleanupTimer);
    realtimeCleanupTimer = null;
  }
  realtimeCleanupTimer = setTimeout(() => {
    if (realtimeCleanupRunning) return;
    realtimeCleanupRunning = true;
    try {
      pruneRealtimeData();
    } catch (error) {
      console.warn("[realtime] prune failed:", safeErrorMessage(error));
    } finally {
      realtimeCleanupRunning = false;
      armRealtimeCleanup();
    }
  }, realtimeCleanupIntervalMs);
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
  realtimeLiveChangesCache.clear();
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
  if (event === "status") {
    return user ? payload : null;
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
    cookie: readCookieInputFromPreset(preset),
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

function realtimeCardListFingerprint(card) {
  return JSON.stringify({
    id: String(card?.id || ""),
    title: pickKnowledgeTitle(card),
    type: String(card?.type || ""),
    ifOpen: Boolean(card?.ifOpen),
    ifBelievable: Boolean(card?.ifBelievable),
    labels: labelsForKnowledgeCard(card),
    lastUpdatedAt: String(card?.lastUpdatedAt || ""),
    version: String(card?.version ?? ""),
  });
}

function realtimeCardHasFullContent(card) {
  return Array.isArray(card?.content) && card.content.length > 0;
}

function realtimeCardNeedsDetail(existing, pageCard) {
  if (!existing || existing.deleted) return true;
  let storedCard = null;
  try {
    storedCard = JSON.parse(existing.raw_json || "{}");
  } catch {
    storedCard = null;
  }
  if (!realtimeCardHasFullContent(storedCard)) return true;
  return realtimeCardListFingerprint(storedCard) !== realtimeCardListFingerprint(pageCard);
}

function touchRealtimeCardSeen(preset, cardId, nowIso, scanId = "") {
  if (!scanId || !preset?.platformId || !cardId) return;
  realtimeDb().prepare(`
    UPDATE cards
    SET last_seen_at = ?, scan_id = ?
    WHERE platform_id = ? AND card_id = ? AND deleted = 0
  `).run(nowIso, scanId, preset.platformId, cardId);
}

async function upsertRealtimeCardFromPage(preset, pageCard, nowIso, { scanId = "" } = {}) {
  if (!pageCard?.id) return null;
  const db = realtimeDb();
  const existing = db.prepare(
    "SELECT hash, deleted, first_seen_at, raw_json FROM cards WHERE platform_id = ? AND card_id = ?",
  ).get(preset.platformId, pageCard.id);
  if (!realtimeCardNeedsDetail(existing, pageCard)) {
    touchRealtimeCardSeen(preset, pageCard.id, nowIso, scanId);
    return null;
  }

  let card = pageCard;
  if (!realtimeCardHasFullContent(pageCard)) {
    // 列表接口已返回完整内容时直接使用，避免逐张串行回源详情接口拖慢同步/删除扫描。
    try {
      const detailCard = await fetchKnowledgeCardDetailById(readCookieInputFromPreset(preset), pageCard.id);
      if (scanId) realtimeDeleteScanDetailFetches += 1;
      if (detailCard?.id) card = detailCard;
    } catch {
      if (existing && !existing.deleted) {
        touchRealtimeCardSeen(preset, pageCard.id, nowIso, scanId);
        return null;
      }
    }
  }
  return upsertRealtimeCard(preset, card, nowIso, { scanId });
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

function mysqlCardPayloadFromRaw(preset, card, nowIso, { deleted = false } = {}) {
  if (!preset?.platformId || !card?.id) return null;
  const rawJson = JSON.stringify(card);
  const item = realtimeItemFromCard(preset, card);
  const fullText = realtimeCardFullText(card);
  return {
    platformId: preset.platformId,
    platformLabel: preset.label || item.platformLabel || "",
    cardId: card.id || "",
    cardTitle: item.cardTitle || pickKnowledgeTitle(card),
    cardType: card.type || item.cardType || "",
    ifOpen: Boolean(card.ifOpen),
    ifBelievable: Boolean(card.ifBelievable),
    labels: item.labels || labelsForKnowledgeCard(card),
    lastUpdatedAt: card.lastUpdatedAt || "",
    hash: sha256(rawJson),
    qaCount: Number(item.qaCount || 0),
    nonQaCount: Number(item.nonQaCount || 0),
    chunkCount: Number(item.chunkCount || 0),
    deleted: Boolean(deleted),
    firstSeenAt: nowIso,
    lastSeenAt: nowIso,
    liveChangedAt: nowIso,
    sortAt: deleted ? (parseShanghaiUnix(card.lastUpdatedAt) ? card.lastUpdatedAt : nowIso) : nowIso,
    searchText: [
      item.cardTitle,
      item.cardType,
      ...(item.labels || []),
      item.q,
      item.a,
      item.preview,
      fullText,
    ].filter(Boolean).join("\n"),
    raw: card,
  };
}

function mysqlChunksFromRawCard(preset, card) {
  if (!preset?.platformId || !card?.id) return [];
  const title = pickKnowledgeTitle(card);
  return (Array.isArray(card.content) ? card.content : [])
    .map((chunk, index) => {
      const rawContent = normalizeKnowledgeText(chunk?.content);
      if (!rawContent && !chunk?.id) return null;
      const parsed = rawContent ? parseKnowledgeQA(rawContent) : null;
      return {
        platformId: preset.platformId,
        cardId: card.id || "",
        chunkId: chunk?.id || `${card.id}:${chunk?.index ?? index + 1}`,
        chunkIndex: chunk?.index ?? index + 1,
        cardTitle: title,
        rawContent,
        q: parsed?.q || "",
        a: parsed?.a || "",
      };
    })
    .filter(Boolean);
}

async function mirrorKnowledgeChangesToMysql(changes, nowIso) {
  if (!Array.isArray(changes) || !changes.length) return { cards: 0, chunks: 0 };
  if (!(await mysqlReady())) return { cards: 0, chunks: 0 };
  const cards = [];
  const chunks = [];
  const replaceRefs = [];
  const statDeltas = {};

  for (const change of changes) {
    const summary = change?.card || {};
    const platformId = String(summary.platformId || summary.item?.platformId || "").trim();
    const platformLabel = String(summary.platformLabel || summary.item?.platformLabel || "").trim();
    if (!platformId) continue;
    const preset = { platformId, label: platformLabel || platformId };
    const rawJson = change.type === "deleted"
      ? (change.oldRawJson || "")
      : (change.newRawJson || "");
    let card = null;
    try {
      card = rawJson ? JSON.parse(rawJson) : null;
    } catch {
      card = null;
    }
    if (!card?.id && summary.cardId) {
      card = {
        id: summary.cardId,
        title: summary.cardTitle || "",
        type: summary.item?.cardType || "",
        ifOpen: summary.item?.ifOpen,
        ifBelievable: summary.item?.ifBelievable,
        labels: summary.item?.labels || [],
        lastUpdatedAt: summary.item?.lastUpdatedAt || nowIso,
        content: [],
      };
    }
    if (!card?.id) continue;
    const deleted = change.type === "deleted";
    const cardPayload = mysqlCardPayloadFromRaw(preset, card, nowIso, { deleted });
    if (!cardPayload) continue;
    cards.push(cardPayload);
    if (change.type === "added") statDeltas[platformId] = (statDeltas[platformId] || 0) + 1;
    if (change.type === "deleted") statDeltas[platformId] = (statDeltas[platformId] || 0) - 1;
    if (!deleted) {
      replaceRefs.push({ platformId, cardId: card.id });
      chunks.push(...mysqlChunksFromRawCard(preset, card));
    }
  }

  if (cards.length) await upsertKnowledgeCardsToMysql(cards);
  const chunkCount = replaceRefs.length
    ? await replaceKnowledgeChunksForCardsInMysql(replaceRefs, chunks)
    : 0;
  const cacheRefs = cards.map((card) => ({ platformId: card.platformId, cardId: card.cardId }))
    .filter((ref) => ref.platformId && ref.cardId);
  if (cacheRefs.length) await refreshKnowledgeListCacheToMysql(cacheRefs);
  await adjustKnowledgePlatformStatsInMysql(statDeltas);
  await refreshKnowledgePlatformStatsToMysql();
  return {
    cards: cards.length,
    chunks: chunkCount,
    refs: cacheRefs,
    platformIds: [...new Set(cacheRefs.map((ref) => ref.platformId))],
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
  const tDetect = Date.now();
  const previousRows = db.prepare(`
    SELECT card_id, title, updated_at, raw_json
    FROM cards
    WHERE platform_id = ? AND deleted = 0
    ORDER BY updated_at DESC, card_id DESC
    LIMIT ?
  `).all(preset.platformId, realtimeNewestPageSize);
  console.log("[sync] " + new Date().toISOString() + " detectRecentDeletedCards select " + (Date.now() - tDetect) + "ms platform=" + preset.platformId);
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

const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));
let realtimeDeleteScanDetailFetches = 0;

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
  realtimeDeleteScanDetailFetches = 0;
  const scanStartAt = Date.now();

  while (pagesLeft > 0 && safety > 0) {
    safety -= 1;
    const preset = presets[realtimeDeleteScan.platformIndex % presets.length];
    if (!realtimeDeleteScan.scanId || realtimeDeleteScan.platformId !== preset.platformId) {
      beginRealtimeDeletePlatformScan(preset, nowIso);
    }

    realtimeSync.currentPlatform = `${preset.label} 删除检测`;

    const pageStartAt = Date.now();
    const page = await fetchKnowledgePageForSync(preset, realtimeDeleteScan.cursor, realtimeDeleteScanPageSize);
    const results = page.results || [];
    pagesLeft -= 1;
    realtimeDeleteScan.pagesScanned += 1;
    realtimeDeleteScan.cardsSeen += results.length;

    if (results.length) {
      const loopStartAt = Date.now();
      let cardIndex = 0;
      let changedCount = 0;
      for (const card of results) {
        const cardStartAt = Date.now();
        const change = await upsertRealtimeCardFromPage(preset, card, nowIso, { scanId: realtimeDeleteScan.scanId });
        const cardMs = Date.now() - cardStartAt;
        if (cardMs > 500) console.log(`[sync] ${new Date().toISOString()} delete-scan slow card ${cardMs}ms id=${card?.id || ""} platform=${preset.platformId}`);
        if (change) { changes.push(change); changedCount += 1; }
        cardIndex += 1;
        if (cardIndex % 20 === 0) await yieldToEventLoop();
      }
      console.log(`[sync] ${new Date().toISOString()} delete-scan page fetch=${Date.now() - pageStartAt}ms loop=${Date.now() - loopStartAt}ms n=${results.length} detail=${realtimeDeleteScanDetailFetches} changed=${changedCount} platform=${preset.platformId}`);
    } else {
      console.log(`[sync] ${new Date().toISOString()} delete-scan empty page fetch=${Date.now() - pageStartAt}ms platform=${preset.platformId}`);
    }

    await yieldToEventLoop();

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
  console.log(`[sync] ${new Date().toISOString()} delete-scan step done ${Date.now() - scanStartAt}ms detail=${realtimeDeleteScanDetailFetches}`);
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
        "", // 不再保存完整原始 JSON，避免 SQLite 持续膨胀
        "",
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
  reconcileDeletes = false,
  forceLog = false,
} = {}) {
  const important = (Array.isArray(changes) ? changes : []).filter((change) =>
    change?.type === "added" || change?.type === "updated" || change?.type === "deleted"
  );
  const round = roundFromChanges(important);
  const tVer = Date.now();
  const versionCount = recordKnowledgeVersions(important, { source, at: nowIso });
  console.log("[sync] publish: recordKnowledgeVersions " + (Date.now() - tVer) + "ms");
  let mysqlMirror = { cards: 0, chunks: 0 };
  try {
    const tMy = Date.now();
    mysqlMirror = await mirrorKnowledgeChangesToMysql(important, nowIso);
    console.log("[sync] publish: mysqlMirror " + (Date.now() - tMy) + "ms");
  } catch (error) {
    console.warn("Mirror realtime knowledge changes to MySQL failed:", safeErrorMessage(error));
  }
  if (important.length) {
    const changedRefs = important.map((change) => {
      const card = change?.card || {};
      const item = card.item || {};
      return {
        platformId: card.platformId || item.platformId || "",
        cardId: card.cardId || item.cardId || "",
      };
    }).filter((ref) => ref.platformId && ref.cardId);
    const changedPlatformIds = [...new Set(changedRefs.map((ref) => String(ref.platformId)))];
    clearKnowledgeDetailCache(changedRefs);
    clearKnowledgeListResponseCache(changedPlatformIds);
  }
  const tLive = Date.now();
  recordRealtimeLiveChanges(important, nowIso);
  console.log("[sync] publish: recordRealtimeLiveChanges " + (Date.now() - tLive) + "ms");
  const tOp = Date.now();
  const operationEntries = await appendRealtimeOperationLogs(important, { source, at: nowIso });
  console.log("[sync] publish: appendRealtimeOperationLogs " + (Date.now() - tOp) + "ms");
  const tLog = Date.now();
  const log = writeRealtimeSyncLog(nowIso, round, important, { force: forceLog, source });
  console.log("[sync] publish: writeRealtimeSyncLog " + (Date.now() - tLog) + "ms");
  const eventChanges = important.slice(0, 1000);
  const deletedRefs = deletedRefsFromChanges(important);
  if (important.length || deletedRefs.length || log) {
    broadcastRealtime("changes", {
      reconcileDeletes,
      source,
      round,
      changes: eventChanges,
      snapshots: [],
      deletedRefs,
      log,
      operationLogCount: operationEntries.length,
      versionCount,
      mysqlMirror,
      totalChanges: important.length,
      truncated: important.length > eventChanges.length,
    });
  }
  return { round, log, operationEntries, versionCount };
}

async function runRealtimeSyncCycle({ reconcileDeletes = false, source = "realtime" } = {}) {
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
  const cycleT0 = Date.now();
  try {
    const presets = await selectedRealtimePresets();
    realtimeSync.platformLabels = presets.map((preset) => preset.label);
    realtimeSync.currentPlatform = presets.length > 1 ? "多平台" : (presets[0]?.label || "");

    // 实时同步平台发生变化
    const platformErrors = [];
    for (const preset of presets) {
      try {
        const tFetch = Date.now();
        const page = await fetchKnowledgePageForSync(preset, null, realtimeNewestPageSize);
        console.log("[sync] " + new Date().toISOString() + " fetch page " + (Date.now() - tFetch) + "ms platform=" + preset.platformId);
        const results = page.results || [];
        const tUps = Date.now();
        changes.push(...detectRecentDeletedCards(preset, results, nowIso));
        for (const card of results) {
          const change = await upsertRealtimeCardFromPage(preset, card, nowIso);
          if (change) changes.push(change);
        }
        console.log("[sync] " + new Date().toISOString() + " upsert loop " + (Date.now() - tUps) + "ms n=" + results.length + " platform=" + preset.platformId);
      } catch (e) {
        platformErrors.push(preset.label + ": " + (e.message || "抓取失败"));
      }
    }
    console.log("[sync] " + new Date().toISOString() + " cycle fetch+detect+upsert " + (Date.now() - cycleT0) + "ms changes=" + changes.length + " platforms=" + presets.length);
    if (platformErrors.length > 0) {
      realtimeSync.lastError = "多平台抓取失败: " + platformErrors.join("; ");
    }
    if (reconcileDeletes || shouldRunBackgroundDeleteScan()) {
      try {
        await runRealtimeDeleteScanStep(presets, nowIso, changes, snapshots, { force: reconcileDeletes });
      } catch (e) {
        const deleteScanError = "多平台抓取失败: " + (e.message || "抓取失败");
        realtimeSync.lastError = realtimeSync.lastError
          ? realtimeSync.lastError + "; " + deleteScanError
          : deleteScanError;
      }
    }

    for (const change of changes) change.changedAt = nowIso;
    const published = await publishKnowledgeChanges(changes, {
      source,
      nowIso,
      reconcileDeletes,
      forceLog: Boolean(reconcileDeletes),
    });
    realtimeSync.round = published.round || { added: 0, updated: 0, deleted: 0 };
    realtimeSync.lastSyncAt = nowIso;
    if (reconcileDeletes) realtimeSync.lastDeleteCheckAt = nowIso;
    realtimeSync.currentPlatform = "";
    console.log("[sync] " + new Date().toISOString() + " cycle TOTAL " + (Date.now() - cycleT0) + "ms");
    await saveRealtimeSyncState();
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
  // 上游接口报错（如 HTTP 500）重试 3 次仍失败时，下次间隔提升到 60 秒
  // 避免上游持续故障时高频轮询和日志刷屏
  const effectiveIntervalMs = realtimeSync.lastError
    ? Math.max(realtimeSync.intervalMs, 60000)
    : realtimeSync.intervalMs;
  realtimeSync.nextRunAt = new Date(Date.now() + effectiveIntervalMs).toISOString();
  if (persist) await saveRealtimeSyncState();
  realtimeSyncTimer = setTimeout(() => {
    if (generation !== realtimeSyncGeneration || !realtimeSync.enabled) return;
    runRealtimeSyncCycle({})
      .catch(() => {})
      .finally(() => {
        if (generation !== realtimeSyncGeneration || !realtimeSync.enabled) return;
        armRealtimeSync({ persist: true, generation }).catch(() => {});
      });
  }, effectiveIntervalMs);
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
    runRealtimeSyncCycle({}).catch(() => {});
  }
  return publicRealtimeSyncState();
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
    cookie: readCookieInputFromPreset(preset),
    platformLabel: preset.label,
    platformId: preset.platformId,
    trigger,
  });
}

function scrapeTaskFromPreset(preset) {
  const normalized = normalizeCookieInput(readCookieInputFromPreset(preset));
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

  const onExit = async (code) => {
    if (code !== 0) {
      if ((task.retryCount || 0) < scrapeMaxRetries) {
        task.retryCount = (task.retryCount || 0) + 1;
        task.status = "pending";
        appendJobLog(
          job,
          `[${job.currentIndex + 1}/${job.totalPlatforms}] ${task.platformLabel} 抓取进程退出码：${code}，${Math.round(scrapeRetryDelayMs / 1000)} 秒后自动重试（第 ${task.retryCount}/${scrapeMaxRetries} 次）`,
        );
        setTimeout(() => {
          if (job.status !== "running" || job.phase === "cancelled") return;
          task.status = "running";
          task.error = "";
          job.phase = "multi_scraping";
          appendJobLog(job, `[${job.currentIndex + 1}/${job.totalPlatforms}] 重试抓取：${task.platformLabel}`);
          spawnScrapeProcess(job, task, onExit);
        }, scrapeRetryDelayMs);
        return;
      }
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
  };
  spawnScrapeProcess(job, task, onExit);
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

function writeCompressed(res, statusCode, body, headers = {}) {
  const accept = res.__req?.headers?.["accept-encoding"] || "";
  const ct = String(headers["content-type"] || "");
  const compressible =
    ct.includes("text/") ||
    ct.includes("application/json") ||
    ct.includes("javascript") ||
    ct.includes("svg");
  let payload = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  if (compressible && accept.includes("gzip") && payload.length >= 512 && !headers["content-encoding"]) {
    try {
      const gz = gzipSync(payload);
      if (gz.length < payload.length) {
        payload = gz;
        headers = { ...headers, "content-encoding": "gzip" };
      }
    } catch (error) {
      console.warn("[gzip] ????:", safeErrorMessage(error));
    }
  }
  res.writeHead(statusCode, {
    ...headers,
    "content-length": String(payload.length),
  });
  res.end(payload);
}

function sendJson(res, statusCode, data, headers = {}) {
  writeCompressed(res, statusCode, JSON.stringify(data), {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  });
}

function sendText(res, statusCode, body, contentType = "text/plain; charset=utf-8", headers = {}) {
  writeCompressed(res, statusCode, body, {
    "content-type": contentType,
    "cache-control": "no-store",
    ...headers,
  });
}

// ? HTML ?????? + ETag???????????? 310KB?
const htmlFileCache = new Map();
async function readCachedHtml(filePath) {
  const st = await stat(filePath).catch(() => null);
  if (!st) throw new Error("???????: " + filePath);
  let entry = htmlFileCache.get(filePath);
  if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
    const body = await readFile(filePath, "utf8");
    const etag = '"' + createHash("sha1").update(body).digest("hex").slice(0, 20) + '"';
    entry = { mtimeMs: st.mtimeMs, size: st.size, body, etag };
    htmlFileCache.set(filePath, entry);
    if (htmlFileCache.size > 8) {
      const firstKey = htmlFileCache.keys().next().value;
      if (firstKey) htmlFileCache.delete(firstKey);
    }
  }
  return entry;
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    chunks.push(chunk);
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error("请求内容过大");
  }
  if (!chunks.length) return {};
  const body = Buffer.concat(chunks).toString("utf8");
  if (body.includes("\uFFFD")) {
    console.warn("[api] 请求体检测到 U+FFFD 乱码字符（UTF-8 边界异常），请留意后续结果。");
  }
  return body ? JSON.parse(body) : {};
}

function extractOutputText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }

  const parts = [];
  const fallback = [];
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      const text = content?.text || content?.content || content?.value;
      if (typeof text !== "string") continue;
      if (content?.type === "reasoning_text" || item?.type === "reasoning") {
        fallback.push(text);
      } else {
        parts.push(text);
      }
    }
  }
  return (parts.length ? parts : fallback).join("\n").trim();
}

function extractChatText(data) {
  const message = data?.choices?.[0]?.message || {};
  const content = message.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => part?.text || part?.content || "")
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  // DeepSeek 等模型在思考模式下可能只返回 reasoning_content，正式 content 为空。
  // 思考过程不能当作话术发出，这里返回空串，让上层走强化重试。
  if (message.reasoning_content) return "";
  return "";
}

function safeErrorMessage(error) {
  const message = String(error?.message || error || "润色失败").replace(/sk-[A-Za-z0-9_*.-]{8,}/g, "sk-***");
  return looksLikeHtmlErrorPage(message)
    ? "上游接口返回了网页错误页，不是有效 JSON 数据。请检查公网服务、Cookie 或模型 Base URL 后重试。"
    : message;
}

function looksLikeHtmlErrorPage(text) {
  return /<!doctype\s+html|<html[\s>]|no-js\s+ie6\s+oldie|cloudflare|cf-error|just a moment/i.test(String(text || ""));
}

function upstreamErrorMessage(source, status, text) {
  if (looksLikeHtmlErrorPage(text)) {
    return `${source}返回了网页错误页，不是有效 JSON 数据。HTTP ${status || "-"}。通常是 Cookie 失效、网关/Cloudflare 异常、Base URL 填错或请求被重定向。`;
  }
  const compact = String(text || "").replace(/\s+/g, " ").trim().slice(0, 500);
  return compact || `HTTP ${status || "-"}`;
}

function systemPrompt() {
  return [
    "你是电商售前客服话术助手，负责生成/润色可直接发给买家的回复话术。",
    "只能基于给定内容、平台、标题、标签信息，不编造价格、库存、赠品、物流时效、售后政策或承诺。",
    "保留原有事实与限制；不确定的信息用温和方式引导买家以页面或客服确认结果为准。",
    "语气自然、清楚、有服务感，适合电商聊天窗口。",
    "输出时由你自行判断这段话术是否需要被知识库自动分段：需要连在一起发出的话术，行内不要用句号、感叹号等结束符号结尾；需要分成多条的话术，就分行表示。",
    "你的回复必须只包含最终话术正文本身，禁止输出任何解释、思考过程、注意事项、内部提醒或以“我们”“注意”“要求”开头的说明。",
    "直接输出话术正文，不要输出解释、标题或 Markdown（唯一的例外：原知识片段包含图片/视频时，回复末尾原样保留该媒体的 Markdown），不要输出 Q:/A: 标签；需要分成多条时用 1. 2. 3. 编号分行输出，即使只有一条回复也要以 1. 开头。",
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
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90000);
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + key,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    const timedOut = error?.name === "AbortError";
    return {
      data: null,
      endpoint,
      ok: false,
      status: 0,
      text: timedOut ? "模型服务请求超时（90 秒），已自动中断，请稍后重试" : String(error?.message || error || "请求失败"),
      htmlError: false,
      invalidJson: false,
      contentType: "",
      timedOut,
      error,
    };
  }
  clearTimeout(timer);
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = null;
  }
  const htmlError = looksLikeHtmlErrorPage(text);
  const invalidJson = Boolean(text && !data);
  return {
    data,
    endpoint,
    ok: response.ok && !htmlError && !invalidJson,
    status: response.status,
    text,
    htmlError,
    invalidJson,
    contentType: response.headers.get("content-type") || "",
  };
}

async function streamChatCompletion(endpoint, body, apiKey, { onDelta } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  let response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + (apiKey || config.apiKey),
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (error) {
    clearTimeout(timer);
    const timedOut = error?.name === "AbortError";
    return { ok: false, error: timedOut ? "模型服务请求超时（60 秒），已自动中断，请稍后重试" : String(error?.message || error || "请求失败") };
  }
  clearTimeout(timer);
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => "");
    return { ok: false, error: responseMessage({ status: response.status, text, data: null, htmlError: looksLikeHtmlErrorPage(text), invalidJson: false, contentType: "" }) };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        let chunk;
        try { chunk = JSON.parse(data); } catch { continue; }
        const content = typeof chunk?.choices?.[0]?.delta?.content === "string" ? chunk.choices[0].delta.content : "";
        if (content && onDelta) onDelta(content);
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      const data = tail.slice(5).trim();
      if (data && data !== "[DONE]") {
        try {
          const chunk = JSON.parse(data);
          const content = typeof chunk?.choices?.[0]?.delta?.content === "string" ? chunk.choices[0].delta.content : "";
          if (content && onDelta) onDelta(content);
        } catch {}
      }
    }
  } catch (error) {
    return { ok: false, error: String(error?.message || error || "流式读取失败") };
  }
  return { ok: true };
}

function responseMessage(result) {
  if (result.htmlError || looksLikeHtmlErrorPage(result.text)) {
    return upstreamErrorMessage("模型服务", result.status, result.text);
  }
  if (result.invalidJson) {
    return `模型服务返回的不是有效 JSON。HTTP ${result.status || "-"}，Content-Type：${result.contentType || "-"}`;
  }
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
    /not found|cannot post|unknown request|unsupported endpoint|no route|invalid url|no upstream|upstream.*available|channel.*serve/i.test(message)
  );
}

function makeResponseBody(payload, _model, jsonMode) {
  const modelName = _model || config.model;
  const body = {
    model: modelName,
    max_output_tokens: 2048,
    temperature: 0.7,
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
  if (jsonMode && (payload?.mode === "direct" || payload?.mode === "logic" || payload?.mode === "logic_refine")) {
    body.response_format = { type: "json_object" };
  }
  return body;
}

function makeChatBody(payload, _model, jsonMode) {
  const modelName = _model || config.model;
  const body = {
    model: modelName,
    max_tokens: 2048,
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
  if (jsonMode && (payload?.mode === "direct" || payload?.mode === "logic" || payload?.mode === "logic_refine")) {
    body.response_format = { type: "json_object" };
  }
  return body;
}

function modeFromPayload(payload) {
  const mode = String(payload?.mode || "qa");
  if (mode === "direct" || mode === "logic" || mode === "logic_refine") return mode;
  return "qa";
}

function looksLikeValidPolish(text, mode) {
  const s = String(text || "");
  if (isTemplateEchoText(s)) return false;
  const hasBuyer = new RegExp(BUYER_LINE_RE.source, "m").test(s);
  if (mode === "direct") return hasBuyer && /^\s*回复\s*[:：]/m.test(s);
  if (mode === "logic" || mode === "logic_refine") {
    return hasBuyer && (/^\s*判断逻辑/m.test(s) || /^\s*话术内容/m.test(s) || /^\s*•话术[ABC]\s*[:：]/m.test(s));
  }
  return true;
}

function isTemplateEchoText(text) {
  const s = String(text || "");
  return /去重合并后的买家咨询|第\d+条完整回复|判断标准，如：|条件主题，如：/.test(s);
}

function stripPolishMeta(text, mode) {
  let out = String(text || "").trim();
  if (mode === "direct" || mode === "logic" || mode === "logic_refine") {
    const lines = out.split(/\r?\n/);
    let start = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
      if (BUYER_LINE_RE.test(lines[i])) {
        start = i;
        break;
      }
    }
    if (start >= 0) {
      let end = -1;
      for (let i = start; i < lines.length; i++) {
        if (/^\s*(?:\d+\s*[.、．]|•|话术[ABC]\s*[:：])/.test(lines[i])) end = i;
      }
      if (end >= start) {
        out = lines.slice(start, end + 1).join("\n").trim();
      } else {
        out = lines.slice(start).join("\n").trim();
      }
    }
  }
  return out;
}

function pickField(obj, keys) {
  for (const key of keys) {
    const v = obj?.[key];
    if (v !== undefined && v !== null && String(v).trim() !== "") return v;
  }
  return undefined;
}

function normText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function splitNumbered(text) {
  const s = String(text || "").trim();
  if (!s) return [];
  const lines = s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const numbered = lines.filter((x) => /^\d+\s*[.、．]/.test(x));
  if (numbered.length >= 2) return numbered.map((x) => x.replace(/^\d+\s*[.、．]\s*/, "").trim());
  return [s];
}

function parsePolishJson(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1].trim() : s;
  const tryParse = (str) => {
    try {
      const obj = JSON.parse(str);
      return obj && typeof obj === "object" && !Array.isArray(obj) ? obj : null;
    } catch {
      return null;
    }
  };
  let obj = tryParse(candidate);
  if (!obj) {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) obj = tryParse(candidate.slice(start, end + 1));
  }
  return obj;
}

function normalizePolishJson(obj, mode) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const buyer = pickField(obj, ["buyer_consult", "buyerConsult", "intent", "q"]);
  if (!buyer) return null;
  if (isTemplateEchoText(buyer)) return null;
  if (mode === "direct") {
    let items = pickField(obj, ["reply_items", "replyItems", "items", "replies_list", "replies"]);
    if (Array.isArray(items)) {
      items = items.map((item) => normText(item).replace(/^\s*\d+\s*[.、．]\s*/, "")).filter(Boolean);
    } else if (typeof items === "string") {
      items = splitNumbered(items);
    }
    if (!Array.isArray(items) || items.length === 0) return null;
    if (items.some((item) => isTemplateEchoText(item))) return null;
    return { buyer_consult: normText(buyer), reply_items: items };
  }
  const theme = normText(pickField(obj, ["condition_theme", "conditionTheme", "theme"])).replace(/^根据\s*/, "") || "条件";
  const std = normText(pickField(obj, ["condition_std", "conditionStd", "std", "standard"])).replace(/^根据\s*/, "");
  let judgments = pickField(obj, ["judgments", "conditions", "branches", "rules"]);
  if (Array.isArray(judgments)) {
    judgments = judgments
      .map((j) => ({
        rule: normText(pickField(j, ["rule", "condition", "cond", "if"])).replace(/^(?:若|如果|假如)\s*/, ""),
        target: normText(pickField(j, ["target", "reply", "answer", "branch"])) || "A",
      }))
      .filter((j) => j.rule);
  } else {
    return null;
  }
  if (judgments.length === 0) return null;
  let replies = pickField(obj, ["replies", "reply_map", "replyMap", "answers", "contents"]);
  if (Array.isArray(replies)) {
    const map = {};
    judgments.forEach((j, i) => {
      const letter = j.target.replace(/话术/i, "").trim().toUpperCase();
      if (replies[i] !== undefined) map[letter] = normText(replies[i]);
    });
    replies = map;
  }
  if (!replies || typeof replies !== "object" || Array.isArray(replies)) return null;
  const usable = judgments.some((j) => {
    const letter = j.target.replace(/话术/i, "").trim().toUpperCase();
    const r = replies[letter] ?? replies[j.target] ?? replies["话术" + j.target];
    return Boolean(normText(r));
  });
  if (!usable) return null;
  if (isTemplateEchoText(JSON.stringify(replies))) return null;
  return {
    buyer_consult: normText(buyer),
    condition_theme: theme,
    condition_std: std,
    judgments,
    replies,
  };
}

function assemblePolishFromJson(obj, mode, fallbackBuyer) {
  const norm = normalizePolishJson(obj, mode);
  if (!norm) return null;
  const buyer = normalizeBuyerConsult(fallbackBuyer || norm.buyer_consult) || "买家咨询";
  const out = [];
  out.push(/^(?:当\s*)?(?:买家|客户|顾客|用户|消费者|卖家)/.test(buyer) ? buyer : "买家咨询" + buyer);
  if (mode === "direct") {
    out.push("");
    out.push("回复：");
    out.push("");
    let itemIdx = 0;
    for (const item of norm.reply_items) {
      if (/^<br\s*\/?>$/i.test(String(item).trim())) continue;
      if (isMediaLine(item)) {
        out.push(cleanMediaLine(item));
        continue;
      }
      itemIdx += 1;
      out.push(itemIdx + ". " + item);
    }
    return out.join("\n");
  }
  const condLine = norm.condition_std
    ? "根据【" + norm.condition_theme + "】和" + norm.condition_std + "的对比结果发对应的话术:"
    : "根据【" + norm.condition_theme + "】发对应的话术:";
  out.push("");
  out.push("回复：");
  out.push("");
  out.push(condLine);
  out.push("判断逻辑");
  for (const j of norm.judgments) {
    out.push("•若" + j.rule + "→回复话术" + j.target.replace(/话术/i, "").trim().toUpperCase());
  }
  out.push("");
  out.push("话术内容");
  let logicIdx = 0;
  for (const j of norm.judgments) {
    const letter = j.target.replace(/话术/i, "").trim().toUpperCase();
    const r = norm.replies[letter] ?? norm.replies[j.target] ?? norm.replies["话术" + j.target];
    const rNorm = normText(r);
    if (/^<br\s*\/?>$/i.test(String(r || "").trim())) continue;
    if (isMediaLine(rNorm)) {
      out.push(cleanMediaLine(rNorm));
      continue;
    }
    logicIdx += 1;
    out.push(logicIdx + ". 话术" + letter + "：" + rNorm);
  }
  return out.join("\n");
}function normalizeBuyerConsult(value) {
  const raw = String(value || "").trim();
  if (!raw) return "";
  const seen = new Set();
  const out = [];
  for (const part of raw.split(/[\/\n；;，,、]+/)) {
    let item = cleanQuestionLine(part).replace(/\s+/g, " ").trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out.join("/");
}

function cleanIntentLine(value) {
  return String(value || "")
    .replace(/^\s*Q\s*[:：]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function intentLine(payload) {
  const raw = normalizeBuyerConsult(payload.buyerConsult || payload.item?.q || "");
  if (raw) return raw;
  return "买家咨询";
}

function contextLines(payload) {
  const item = payload.item || {};
  const labels = Array.isArray(item.labels) ? item.labels.join("、") : "";
  return [
    `平台：${item.platformLabel || "-"}`,
    `平台内编号：${item.platformNo || "-"}`,
    `全局编号：${item.globalNo || "-"}`,
    `卡片标题：${item.cardTitle || "-"}`,
    `标签：${labels || "-"}`,
    "",
  ].join("\n");
}

function ocrContextBlock(payload) {
  return buildOcrContextBlock(payload?.ocrImages);
}

function imagePreserveNote(payload) {
  const note = imagePreserveRule();
  const images = Array.isArray(payload?.ocrImages) ? payload.ocrImages.filter((img) => img && img.ok && String(img.text || "").trim()) : [];
  if (images.length) return note + " 原片段有图片时，图片也要一并保留在回复末尾。";
  return note;
}

function logicMediaNote(payload) {
  const images = Array.isArray(payload?.ocrImages) ? payload.ocrImages.filter((img) => img && img.ok && String(img.text || "").trim()) : [];
  let note = "原知识片段包含图片/视频时，「话术内容」中每一条话术（话术A、话术B…）的末尾都必须原样附上原片段包含的所有图片/视频（每张/每段单独一行，格式与原文一致：图片 ![商品详情](图片URL \"商品详情\")，视频 ![[视频URL '视频标题']]）；即使某条话术与图片/视频关系不大也必须带上，确保买家能看到；原片段没有图片/视频时不要输出。";
  if (images.length) note += " 原片段有图片时，图片也要一并保留在每条话术末尾。";
  return note;
}

function buildPrompt(payload) {
  const mode = modeFromPayload(payload);
  if (mode === "direct") return buildDirectPrompt(payload);
  if (mode === "logic") return buildLogicPrompt(payload, false);
  if (mode === "logic_refine") return buildLogicPrompt(payload, true);
  return buildQaPrompt(payload);
}

function buildQaPrompt(payload) {
  const item = payload.item || {};
  const sourceType = payload.sourceType === "draft" ? "draft" : "qa";
  const answerLabel = sourceType === "draft"
    ? "参考原文/摘要（当前未写 A，请生成可直接回复买家的话术）："
    : "当前回复 A：";
  return [
    contextLines(payload),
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
    ocrContextBlock(payload) || "",
    imagePreserveNote(payload),
    "",
    "请直接输出优化后的 A 回复话术，不要输出解释、标题、编号或 Markdown（唯一的例外：原片段包含图片/视频时，在回复末尾原样保留该媒体的 Markdown）。",
  ].join("\n");
}

function buildDirectPrompt(payload) {
  const item = payload.item || {};
  const original = String(item.a || item.preview || "").trim();
  return [
    contextLines(payload),
    "任务：生成「不需要判断逻辑」的直接回复话术（纯知识点补充/直接回复）。",
    "",
    "买家咨询（可能是多个说法，需要去重合并）：",
    payload.buyerConsult || item.q || "-",
    "",
    original ? "原话术/原文参考（可修改或重写，也可不用）：" + original : "",
    ocrContextBlock(payload) || "",
    "原知识片段包含图片/视频时，不需要在 JSON 中输出媒体内容，写回时会自动原样保留。",
    "",
    "输出要求：只输出一个 JSON 对象，不要输出任何解释、说明、Markdown 或代码块。JSON 格式如下：",
    '{"buyer_consult":"去重合并后的买家问法（不要带 Q：或“买家咨询”前缀），多个说法用 / 分隔成一行","reply_items":["第1条完整回复","第2条完整回复"]}',
    "",
    "reply_items 中每条是一句完整的回复；由你自行判断是否需要分段：需要连在一起发出的话术，行内不要用句号、感叹号等结束符号结尾；需要分成多条就拆成多个 reply_items。",
    "",
    "要求：",
    "- 先直接回答买家问题，再按需补充规则、限制和注意事项；",
    "- 只依据给定内容，不编造价格、库存、赠品、物流时效、售后政策或承诺；",
    "- 润色风格：" + (payload.styleInstruction || "自然亲切，清楚简洁。"),
    "- 补充要求：" + (payload.customInstruction || "无"),
  ].filter(Boolean).join("\n");
}

function buildLogicPrompt(payload, refine) {
  const item = payload.item || {};
  const original = String(item.a || item.preview || "").trim();
  const lines = [contextLines(payload)];
  if (refine) {
    lines.push(
      "任务：在已有「判断逻辑话术」基础上，只润色其中一条话术，其他内容原样保留。",
      "",
      "已有判断逻辑话术：",
      String(payload.currentBlock || "").trim() || "-",
      "",
      "本次只润色话术" + String(payload.refineTarget || "A") + "，其他部分（买家咨询、判断逻辑、另一条话术）保持原样。",
      ocrContextBlock(payload) || "",
      "原知识片段包含图片/视频时，不需要在 JSON 的 replies 中输出媒体内容；写回时会自动为每一条话术（话术A、话术B…）末尾原样补上原片段包含的所有图片/视频。",
      "",
      "输出要求：只输出一个 JSON 对象（不要解释、Markdown 或代码块），JSON 格式如下：",
      '{"buyer_consult":"去重合并后的买家问法（不要带 Q：或“买家咨询”前缀），多个说法用 / 分隔","condition_theme":"条件主题，如：当前时间","condition_std":"判断标准，如：16:00","judgments":[{"rule":"条件1判断","target":"A"},{"rule":"条件2判断","target":"B"}],"replies":{"A":"回复话术A","B":"回复话术B"}}',
      "",
      "其中 replies 中话术" + String(payload.refineTarget || "A") + "必须是润色后的新内容，其他字段必须与已有话术保持一致。",
      "",
      "润色风格：" + (payload.styleInstruction || "自然亲切，清楚简洁。"),
      "补充要求：" + (payload.customInstruction || "无"),
    );
    return lines.filter(Boolean).join("\n");
  }
  lines.push(
    "任务：生成「需要判断逻辑」的话术（同一咨询在不同条件下给不同回复）。",
    "",
    "买家咨询（可能是多个说法，需要去重合并）：",
    payload.buyerConsult || item.q || "-",
    "",
    original ? "原话术/原文参考（可作为条件与内容的依据，也可不用）：" + original : "",
    ocrContextBlock(payload) || "",
    "原知识片段包含图片/视频时，不需要在 JSON 的 replies 中输出媒体内容；写回时会自动为每一条话术（话术A、话术B…）末尾原样补上原片段包含的所有图片/视频。",
    "",
    payload.logicInput ? "操作者提供的判断逻辑（必须严格按此逻辑生成）：" + payload.logicInput : "如果没有提供判断逻辑，请根据原话术/原文自动推断判断条件（如时间、数量、地区、订单状态、商品版本等），给出清晰的判断逻辑。",
    "",
    "输出要求：只输出一个 JSON 对象（不要解释、Markdown 或代码块），JSON 格式如下：",
    '{"buyer_consult":"去重合并后的买家问法（不要带 Q：或“买家咨询”前缀），多个说法用 / 分隔","condition_theme":"条件主题，如：当前时间","condition_std":"判断标准，如：16:00","judgments":[{"rule":"当前时间<16:00","target":"A"},{"rule":"当前时间≥16:00","target":"B"}],"replies":{"A":"回复话术A","B":"回复话术B"}}',
    "",
    "judgments 一般 2 个分支（最多 3 个，target 依次为 A/B/C），replies 的 key 必须与 judgments 的 target 一一对应。",
    "每条话术内部由你判断是否需要分段：需要连在一起发出的话术，行内不要用句号、感叹号结尾；需要分成多条，就在话术内用 1. 2. 3. 分行。",
    "",
    "要求：",
    "- 判断条件要具体、可执行，最好与买家的咨询点直接相关；",
    "- 话术A/话术B 是同一咨询在不同条件下的完整回复；",
    "- 只依据给定内容，不编造价格、库存、赠品、物流时效、售后政策或承诺；",
    "- 润色风格：" + (payload.styleInstruction || "自然亲切，清楚简洁。"),
    "- 补充要求：" + (payload.customInstruction || "无"),
  );
  return lines.filter(Boolean).join("\n");
}

function buildStreamPrompt(payload) {
  const mode = modeFromPayload(payload);
  if (mode === "direct") return buildDirectStreamPrompt(payload);
  if (mode === "logic") return buildLogicStreamPrompt(payload, false);
  if (mode === "logic_refine") return buildLogicStreamPrompt(payload, true);
  return buildQaStreamPrompt(payload);
}

function buildQaStreamPrompt(payload) {
  const item = payload.item || {};
  const sourceType = payload.sourceType === "draft" ? "draft" : "qa";
  const answerLabel = sourceType === "draft"
    ? "参考原文/摘要（当前未写 A，请生成可直接回复买家的话术）："
    : "当前回复 A：";
  return [
    contextLines(payload),
    "任务：润色/生成买家回复话术。",
    "",
    "买家咨询意图 Q：",
    item.q || "-",
    "",
    answerLabel,
    item.a || "-",
    "",
    "润色风格：" + (payload.styleInstruction || "自然亲切，清楚简洁。"),
    "补充要求：" + (payload.customInstruction || "无"),
    ocrContextBlock(payload) || "",
    imagePreserveNote(payload),
    "",
    "输出要求：直接输出优化后的话术正文本身，不要输出 JSON、不要输出解释、标题或 Markdown（唯一的例外：原片段包含图片/视频时，在回复末尾原样保留该媒体的 Markdown），不要输出 Q:/A: 标签。",
    "由你自行判断这段话术是否需要被知识库自动分段：需要连成一句话发出时，行内不要用句号、感叹号结尾；需要分成多条就分行。",
  ].join("\n");
}

function buildDirectStreamPrompt(payload) {
  const item = payload.item || {};
  const original = String(item.a || item.preview || "").trim();
  return [
    contextLines(payload),
    "任务：生成「不需要判断逻辑」的直接回复话术（纯知识点补充/直接回复）。",
    "",
    "买家咨询（可能是多个说法，需要去重合并）：",
    payload.buyerConsult || item.q || "-",
    "",
    original ? "原话术/原文参考（可修改或重写，也可不用）：" + original : "",
    ocrContextBlock(payload) || "",
    imagePreserveNote(payload),
    "",
    "输出要求：直接输出话术正文，格式必须如下（不要输出 JSON、不要输出解释；买家咨询后空一行，回复：后空一行）：",
    "买家咨询：去重合并后的买家问法（多个说法用 / 分隔成一行）",
    "",
    "回复：",
    "",
    "1. 第一条完整回复",
    "2. 第二条完整回复",
    "即使只有一条回复，也必须以 \"1. \" 开头；例如：\"1. 亲，单只耳机重量约 5g，佩戴轻盈无负担哦～",
    "",
    "说明：",
    "- 每条是一句完整回复；需要连成一句话发出时，行内不要用句号、感叹号结尾；需要分成多条就分行；",
    "- 先直接回答买家问题，再按需补充规则、限制和注意事项；",
    "- 只依据给定内容，不编造价格、库存、赠品、物流时效、售后政策或承诺；",
    "- 润色风格：" + (payload.styleInstruction || "自然亲切，清楚简洁。"),
    "- 补充要求：" + (payload.customInstruction || "无"),
  ].filter(Boolean).join("\n");
}

function buildLogicStreamPrompt(payload, refine) {
  const item = payload.item || {};
  const original = String(item.a || item.preview || "").trim();
  const lines = [contextLines(payload)];
  if (refine) {
    lines.push(
      "任务：在已有「判断逻辑话术」基础上，只润色其中一条话术，其他内容原样保留。",
      "",
      "已有判断逻辑话术：",
      String(payload.currentBlock || "").trim() || "-",
      "",
      "本次只润色话术" + String(payload.refineTarget || "A") + "，其他部分（买家咨询、判断逻辑、另一条话术）保持原样。",
      ocrContextBlock(payload) || "",
      logicMediaNote(payload),
      "",
      "输出要求：直接输出完整的话术正文（不要输出 JSON、不要输出解释），格式如下：",
      "买家咨询：去重合并后的买家问法（多个说法用 / 分隔成一行）",
      "",
      "回复：",
      "",
      "根据【条件主题】和判断标准发对应的话术:",
      "判断逻辑",
      "•若条件1→回复话术A",
      "•若条件2→回复话术B",
      "",
      "话术内容",
      "1. 话术A：...",
      "2. 话术B：...",
      "",
      "其中话术" + String(payload.refineTarget || "A") + "必须是润色后的新内容，其他部分保持原样。",
      "润色风格：" + (payload.styleInstruction || "自然亲切，清楚简洁。"),
      "补充要求：" + (payload.customInstruction || "无"),
    );
    return lines.filter(Boolean).join("\n");
  }
  lines.push(
    "任务：生成「需要判断逻辑」的话术（同一咨询在不同条件下给不同回复）。",
    "",
    "买家咨询（可能是多个说法，需要去重合并）：",
    payload.buyerConsult || item.q || "-",
    "",
    original ? "原话术/原文参考（可作为条件与内容的依据，也可不用）：" + original : "",
    ocrContextBlock(payload) || "",
    logicMediaNote(payload),
    "",
    payload.logicInput ? "操作者提供的判断逻辑（必须严格按此逻辑生成）：" + payload.logicInput : "如果没有提供判断逻辑，请根据原话术/原文自动推断判断条件（如时间、数量、地区、订单状态、商品版本等），给出清晰的判断逻辑。",
    "",
    "输出要求：直接输出话术正文（不要输出 JSON、不要输出解释），格式如下：",
    "买家咨询：去重合并后的买家问法（多个说法用 / 分隔成一行）",
    "",
    "回复：",
    "",
    "根据【条件主题】和判断标准发对应的话术:",
    "判断逻辑",
    "•若条件1→回复话术A",
    "•若条件2→回复话术B",
    "",
    "话术内容",
    "1. 话术A：...",
    "2. 话术B：...",
    "",
    "要求：",
    "- 判断逻辑一般 2 个分支（最多 3 个，话术依次为 A/B/C）；",
    "- 话术A/话术B 是同一咨询在不同条件下的完整回复；",
    "- 每条话术内部由你判断是否需要分段：需要连成一句话发出时，行内不要用句号、感叹号结尾；需要分成多条就分行；",
    "- 只依据给定内容，不编造价格、库存、赠品、物流时效、售后政策或承诺；",
    "- 润色风格：" + (payload.styleInstruction || "自然亲切，清楚简洁。"),
    "- 补充要求：" + (payload.customInstruction || "无"),
  );
  return lines.filter(Boolean).join("\n");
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

async function tanyuRequest(pathname, { cookie, method = "GET", params, data, retries = 2 } = {}) {
  const url = new URL(pathname, tanyuApiBase);
  for (const [key, value] of Object.entries(params || {})) {
    if (value != null && value !== "") url.searchParams.set(key, String(value));
  }
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (attempt > 0) {
      await new Promise((resolve) => setTimeout(resolve, 800 * attempt));
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          cookie,
          "content-type": "application/json",
          referer: "https://agent.tanyuai.com/v2/agent-builder/knowledge-base",
          "user-agent": "Mozilla/5.0",
        },
        body: data == null ? undefined : JSON.stringify(data),
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      lastError = err.name === "AbortError" ? new Error("探域接口请求超时，请检查网络或稍后重试") : err;
      continue;
    }
    clearTimeout(timer);
    const text = await response.text();
    let body = null;
    try { body = text ? JSON.parse(text) : {}; } catch { body = null; }

    if (looksLikeHtmlErrorPage(text)) {
      lastError = new Error(upstreamErrorMessage("探域接口", response.status, text));
      continue;
    }
    if (text && !body) {
      lastError = new Error(`探域接口返回的不是有效 JSON。HTTP ${response.status}`);
      continue;
    }
    if (!response.ok && response.status >= 500) {
      lastError = new Error(`探域接口服务器错误（HTTP ${response.status}），已重试 ${attempt + 1} 次`);
      continue;
    }
    if (!response.ok) {
      throw new Error(`探域接口请求失败：HTTP ${response.status} ${upstreamErrorMessage("探域接口", response.status, text)}`);
    }
    if (!body || body.success === false || body.code === 0) {
      throw new Error(body?.msg || body?.message || upstreamErrorMessage("探域接口", response.status, text) || "探域接口返回失败");
    }
    return body.data ?? body;
  }
  throw lastError || new Error("探域接口请求失败：所有重试均已耗尽");
}

function parseJsonMaybe(value) {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return null;
  }
}

function isKnowledgeCardObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const id = String(value.id || value.cardId || "").trim();
  if (!id) return false;
  return Boolean(
    Array.isArray(value.content) ||
    value.includeCondition ||
    value.excludeCondition ||
    value.productCondition ||
    value.labelInfos ||
    value.labels ||
    value.type ||
    Object.prototype.hasOwnProperty.call(value, "ifOpen") ||
    Object.prototype.hasOwnProperty.call(value, "ifBelievable") ||
    value.lastUpdatedAt
  );
}

function findKnowledgeCardObject(value, depth = 0, seen = new Set()) {
  if (!value || depth > 8) return null;
  if (typeof value !== "object") return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (isKnowledgeCardObject(value)) return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findKnowledgeCardObject(item, depth + 1, seen);
      if (found) return found;
    }
    return null;
  }
  const priorityKeys = ["data", "result", "card", "knowledgeCard", "knowledge", "item", "body", "response"];
  for (const key of priorityKeys) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
    const found = findKnowledgeCardObject(value[key], depth + 1, seen);
    if (found) return found;
  }
  for (const item of Object.values(value)) {
    const found = findKnowledgeCardObject(item, depth + 1, seen);
    if (found) return found;
  }
  return null;
}

function extractKnowledgeCardId(value, depth = 0, seen = new Set()) {
  if (!value || depth > 8) return "";
  if (typeof value === "string") return "";
  if (typeof value !== "object") return "";
  if (seen.has(value)) return "";
  seen.add(value);
  const directKeys = ["id", "cardId", "knowledgeCardId", "knowledgeId", "card_id"];
  for (const key of directKeys) {
    const candidate = String(value[key] || "").trim();
    if (/^[A-Za-z0-9_-]{12,}$/.test(candidate)) return candidate;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = extractKnowledgeCardId(item, depth + 1, seen);
      if (found) return found;
    }
    return "";
  }
  for (const item of Object.values(value)) {
    const found = extractKnowledgeCardId(item, depth + 1, seen);
    if (found) return found;
  }
  return "";
}

function knowledgeEventAction(event = {}) {
  const explicit = String(event.action || "").trim().toLowerCase();
  const urlText = String(event.url || "").toLowerCase();
  const method = String(event.method || "").toUpperCase();
  if (/knowledge-card\/(?:page|detail)(?:\?|$|\/)/.test(urlText)) return "";
  if (explicit === "deleted" || /delete|remove/.test(urlText) || method === "DELETE") return "deleted";
  if (explicit === "added" || /add|create/.test(urlText)) return "added";
  if (explicit === "updated" || /update|save|enable|disable|open|close|switch|status/.test(urlText)) return "updated";
  if (/knowledge-card/.test(urlText) && (method === "POST" || method === "PUT" || method === "PATCH")) return "updated";
  return "";
}

function cardIdFromKnowledgeEvent(event, requestJson, responseJson, card) {
  if (card?.id) return String(card.id).trim();
  try {
    const parsedUrl = new URL(String(event?.url || ""), tanyuApiBase);
    for (const key of ["id", "cardId", "knowledgeCardId", "knowledgeId"]) {
      const candidate = String(parsedUrl.searchParams.get(key) || "").trim();
      if (candidate) return candidate;
    }
  } catch {
    // Ignore malformed captured URLs.
  }
  return extractKnowledgeCardId(responseJson) || extractKnowledgeCardId(requestJson);
}

async function fetchKnowledgeCardDetailById(cookie, cardId) {
  const detail = await tanyuRequest("/api/kbe/v1/knowledge-card/detail", {
    cookie,
    params: { id: cardId },
  });
  return findKnowledgeCardObject(detail) || (isKnowledgeCardObject(detail) ? detail : null);
}

function markRealtimeCardDeletedFromEvent(preset, cardId, nowIso, fallbackCard = null) {
  if (!preset?.platformId || !cardId) return null;
  const db = realtimeDb();
  const existing = db.prepare(
    "SELECT card_id, title, deleted, first_seen_at, raw_json FROM cards WHERE platform_id = ? AND card_id = ?",
  ).get(preset.platformId, cardId);
  if (existing?.deleted) return null;

  const fallbackRaw = fallbackCard?.id ? JSON.stringify(fallbackCard) : "";
  const rawJson = existing?.raw_json || fallbackRaw || JSON.stringify({
    id: cardId,
    title: "",
    type: "",
    content: [],
    ifOpen: false,
    ifBelievable: false,
    labels: [],
    lastUpdatedAt: nowIso,
  });
  const title = existing?.title || (fallbackCard ? pickKnowledgeTitle(fallbackCard) : "");
  const hash = sha256(rawJson);
  db.prepare(`
    INSERT INTO cards (platform_id, card_id, title, updated_at, version, hash, deleted, first_seen_at, last_seen_at, scan_id, raw_json)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    ON CONFLICT(platform_id, card_id) DO UPDATE SET
      title = COALESCE(NULLIF(excluded.title, ''), cards.title),
      deleted = 1,
      last_seen_at = excluded.last_seen_at,
      raw_json = COALESCE(NULLIF(cards.raw_json, ''), excluded.raw_json)
  `).run(
    preset.platformId,
    cardId,
    title,
    fallbackCard?.lastUpdatedAt || nowIso,
    String(fallbackCard?.version ?? ""),
    hash,
    existing?.first_seen_at || nowIso,
    nowIso,
    "plugin-event",
    rawJson,
  );

  return storedDeletedChange(preset, {
    card_id: cardId,
    title,
    raw_json: rawJson,
  });
}

async function processPluginKnowledgeEvent(payload = {}) {
  const event = payload.event || payload;
  const action = knowledgeEventAction(event);
  if (!action) {
    return { ok: true, ignored: true, reason: "不是知识卡片变更接口" };
  }

  const normalizedCookie = normalizeCookieInput(String(payload.cookie || ""));
  const platformId = String(payload.platformId || normalizedCookie.platformId || "").trim();
  const platformLabel = String(payload.platformLabel || knownPlatformLabels[platformId] || platformId).trim();
  if (!platformId) throw new Error("插件事件缺少平台 ID。");

  const presets = await loadCookiePresets();
  const storedPreset = presets.find((preset) => String(preset.platformId || "") === platformId);
  const preset = {
    ...(storedPreset || {}),
    platformId,
    label: storedPreset?.label || platformLabel || platformId,
    extensionCookie: normalizedCookie.cookie,
  };
  const cookie = normalizedCookie.cookie || readCookieInputFromPreset(preset);
  const requestJson = parseJsonMaybe(event.requestBody || event.requestJson);
  const responseJson = parseJsonMaybe(event.responseBody || event.responseJson);
  let card = findKnowledgeCardObject(responseJson) || findKnowledgeCardObject(requestJson);
  const cardId = cardIdFromKnowledgeEvent(event, requestJson, responseJson, card);
  if (!cardId) {
    return { ok: true, ignored: true, action, reason: "没有识别到知识卡片 ID" };
  }

  const nowIso = new Date().toISOString();
  let change = null;
  if (action === "deleted") {
    change = markRealtimeCardDeletedFromEvent(preset, cardId, nowIso, card);
  } else {
    try {
      const detailCard = await fetchKnowledgeCardDetailById(cookie, cardId);
      if (detailCard?.id) card = detailCard;
    } catch {
      // The just-saved request body is still useful when detail is temporarily unavailable.
    }
    if (!card?.id) {
      return { ok: true, ignored: true, action, cardId, reason: "没有拿到完整知识卡片内容" };
    }
    change = upsertRealtimeCard(preset, card, nowIso, { scanId: "plugin-event" });
  }

  if (!change) {
    return { ok: true, ignored: true, action, cardId, reason: "内容没有变化或已处理" };
  }

  change.changedAt = nowIso;
  change.note = "插件捕获探域后台变更接口";
  const published = await publishKnowledgeChanges([change], {
    source: "realtime",
    nowIso,
    forceLog: true,
  });
  realtimeSync.lastSyncAt = nowIso;
  realtimeSync.round = published.round || roundFromChanges([change]);
  await saveRealtimeSyncState();
  await broadcastRealtimeStatus();
  return {
    ok: true,
    ignored: false,
    action,
    changeType: change.type,
    cardId,
    platformId,
    platformLabel: preset.label,
    round: published.round,
  };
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
  const mode = modeFromPayload(payload);
  const q = String(pair.q || payload.buyerConsult || item.q || "").trim();

  if (!platformId) throw new Error("缺少平台 ID，无法选择配置 Cookie。");
  if (!cardId) throw new Error("缺少知识卡片 ID。");
  if (!result) throw new Error("请先生成或填写要写回的话术内容。");
  if (mode === "qa" && !q) throw new Error("缺少 Q 买家咨询意图。");
  const hasReplacementChar = /[\uFFFD]/.test(result) || /[\uFFFD]/.test(q);
  if (hasReplacementChar) {
    throw new Error("待写回内容包含乱码字符（乱码），已阻止配置到探域后台，请重新生成后再配置。");
  }

  const preset = await findConfigPresetByPlatformId(platformId);
  if (!preset) throw new Error("没有找到这个平台的 Cookie 预设。");
  if (!preset.hasExtensionCookie && !preset.hasConfigCookie) throw new Error(`平台「${preset.label}」还没有配置写回后台专用 Cookie。`);

  // 写回探域后台专用 Cookie 候选：优先插件 Cookie（extensionCookie），依次回退
  const cookieCandidates = configCookieCandidates(preset);
  if (!cookieCandidates.length) throw new Error(`平台「${preset.label}」的 Cookie 均无法解析。`);

  let detail;
  let usedCookieSource = "";
  for (const candidate of cookieCandidates) {
    try {
      detail = await tanyuRequest("/api/kbe/v1/knowledge-card/detail", {
        cookie: candidate.cookie,
        params: { id: cardId },
        retries: 1,
      });
      usedCookieSource = candidate.source;
      break;
    } catch (upstreamError) {
      console.warn(`[Config] 探域详情接口使用 ${candidate.source} Cookie 失败: ${upstreamError.message}`);
    }
  }

  if (!detail) {
    // 探域上游不可用时，尝试从 MySQL 缓存读取卡片数据
    console.warn(`[Config] 探域详情接口全部 Cookie 均失败，回退到本地 MySQL 缓存`);
    const cached = await getKnowledgeCardDetailFromMysql(platformId, cardId);
    if (!cached) {
      throw new Error(`探域后台当前不可用，且本地没有该卡片的缓存。请确认 Cookie 后重新抓取，或稍后重试。`);
    }
    detail = cached;
    // 标记为缓存数据
    detail._fromCache = true;
    usedCookieSource = "mysql-cache";
    // 缓存详情缺少顶层 content 时，从 raw（完整上游卡片 JSON）补齐
    const rawCard = (detail.raw && typeof detail.raw === "object")
      ? detail.raw
      : (typeof detail.rawJson === "string" ? (parseJsonMaybe(detail.rawJson) || {}) : {});
    const rawContent = Array.isArray(rawCard.content) ? rawCard.content : (Array.isArray(detail.content) ? detail.content : []);
    // 用上游原始卡片结构重建，避免把 MySQL 专用字段（chunks/qaPairs/raw 等）带回给探域接口
    detail = { ...rawCard, content: rawContent, id: cardId };
  }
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

  const previousContent = content[targetIndex].content;
  const baseContent = mode === "qa" ? qaContentFromPolish(q, result) : `${normalizePolishLayout(result)}\n`;
  // 原片段含图片/视频时自动兜底保留媒体（模型可能只输出文字）
  const nextContent = (mode === "logic" || mode === "logic_refine")
    ? preserveMediaPerLogicScript(baseContent, previousContent)
    : preserveImagesInResult(baseContent, previousContent);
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
  // 更新写回：优先使用详情请求成功的 Cookie，失败时依次尝试其余 Cookie 源
  let updateResult;
  let updateError = null;
  const updateCandidates = (usedCookieSource && usedCookieSource !== "mysql-cache")
    ? [cookieCandidates.find((c) => c.source === usedCookieSource), ...cookieCandidates.filter((c) => c.source !== usedCookieSource)]
    : cookieCandidates;
  for (const candidate of updateCandidates) {
    try {
      updateResult = await tanyuRequest("/api/kbe/v1/knowledge-card/update", {
        cookie: candidate.cookie,
        method: "POST",
        data: updateBody,
        retries: 1,
      });
      usedCookieSource = candidate.source;
      break;
    } catch (error) {
      updateError = error;
      console.warn(`[Config] 更新接口使用 ${candidate.source} Cookie 失败: ${error.message}`);
    }
  }
  if (!updateResult) {
    throw new Error(`配置到探域后台写回失败（已尝试全部 Cookie 源）。原始错误: ${updateError?.message || "未知错误"}`);
  }
  console.log(`[Config] 写回成功，使用 Cookie 源: ${usedCookieSource}，卡片: ${cardId}`);

  // 写回成功后刷新本地 MySQL 缓存（片段/卡片/搜索索引）并清除详情缓存，
  // 这样页面上能看到最新内容与 OA 标识，无需重新抓取
  try {
    if (await mysqlReady()) {
      const nowIso = new Date().toISOString();
      await upsertKnowledgeCardsToMysql([{
        platformId,
        cardId,
        platformLabel: preset.label,
        cardTitle: cleanText(item.cardTitle) || pickKnowledgeTitle(card),
        cardType: card.type || "",
        ifOpen: card.ifOpen,
        ifBelievable: card.ifBelievable,
        labels: Array.isArray(card.labels) ? card.labels : [],
        lastUpdatedAt: card.lastUpdatedAt || nowIso,
        hash: card.hash || "",
        deleted: 0,
        firstSeenAt: card.firstSeenAt,
        lastSeenAt: nowIso,
        liveChangedAt: nowIso,
        sortAt: nowIso,
        raw: updateBody,
      }]);
      const refreshedChunks = mysqlChunksFromRawCard(preset, { ...updateBody, id: cardId });
      await replaceKnowledgeChunksForCardsInMysql([{ platformId, cardId }], refreshedChunks);
      await refreshKnowledgeListCacheToMysql([{ platformId, cardId }]);
      clearKnowledgeDetailCache([{ platformId, cardId }]);
    }
  } catch (refreshError) {
    console.warn(`[Config] 写回后刷新本地 MySQL 缓存失败: ${refreshError.message}`);
  }

  return {
    cardId,
    chunkId: resolvedChunkId,
    platformId,
    platformLabel: preset.label,
    cardTitle: cleanText(item.cardTitle) || pickKnowledgeTitle(card),
    pairNo: pair.pairNo || "",
    chunkIndex: pair.chunkIndex || "",
    mode,
    updatedAt: new Date().toISOString(),
    beforePreview: previousContent,
    afterPreview: nextContent,
    response: updateResult,
    cookieSource: usedCookieSource,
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
    retryCount: 0,
    logs: [],
    progress: null,
    stats: null,
    error: "",
  };
  scrapeJob = job;

  launchSingleScrape(job, {
    cookie: normalized.cookie,
    outputPrefix,
    platformLabel,
    platformId,
    pageSize,
    maxPages,
    trigger,
  });

  return job;
}

function launchSingleScrape(job, opts) {
  job.phase = "scraping";
  const child = spawn(process.execPath, [path.join(root, "work", "scrape_tanyu_kb.mjs")], {
    cwd: root,
    env: {
      ...process.env,
      TANYU_COOKIE: opts.cookie,
      OUTPUT_PREFIX: opts.outputPrefix,
      PLATFORM_LABEL: opts.platformLabel,
      PLATFORM_ID: opts.platformId,
      PAGE_SIZE: String(opts.pageSize || 100),
      MAX_PAGES: String(opts.maxPages || 5000),
      SKIP_NON_QA_MARKDOWN: "1",
    },
    windowsHide: true,
  });
  job.child = child;
  appendJobLog(job, `${opts.trigger}：${opts.platformLabel}（${opts.platformId}）`);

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
    if (code !== 0 && job.retryCount < scrapeMaxRetries) {
      job.retryCount += 1;
      job.phase = "scraping";
      appendJobLog(
        job,
        `抓取进程退出码：${code}，${Math.round(scrapeRetryDelayMs / 1000)} 秒后自动重试（第 ${job.retryCount}/${scrapeMaxRetries} 次）`,
      );
      setTimeout(() => {
        if (job.status !== "running" || job.phase === "cancelled") return;
        launchSingleScrape(job, opts);
      }, scrapeRetryDelayMs);
      return;
    }
    finishScrapeJob(job, code).catch((error) => {
      job.status = "failed";
      job.phase = "finalize_failed";
      job.error = safeErrorMessage(error);
      job.finishedAt = new Date().toISOString();
    });
  });

  return child;
}
function isJsonModeError(message) {
  return /response_format|json mode|json_object|not support.*json|unsupported.*json|json.*not support/i.test(String(message || ""));
}

function cleanPolishOutput(text, mode, payload) {
  if (mode === "direct" || mode === "logic" || mode === "logic_refine") {
    const obj = parsePolishJson(text);
    if (obj) {
      const fallbackBuyer = payload?.buyerConsult || payload?.item?.q || "";
      const assembled = assemblePolishFromJson(obj, mode, fallbackBuyer);
      if (assembled) return normalizePolishLayout(assembled);
    }
    const cleaned = stripPolishMeta(text, mode);
    if (looksLikeValidPolish(cleaned, mode)) {
      const restored = restoreBuyerLine(cleaned, payload?.buyerConsult || payload?.item?.q || "", mode);
      if (mode === "direct") return normalizePolishLayout(formatDirectPolish(restored));
      if (mode === "logic" || mode === "logic_refine") return normalizePolishLayout(formatLogicPolish(restored));
      return restored;
    }
    return null;
  }
  const cleaned = stripPolishMeta(text, mode);
  return looksLikeValidPolish(cleaned, mode) ? cleaned : null;
}

const BUYER_LINE_RE = /^\s*(?:当\s*)?(?:买家咨询|买家反馈|买家询问|买家问|客户咨询|顾客咨询|用户咨询|消费者咨询)\s*[:：]?\s*/;

// 强制规范化话术三段式排版：买家行 / 空行 / 回复： / 空行 / 内容
function normalizePolishLayout(text) {
  const out = String(text || "").trim();
  if (!out) return out;
  const lines = out.split(/\r?\n/).map((l) => l.replace(/[ \t]+$/g, ""));
  const buyerIdx = lines.findIndex((l) => BUYER_LINE_RE.test(l));
  if (buyerIdx < 0) return out;
  const replyIdx = lines.findIndex((l, i) => i > buyerIdx && /^\s*回复\s*[:：]/.test(l));
  if (replyIdx < 0) {
    // 兼容“买家行…回复：xxx”粘连写法
    const glued = lines[buyerIdx].match(/^(.*?)\s*回复\s*[:：]\s*(.*)$/);
    if (glued) {
      const tail = lines.slice(buyerIdx + 1);
      return [glued[1].trim(), "", "回复：", "", ...(glued[2] ? [glued[2]] : []), ...tail].join("\n");
    }
    return out;
  }
  let head = lines.slice(0, replyIdx).map((l) => l.trimEnd());
  while (head.length && head[head.length - 1] === "") head.pop();
  let content = lines.slice(replyIdx);
  const first = content[0] || "";
  const inlineMatch = first.match(/^\s*回复\s*[:：]\s*(.*)$/);
  content = inlineMatch ? [inlineMatch[1], ...content.slice(1)] : content.slice(1);
  while (content.length && content[0] === "") content.shift();
  return [...head, "", "回复：", "", ...content].join("\n");
}

function formatDirectPolish(text) {
  const out = String(text || "").trim();
  if (!out) return out;
  const rawLines = out.split(/\r?\n/).map((l) => l.trimEnd());
  const lines = [];
  for (const l of rawLines) if (l.trim() !== "") lines.push(l.trim());
  const buyerIdx = lines.findIndex((l) => BUYER_LINE_RE.test(l));
  if (buyerIdx < 0) return out;
  const replyIdx = lines.findIndex((l, i) => i > buyerIdx && /^\s*回复\s*[:：]/.test(l));
  let head;
  let content;
  if (replyIdx < 0) {
    head = lines.slice(0, buyerIdx + 1);
    content = lines.slice(buyerIdx + 1);
    return [...head, "", "回复：", "", ...numberPolishContent(content)].join("\n");
  }
  head = lines.slice(0, replyIdx);
  const inline = lines[replyIdx].replace(/^\s*回复\s*[:：]\s*/, "");
  content = inline ? [inline, ...lines.slice(replyIdx + 1)] : lines.slice(replyIdx + 1);
  return [...head, "", "回复：", "", ...numberPolishContent(content)].join("\n");
}

function formatLogicPolish(text) {
  const out = String(text || "").trim();
  if (!out) return out;
  const rawLines = out.split(/\r?\n/).map((l) => l.trimEnd());
  const lines = [];
  for (const l of rawLines) if (l.trim() !== "") lines.push(l.trim());
  const buyerIdx = lines.findIndex((l) => BUYER_LINE_RE.test(l));
  if (buyerIdx < 0) return out;
  const condIdx = lines.findIndex((l, i) => i > buyerIdx && /^根据【/.test(l));
  const logicIdx = lines.findIndex((l, i) => i > buyerIdx && /^判断逻辑\s*[:：]?$/.test(l));
  const contentIdx = lines.findIndex((l, i) => i > buyerIdx && /^话术内容\s*[:：]?$/.test(l));
  const res = [...lines.slice(0, buyerIdx + 1), "", "回复：", ""];
  if (condIdx >= 0) {
    res.push(lines[condIdx]);
    for (let i = condIdx + 1; i < (logicIdx >= 0 ? logicIdx : (contentIdx >= 0 ? contentIdx : lines.length)); i++) {
      const l = lines[i];
      if (l.trim() === "") continue;
      res.push(l);
    }
    if (logicIdx >= 0) {
      res.push("判断逻辑");
      for (let i = logicIdx + 1; i < (contentIdx >= 0 ? contentIdx : lines.length); i++) {
        const l = lines[i];
        if (l.trim() === "") continue;
        res.push(/^•?\s*若/.test(l) ? l.replace(/^•?\s*/, "•") : l);
      }
    }
  }
  res.push("");
  if (contentIdx >= 0) {
    res.push("话术内容");
    let n = 0;
    for (let i = contentIdx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (l.trim() === "") continue;
      if (/^<br\s*\/?>$/i.test(l)) continue;
      if (/^\d+\s*[.、．]\s*(?:<br\s*\/?>)?$/i.test(l)) continue;
      if (isMediaLine(l)) { res.push(cleanMediaLine(l)); continue; }
      const m = l.match(/^\s*(?:\d+\s*[.、．]\s*|•\s*)?(话术\s*([A-Z])\s*[:：]\s*)(.*)$/);
      if (m) {
        n += 1;
        res.push(n + ". " + m[1].replace(/^•\s*/, "") + m[3].trim());
      } else {
        n += 1;
        res.push(n + ". " + l.replace(/^•\s*/, "").replace(/^\d+\s*[.、．]\s*/, ""));
      }
    }
  }
  return res.join("\n");
}

const MEDIA_LINE_RE = /^\s*(?:\d+\s*[.、．]\s*)?(?:!?\[\[[^\]]+\]\]|!\[[^\]]*\]\([^)]*\)|<(?:img|video)\b[^>]*>)\s*$/i;
function isMediaLine(l) {
  return MEDIA_LINE_RE.test(String(l || ""));
}
function cleanMediaLine(l) {
  return String(l || "").replace(/^\s*\d+\s*[.、．]\s*/, "").trim();
}

function numberPolishContent(lines) {
  const items = lines.map((l) => l.trim()).filter((l) => l !== "" && !/^(?:\d+\s*[.、．]\s*)?<br\s*\/?>\s*$/i.test(l));
  if (!items.length) return items;
  const hasNumber = items.some((l) => /^\d+\s*[.、．]/.test(l));
  const isImage = (l) => isMediaLine(l);
  if (!hasNumber) {
    let n = 0;
    return items.map((l) => {
      if (isImage(l)) return cleanMediaLine(l);
      n += 1;
      return n + ". " + l.replace(/^\s*(?:[-*•]|\d+\s*[.、．])\s*/, "");
    });
  }
  let idx = 0;
  return items.map((l) => {
    if (isImage(l)) return cleanMediaLine(l);
    const m = l.match(/^\s*(\d+)\s*[.、．]\s*(.*)$/);
    if (m) {
      idx += 1;
      return idx + ". " + m[2].trim();
    }
    return l;
  });
}
function restoreBuyerLine(text, fallbackBuyer, mode) {
  const out = String(text || "");
  const fb = String(fallbackBuyer || "").trim();
  if (!fb || (mode !== "direct" && mode !== "logic" && mode !== "logic_refine")) return out;
  const lines = out.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (BUYER_LINE_RE.test(lines[i])) {
      const nb = normalizeBuyerConsult(fb);
      lines[i] = nb ? (/^(?:当\s*)?(?:买家|客户|顾客|用户|消费者|卖家)/.test(nb) ? nb : "买家咨询" + nb) : "买家咨询";
      break;
    }
  }
  return lines.join("\n");
}

function hardenedPayload(payload) {
  const extra = "特别注意：绝对不要输出格式示例或占位符本身（例如“第1条完整回复”“去重合并后的买家咨询”这类示例文字），必须直接生成实际可用的回复内容。";
  return {
    ...payload,
    customInstruction: payload.customInstruction
      ? payload.customInstruction + "；" + extra
      : extra,
  };
}


function withPreservedImages(cleaned, payload) {
  if (!cleaned) return cleaned;
  const original = String(payload?.item?.a || payload?.item?.preview || payload?.item?.rawContent || "").trim();
  const mode = String(payload?.mode || "");
  if (mode === "logic" || mode === "logic_refine") {
    return preserveMediaPerLogicScript(cleaned, original);
  }
  return preserveImagesInResult(cleaned, original);
}

async function tryPolishEndpointOnce(endpoint, payload, attemptModel, apiKey, mode, kind) {
  const makeBody = (jsonMode, usePayload = payload, extra = null) => {
    const body = kind === "responses"
      ? makeResponseBody(usePayload, attemptModel, jsonMode)
      : makeChatBody(usePayload, attemptModel, jsonMode);
    if (extra && typeof extra === "object") Object.assign(body, extra);
    return body;
  };
  const extract = (data) => kind === "responses" ? extractOutputText(data) : extractChatText(data);
  const tryClean = (result) => {
    if (!result?.ok) return null;
    const text = extract(result.data);
    if (!text) return null;
    return withPreservedImages(cleanPolishOutput(text, mode, payload), payload) || null;
  };
  // 依次尝试：JSON -> JSON+强化提示 -> 非 JSON -> 非 JSON+强化提示
  // 首选关闭思考模式（更快，v4-flash/deepseek-chat 均支持），失败再走常规重试
  const attempts = [
    ...(kind === "chat" ? [{ jsonMode: true, usePayload: payload, extra: { thinking: { type: "disabled" } } }] : []),
    { jsonMode: true, usePayload: payload, extra: null },
    { jsonMode: true, usePayload: hardenedPayload(payload), extra: null },
    { jsonMode: false, usePayload: payload, extra: null },
    { jsonMode: false, usePayload: hardenedPayload(payload), extra: null },
  ];
  let lastResult = null;
  for (const attempt of attempts) {
    const result = await postJson(endpoint, makeBody(attempt.jsonMode, attempt.usePayload, attempt.extra), apiKey);
    lastResult = result;
    const cleaned = tryClean(result);
    if (cleaned) return { ok: true, cleaned };
    if (!result.ok) {
      const message = responseMessage(result);
      if (isAuthFailure(message) || isEndpointMismatch(result, message)) break;
    }
  }
  // 最后尝试关闭思考模式（部分 DeepSeek 模型支持 thinking.type=disabled）
  if (kind === "chat") {
    const noThink = await postJson(endpoint, makeBody(false, hardenedPayload(payload), { thinking: { type: "disabled" } }), apiKey);
    lastResult = noThink;
    const cleaned = tryClean(noThink);
    if (cleaned) return { ok: true, cleaned };
  }
  return { ok: false, result: lastResult };
}
async function polish(payload) {
  const apiKey = payload?.apiKey?.trim() || config.apiKey;
  const model = payload?.model?.trim() || config.model;
  const baseUrl = payload?.baseUrl?.trim() ? normalizeBaseUrl(payload.baseUrl) : config.baseUrl;
  if (!apiKey) {
    throw new Error("本地服务没有配置 API Key，请先在右侧模型配置里保存。");
  }
  const mode = modeFromPayload(payload);
  if (mode === "logic_refine") {
    if (!payload.currentBlock || !payload.refineTarget) {
      throw new Error("缺少要润色的话术内容");
    }
  } else if (mode === "direct" || mode === "logic") {
    if (!String(payload.buyerConsult || payload.item?.q || "").trim()) {
      throw new Error("缺少买家咨询内容");
    }
  } else if (!payload?.item?.q || !payload?.item?.a) {
    throw new Error("缺少当前 Q/A 内容");
  }

  // 模型备选列表：当前模型失败时自动尝试其他可用模型
  const fallbackModels = [model, "deepseek-v4-flash"].filter(Boolean);
  const triedModels = new Set();
  const errors = [];

  for (const attemptModel of fallbackModels) {
    if (triedModels.has(attemptModel)) continue;
    triedModels.add(attemptModel);

    for (const endpoint of endpointCandidates("chat/completions")) {
      const attempt = await tryPolishEndpointOnce(endpoint, payload, attemptModel, apiKey, mode, "chat");
      if (attempt.ok) return attempt.cleaned;
      const result = attempt.result;
      if (result.ok) {
        errors.push(`${endpoint}(${attemptModel})：模型返回内容不含完整话术结构（可能只输出了思考过程），已跳过`);
        continue;
      }

      const message = responseMessage(result);
      errors.push(`${endpoint}(${attemptModel})：${message}`);
      if (isAuthFailure(message)) {
        throw new Error(
          `模型鉴权失败。当前请求地址：${baseUrl}；模型：${attemptModel}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：${message}`,
        );
      }
      if (!isEndpointMismatch(result, message)) break;
    }

    for (const endpoint of endpointCandidates("responses")) {
      const attempt = await tryPolishEndpointOnce(endpoint, payload, attemptModel, apiKey, mode, "responses");
      if (attempt.ok) return attempt.cleaned;
      const result = attempt.result;
      if (result.ok) {
        errors.push(`${endpoint}(${attemptModel})：模型返回内容不含完整话术结构（可能只输出了思考过程），已跳过`);
        continue;
      }

      const message = responseMessage(result);
      errors.push(`${endpoint}(${attemptModel})：${message}`);
      if (isAuthFailure(message)) {
        throw new Error(
          `模型鉴权失败。当前请求地址：${baseUrl}；模型：${attemptModel}。请确认 API Key 是否有效，或第三方兼容服务是否填写了正确 Base URL。原始错误：${message}`,
        );
      }
      if (!isEndpointMismatch(result, message)) break;
    }
  }

  throw new Error(`模型服务调用失败。已尝试 ${triedModels.size} 个模型。最后错误：${errors.at(-1) || "未知错误"}`);
}

function parseIntentJson(text) {
  if (!text) return "";
  try {
    const obj = JSON.parse(text);
    const value = String(obj?.intent || obj?.buyer_consult || "").trim();
    if (value) return value;
  } catch {}
  const match = String(text).match(/"intent"\s*:\s*"([^"]+)"/);
  if (match && match[1].trim()) return match[1];
  const lines = String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const candidates = lines.filter((line) => !/^[{}\[\]]$/.test(line) && !/^"intent"/.test(line) && !/^```/.test(line) && !/^json$/i.test(line));
  const last = candidates[candidates.length - 1];
  if (last && last.length > 0 && last.length <= 300) return last;
  return "";
}

async function extractBuyerIntent(payload) {
  const apiKey = payload?.apiKey?.trim() || config.apiKey;
  const model = payload?.model?.trim() || config.model;
  if (!apiKey) {
    throw new Error("本地服务没有配置 API Key，请先在右侧模型配置里保存。");
  }
  const chunkText = String(payload?.source || "").trim();
  if (!chunkText) {
    throw new Error("缺少片段原文内容");
  }
  const prompt = [
    contextLines(payload),
    "任务：仅根据下面的“片段原文”，推断买家最可能问什么问题（买家咨询意图）。",
    "",
    "片段原文：",
    chunkText,
    "",
    "要求：",
    "- 只依据上面这段原文，不要参考任何其他内容，也不要编造原文没有的信息；",
    "- 买家问法可能有多种表达，请去重合并，多个问法用 / 分隔成一行；",
    "- 问法要口语化、具体，是买家会直接问出来的话；",
    "- 若原文没有明显可推断的买家咨询，则概括成最贴近的问法；",
    "- 只输出一个 JSON 对象，不要输出任何解释、说明、Markdown 或代码块，格式：",
    '{"intent":"去重合并后的买家咨询意图，多个问法用 / 分隔"}',
  ].filter(Boolean).join("\n");

  const fallbackModels = [model, "deepseek-v4-flash"].filter(Boolean);
  const triedModels = new Set();
  const errors = [];
  const requestBody = (attemptModel, kind) => {
    const base = {
      model: attemptModel,
      max_output_tokens: 400,
      response_format: { type: "json_object" },
    };
    if (kind === "responses") {
      return {
        ...base,
        input: [
          { role: "system", content: "你是电商客服知识库助手，只输出 JSON，不输出任何解释。" },
          { role: "user", content: prompt },
        ],
      };
    }
    return {
      ...base,
      max_tokens: 400,
      messages: [
        { role: "system", content: "你是电商客服知识库助手，只输出 JSON，不输出任何解释。" },
        { role: "user", content: prompt },
      ],
    };
  };

  for (const attemptModel of fallbackModels) {
    if (triedModels.has(attemptModel)) continue;
    triedModels.add(attemptModel);
    for (const endpoint of endpointCandidates("chat/completions")) {
      const result = await postJson(endpoint, requestBody(attemptModel, "chat"), apiKey);
      if (result.ok) {
        const intent = parseIntentJson(extractChatText(result.data));
        if (intent) return intent;
        errors.push(`${endpoint}(${attemptModel})：模型没有返回有效的买家咨询意图`);
        continue;
      }
      const message = responseMessage(result);
      errors.push(`${endpoint}(${attemptModel})：${message}`);
      if (isAuthFailure(message)) {
        throw new Error(`模型鉴权失败。当前请求地址：${payload?.baseUrl?.trim() ? normalizeBaseUrl(payload.baseUrl) : config.baseUrl}；模型：${attemptModel}。请确认 API Key 是否有效。原始错误：${message}`);
      }
      if (!isEndpointMismatch(result, message)) break;
    }
    for (const endpoint of endpointCandidates("responses")) {
      const result = await postJson(endpoint, requestBody(attemptModel, "responses"), apiKey);
      if (result.ok) {
        const intent = parseIntentJson(extractOutputText(result.data));
        if (intent) return intent;
        errors.push(`${endpoint}(${attemptModel})：模型没有返回有效的买家咨询意图`);
        continue;
      }
      const message = responseMessage(result);
      errors.push(`${endpoint}(${attemptModel})：${message}`);
      if (isAuthFailure(message)) {
        throw new Error(`模型鉴权失败。当前请求地址：${payload?.baseUrl?.trim() ? normalizeBaseUrl(payload.baseUrl) : config.baseUrl}；模型：${attemptModel}。请确认 API Key 是否有效。原始错误：${message}`);
      }
      if (!isEndpointMismatch(result, message)) break;
    }
  }
  throw new Error(`模型服务调用失败。已尝试 ${triedModels.size} 个模型。最后错误：${errors.at(-1) || "未知错误"}`);
}

async function handle(req, res) {
  const url = new URL(req.url || "/", `http://${host}:${port}`);

  if (req.method === "GET" && url.pathname === "/mysql") {
    const user = await currentUser(req);
    if (!user) {
      sendText(res, 200, loginHtml(), "text/html; charset=utf-8");
      return;
    }
    const cached = await readCachedHtml(mysqlWorkbenchHtmlPath);
    if (req.headers["if-none-match"] === cached.etag) {
      res.writeHead(304, { etag: cached.etag });
      res.end();
      return;
    }
    sendText(res, 200, cached.body, "text/html; charset=utf-8", {
      etag: cached.etag,
      "cache-control": "private, no-cache",
    });
    return;
  }

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/legacy" || url.pathname === "/tanyu_knowledge_qa_browser.html")) {
    const user = await currentUser(req);
    if (!user) {
      sendText(res, 200, loginHtml(), "text/html; charset=utf-8");
      return;
    }
    const cached = await readCachedHtml(htmlPath);
    if (req.headers["if-none-match"] === cached.etag) {
      res.writeHead(304, { etag: cached.etag });
      res.end();
      return;
    }
    sendText(res, 200, cached.body, "text/html; charset=utf-8", {
      etag: cached.etag,
      "cache-control": "private, no-cache",
    });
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
      // 非管理员用户：允许登录但标记权限状态，内容访问层会控制数据可见性
      if (user.role !== "admin") {
        const userPerms = Array.isArray(user.permissions) ? user.permissions : [];
        user._hasPermissions = userPerms.length > 0;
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

  if (req.method === "POST" && url.pathname === "/api/tanyu/event") {
    try {
      const payload = await readJsonBody(req);
      const result = await processPluginKnowledgeEvent(payload);
      sendJson(res, 200, result);
    } catch (error) {
      sendJson(res, 400, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  const authUser = await currentUser(req);

  if (req.method === "GET" && url.pathname === "/api/db/status") {
    if (!requireLoggedIn(res, authUser)) return;
    try {
      const db = await mysqlStatus();
      const sync = await publicRealtimeSyncState();
      const scrape = authUser.role === "admin" ? publicScrapeJob() : null;
      const schedule = authUser.role === "admin" ? await publicScrapeSchedule() : null;
      sendJson(res, 200, {
        ok: true,
        db: {
          enabled: db.enabled,
          ready: db.ready,
          host: db.host,
          port: db.port,
          database: db.database,
          counts: db.counts,
        },
        system: {
          sync,
          scrape,
          schedule,
          checkedAt: new Date().toISOString(),
        },
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/platform-stats") {
    if (!requireLoggedIn(res, authUser)) return;
    try {
      const scope = userPlatformScope(authUser, "all");
      if (!scope.allowed) {
        sendJson(res, 403, { ok: false, error: scope.error });
        return;
      }
      const stats = await loadKnowledgeDashboardStatsFromMysql(scope.platformIds);
      sendJson(res, 200, {
        ok: true,
        stats,
        checkedAt: new Date().toISOString(),
      });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/knowledge-cards") {
    if (!requireLoggedIn(res, authUser)) return;
    try {
      const requestedPlatform = String(url.searchParams.get("platformId") || "all").trim();
      const scope = userPlatformScope(authUser, requestedPlatform);
      if (!scope.allowed) {
        sendJson(res, 403, { ok: false, error: scope.error });
        return;
      }
      const listQuery = {
        platformId: scope.platformId,
        platformIds: scope.platformIds,
        search: url.searchParams.get("search") || "",
        qaStatus: url.searchParams.get("qaStatus") || "",
        cardType: url.searchParams.get("cardType") || "",
        openStatus: url.searchParams.get("openStatus") || "",
        trustStatus: url.searchParams.get("trustStatus") || "",
        page: Number(url.searchParams.get("page") || 1),
        pageSize: Number(url.searchParams.get("pageSize") || 200),
        includeStats: url.searchParams.get("includeStats") !== "0",
      };
      const cacheKey = knowledgeListResponseCacheKey(authUser, scope, listQuery);
      const cached = getKnowledgeListResponseCache(cacheKey);
      if (cached) {
        sendJson(res, 200, { ok: true, cached: true, ...cached });
        return;
      }
      const result = await queryKnowledgeCardsFromMysql(listQuery);
      setKnowledgeListResponseCache(cacheKey, result, {
        platformId: scope.platformId,
        platformIds: scope.platformIds,
      });
      sendJson(res, 200, { ok: true, cached: false, ...result });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/knowledge-card/detail") {
    if (!requireLoggedIn(res, authUser)) return;
    try {
      const platformId = String(url.searchParams.get("platformId") || "").trim();
      const cardId = String(url.searchParams.get("cardId") || "").trim();
      if (!platformId || !cardId) throw new Error("缺少平台 ID 或知识卡片 ID。");
      const userPerms = Array.isArray(authUser.permissions) ? authUser.permissions.map(String) : [];
      if (authUser.role !== "admin" && !userPerms.includes("*") && !userPerms.includes(platformId)) {
        sendJson(res, 403, { ok: false, error: "您没有该平台权限，请联系管理员。" });
        return;
      }
      const cached = getKnowledgeDetailCache(platformId, cardId);
      if (cached) {
        sendJson(res, 200, { ok: true, detail: cached, cached: true });
        return;
      }
      const detail = await getKnowledgeCardDetailFromMysql(platformId, cardId);
      if (!detail) {
        sendJson(res, 404, { ok: false, error: "没有找到这张知识卡片。" });
        return;
      }
      setKnowledgeDetailCache(platformId, cardId, detail);
      sendJson(res, 200, { ok: true, detail });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/knowledge-card/details") {
    if (!requireLoggedIn(res, authUser)) return;
    try {
      const payload = await readJsonBody(req);
      const refs = (Array.isArray(payload.refs) ? payload.refs : [])
        .map((ref) => ({
          platformId: String(ref?.platformId || "").trim(),
          cardId: String(ref?.cardId || "").trim(),
        }))
        .filter((ref) => ref.platformId && ref.cardId)
        .filter((ref) => {
          if (authUser.role === "admin") return true;
          const userPerms = Array.isArray(authUser.permissions) ? authUser.permissions.map(String) : [];
          return userPerms.includes("*") || userPerms.includes(ref.platformId);
        });
      if (!refs.length) {
        sendJson(res, 200, { ok: true, details: {}, missing: [] });
        return;
      }
      const details = await getKnowledgeCardsDetailFromMysql(refs);
      const map = {};
      const missing = [];
      for (const ref of refs) {
        const found = details.find((d) => String(d.platformId || "") === ref.platformId && String(d.cardId || "") === ref.cardId);
        const key = ref.platformId + ":" + ref.cardId;
        if (found) {
          map[key] = found;
          setKnowledgeDetailCache(ref.platformId, ref.cardId, found);
        } else {
          missing.push(ref);
        }
      }
      sendJson(res, 200, { ok: true, details: map, missing });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }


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
          results.push({ platformId, valid: false, message: "缺少 Cookie" });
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
          results.push({ platformId, platformLabel: preset.label, valid, message: valid ? "有效" : ("无效: " + (json.msg || "HTTP" + r.status)) });
          valid ? verified++ : failed++;
        } catch (e) {
          results.push({ platformId, platformLabel: preset.label, valid: false, message: "校验失败: " + e.message });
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
        hasConfigCookie: Boolean(p.hasConfigCookie),
        hasExtensionCookie: Boolean(p.hasExtensionCookie || (p.extensionCookie && p.extensionCookie.trim())),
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
    res.write(`event: status\ndata: ${JSON.stringify(await publicRealtimeSyncState())}\n\n`);
    req.on("close", () => realtimeClients.delete(res));
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/realtime-sync/status") {
    if (!requireLoggedIn(res, authUser)) return;
    sendJson(res, 200, { ok: true, sync: await publicRealtimeSyncState() });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/realtime-sync/live-changes") {
    if (!requireLoggedIn(res, authUser)) return;
    const limit = Number(url.searchParams.get("limit") || 5000);
    sendJson(res, 200, { ok: true, ...realtimeLiveChangesForUser(authUser, limit) });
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
      const round = await runRealtimeSyncCycle({ reconcileDeletes: true, source: "realtime" });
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
      const allLogs = await loadSyncChanges();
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
      const allLogs = await loadSyncChanges();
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
      logs = logs.filter((log) => String(log?.source || "") === "config" || String(log?.actionLabel || "") === "配置到探域后台");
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
      logs = logs.filter((log) => String(log?.source || "") === "config" || String(log?.actionLabel || "") === "配置到探域后台");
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

  if (req.method === "POST" && url.pathname === "/api/ocr/preview") {
    try {
      const body = await readJsonBody(req);
      const content = String(body?.content || "");
      const images = await ocrImagesForContent(content);
      sendJson(res, 200, { ok: true, images });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/polish/stream") {
    try {
      const payload = await readJsonBody(req);
      const apiKey = payload?.apiKey?.trim() || config.apiKey;
      const model = payload?.model?.trim() || config.model;
      if (!apiKey) {
        throw new Error("本地服务没有配置 API Key，请先在右侧模型配置里保存。");
      }
      const mode = modeFromPayload(payload);
      if (mode === "logic_refine") {
        if (!payload.currentBlock || !payload.refineTarget) {
          throw new Error("缺少要润色的话术内容");
        }
      } else if (mode === "direct" || mode === "logic") {
        if (!String(payload.buyerConsult || payload.item?.q || "").trim()) {
          throw new Error("缺少买家咨询内容");
        }
      } else if (!payload?.item?.q || !payload?.item?.a) {
        throw new Error("缺少当前 Q/A 内容");
      }
      const endpoint = endpointCandidates("chat/completions")[0];
      const body = {
        model,
        stream: true,
        max_tokens: 1024,
        temperature: 0.4,
        thinking: { type: "disabled" },
        messages: [
          { role: "system", content: systemPrompt() },
          { role: "user", content: buildStreamPrompt(payload) },
        ],
      };
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.write("retry: 1000\n\n");
      let fullText = "";
      const onDelta = (text) => {
        fullText += text;
        try {
          res.write("data: " + JSON.stringify({ text }) + "\n\n");
        } catch {}
      };
      const streamed = await streamChatCompletion(endpoint, body, apiKey, { onDelta });
      if (!streamed.ok) {
        res.write("data: " + JSON.stringify({ ok: false, error: streamed.error }) + "\n\n");
      } else {
        const cleaned = withPreservedImages(cleanPolishOutput(fullText, mode, payload), payload);
        if (cleaned && /[\uFFFD]/.test(cleaned)) {
          res.write("data: " + JSON.stringify({ ok: false, error: "模型返回内容包含乱码字符（乱码），已拦截，请点击重试。" }) + "\n\n");
        } else if (cleaned) {
          res.write("data: " + JSON.stringify({ ok: true, result: cleaned, model }) + "\n\n");
        } else {
          res.write("data: " + JSON.stringify({ ok: false, error: "模型返回内容不含完整话术结构（可能只输出了思考过程），已跳过，请点击重试。" }) + "\n\n");
        }
      }
      res.end();
      return;
    } catch (error) {
      if (res.headersSent) {
        try {
          res.write("data: " + JSON.stringify({ ok: false, error: safeErrorMessage(error) }) + "\n\n");
          res.end();
        } catch {}
      } else {
        sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
      }
      return;
    }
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

  if (req.method === "POST" && url.pathname === "/api/polish/intent") {
    try {
      const payload = await readJsonBody(req);
      const intent = await extractBuyerIntent(payload);
      sendJson(res, 200, { ok: true, intent });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
}

const server = http.createServer((req, res) => {
  res.__req = req;
  handle(req, res).catch((error) => {
    sendJson(res, 500, { ok: false, error: safeErrorMessage(error) });
  });
});
// ?? keep-alive????????????????????????
server.keepAliveTimeout = 60000;
server.headersTimeout = 65000;
server.requestTimeout = 120000;

await loadScrapeSchedule();
await loadRealtimeSyncState();
realtimeDb();
try {
  await ensureMysqlSchema();
} catch (error) {
  console.warn("MySQL schema check failed:", safeErrorMessage(error));
}
await loadModelConfig();
await loadUsers();
await armScrapeSchedule({ persist: false });
await armRealtimeSync({ persist: false });
armRealtimeCleanup();
setTimeout(() => {
  try {
    pruneRealtimeData();
  } catch (error) {
    console.warn("[realtime] boot prune failed:", safeErrorMessage(error));
  }
}, 20000);
setTimeout(() => {
  seedRealtimeBaselineFromOutputs().catch(() => {});
}, 1000);


// ---- ??????????????????????? server_manager ?????? ----
process.on("uncaughtException", (error) => {
  console.error(`[fatal] uncaughtException: ${error && error.stack ? error.stack : error}`);
});
process.on("unhandledRejection", (reason) => {
  console.error(`[fatal] unhandledRejection: ${reason && reason.stack ? reason.stack : reason}`);
});

server.listen(port, host, () => {
  console.log(`Tanyu polish server listening on http://${host}:${port}`);
  console.log(`Model: ${config.model}`);
  console.log(`Base URL: ${config.baseUrl}`);
  console.log(`API key configured: ${config.apiKey ? "yes" : "no"}`);
  setTimeout(() => {
    refreshKnowledgePlatformStatsToMysql().catch((error) => {
      console.warn("Refresh MySQL platform stats failed:", safeErrorMessage(error));
    });
  }, 8000);
});

