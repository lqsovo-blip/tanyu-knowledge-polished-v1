const COOKIE_NAMES = ["tanyu-account-id", "tanyu-agent-account", "tanyu-group-account", "tanyu-group-id"];
const DEFAULT_SERVER_BASE = "http://127.0.0.1:8787";

const PLATFORM_LABELS = {
  "2605315603630915736": "天猫1",
  "2605315603630915743": "天猫2",
  "2605315603630915722": "抖音",
  "2605315603630915729": "京东",
  "1901419852011174006": "拼多多",
};

const recentEventSignatures = new Map();

async function getSyncState() {
  const data = await chrome.storage.local.get([
    "platforms",
    "lastSync",
    "lastResult",
    "lastStatus",
    "lastError",
    "lastVerify",
    "lastEvent",
    "eventCount",
    "serverBase",
  ]);
  return {
    platforms: data.platforms || {},
    lastSync: data.lastSync || null,
    lastResult: data.lastResult || null,
    lastStatus: data.lastStatus || "idle",
    lastError: data.lastError || "",
    lastVerify: data.lastVerify || null,
    lastEvent: data.lastEvent || null,
    eventCount: Number(data.eventCount || 0),
    serverBase: normalizeServerBase(data.serverBase || DEFAULT_SERVER_BASE),
  };
}

async function saveSyncState(state) {
  await chrome.storage.local.set(state);
}

function syncedCount(platforms) {
  return Object.values(platforms || {}).filter((platform) => platform && platform.synced).length;
}

async function readTanyuCookies() {
  const cookies = {};
  const missing = [];
  for (const name of COOKIE_NAMES) {
    try {
      const cookie = await chrome.cookies.get({ url: "https://agent.tanyuai.com", name });
      if (cookie && cookie.value) cookies[name] = cookie.value;
      else missing.push(name);
    } catch {
      missing.push(name);
    }
  }
  return { cookies, missing };
}

function cookieHeaderFromMap(cookies) {
  return COOKIE_NAMES.map((name) => `${name}=${cookies[name] || ""}`).join("; ");
}

function normalizeServerBase(value) {
  const text = String(value || "").trim().replace(/\/+$/, "");
  return /^https?:\/\//i.test(text) ? text : DEFAULT_SERVER_BASE;
}

async function apiUrl(pathname) {
  const data = await chrome.storage.local.get(["serverBase"]);
  return `${normalizeServerBase(data.serverBase || DEFAULT_SERVER_BASE)}${pathname}`;
}

function platformLabel(groupId) {
  return PLATFORM_LABELS[groupId] || groupId || "未知平台";
}

function eventSignature(event) {
  return [
    event.action || "",
    event.method || "",
    event.url || "",
    String(event.requestBody || "").slice(0, 800),
  ].join("|");
}

function shouldSkipRecentEvent(event) {
  const now = Date.now();
  for (const [signature, at] of recentEventSignatures.entries()) {
    if (now - at > 5000) recentEventSignatures.delete(signature);
  }
  const signature = eventSignature(event);
  const lastAt = recentEventSignatures.get(signature) || 0;
  if (now - lastAt < 2500) return true;
  recentEventSignatures.set(signature, now);
  return false;
}

async function doSync(force = false) {
  const state = await getSyncState();
  const { cookies, missing } = await readTanyuCookies();
  if (missing.length) {
    state.lastSync = Date.now();
    state.lastStatus = "no_cookie";
    state.lastResult = { status: "no_cookie", message: "请先登录 agent.tanyuai.com", missing };
    state.lastError = "";
    await saveSyncState(state);
    updateBadge(state);
    return state.lastResult;
  }

  const groupId = cookies["tanyu-group-id"];
  const agentAccount = cookies["tanyu-agent-account"] || "";
  if (!groupId) {
    state.lastSync = Date.now();
    state.lastStatus = "error";
    state.lastResult = { status: "error", message: "缺少 tanyu-group-id，请切换到探域平台后台后重试。" };
    state.lastError = state.lastResult.message;
    await saveSyncState(state);
    updateBadge(state);
    return state.lastResult;
  }

  updateBadge(state, "syncing");
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(await apiUrl("/api/cookie/sync"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cookie: cookieHeaderFromMap(cookies), force }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = await response.json();
    if (!response.ok || !data.ok) {
      throw new Error(data.error || "本地服务返回同步失败");
    }

    state.platforms[groupId] = {
      label: platformLabel(groupId),
      groupId,
      accountId: cookies["tanyu-account-id"] || "",
      agentAccount: agentAccount ? `${agentAccount.slice(0, 16)}...` : "",
      synced: true,
      verified: undefined,
      verifyMsg: "",
      updatedAt: Date.now(),
    };
    state.lastSync = Date.now();
    state.lastStatus = data.skipped > 0 && data.updated === 0 ? "skipped" : "ok";
    state.lastResult = {
      status: state.lastStatus,
      matched: data.matched,
      updated: data.updated,
      skipped: data.skipped || 0,
      currentPlatform: platformLabel(groupId),
      totalSynced: syncedCount(state.platforms),
    };
    state.lastError = "";
    await saveSyncState(state);
    updateBadge(state);
    setTimeout(() => doVerify([groupId]), 600);
    return state.lastResult;
  } catch (error) {
    const message = error.name === "AbortError" ? "连接本地服务超时" : `连接失败：${error.message || "未知错误"}`;
    state.lastSync = Date.now();
    state.lastStatus = "error";
    state.lastResult = { status: "error", message };
    state.lastError = message;
    await saveSyncState(state);
    updateBadge(state);
    return state.lastResult;
  }
}

async function doVerify(platformIdsInput) {
  const state = await getSyncState();
  const platformIds = Array.isArray(platformIdsInput) && platformIdsInput.length
    ? platformIdsInput
    : Object.keys(state.platforms).filter((id) => state.platforms[id]?.synced);
  if (!platformIds.length) {
    return { verified: 0, failed: 0, results: [] };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(await apiUrl("/api/cookie/verify"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ platformIds }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = await response.json();
    if (Array.isArray(data.results)) {
      for (const result of data.results) {
        if (!state.platforms[result.platformId]) continue;
        state.platforms[result.platformId].verified = Boolean(result.valid);
        state.platforms[result.platformId].verifiedAt = Date.now();
        state.platforms[result.platformId].verifyMsg = result.message || "";
      }
    }
    state.lastVerify = { at: Date.now(), ...data };
    await saveSyncState(state);
    updateBadge(state);
    return data;
  } catch (error) {
    state.lastVerify = {
      at: Date.now(),
      verified: 0,
      failed: platformIds.length,
      error: error.name === "AbortError" ? "验证超时" : error.message,
    };
    await saveSyncState(state);
    updateBadge(state);
    return state.lastVerify;
  }
}

async function postKnowledgeEvent(event) {
  if (!event || shouldSkipRecentEvent(event)) return { skipped: true };
  const state = await getSyncState();
  const { cookies, missing } = await readTanyuCookies();
  const groupId = cookies["tanyu-group-id"] || "";
  if (missing.length || !groupId) {
    state.lastEvent = {
      at: Date.now(),
      status: "no_cookie",
      message: "捕获到探域变更，但当前没有完整 Cookie。",
      action: event.action || "",
    };
    await saveSyncState(state);
    updateBadge(state);
    return state.lastEvent;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    const response = await fetch(await apiUrl("/api/tanyu/event"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        source: "plugin",
        cookie: cookieHeaderFromMap(cookies),
        platformId: groupId,
        platformLabel: platformLabel(groupId),
        event,
      }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "服务端事件处理失败");
    state.lastEvent = {
      at: Date.now(),
      status: data.ignored ? "ignored" : "ok",
      action: data.action || event.action || "",
      platformLabel: platformLabel(groupId),
      cardId: data.cardId || "",
      changeType: data.changeType || "",
      message: data.ignored ? (data.reason || "事件无需处理") : "已同步到 MySQL",
    };
    state.eventCount = Number(state.eventCount || 0) + (data.ignored ? 0 : 1);
    await saveSyncState(state);
    updateBadge(state);
    return state.lastEvent;
  } catch (error) {
    state.lastEvent = {
      at: Date.now(),
      status: "error",
      action: event.action || "",
      platformLabel: platformLabel(groupId),
      message: error.name === "AbortError" ? "事件推送超时" : error.message,
    };
    await saveSyncState(state);
    updateBadge(state);
    return state.lastEvent;
  }
}

function updateBadge(state, mode = "") {
  if (mode === "syncing") {
    chrome.action.setBadgeText({ text: "..." });
    chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
    return;
  }
  const platforms = state ? state.platforms : {};
  const n = syncedCount(platforms);
  const hasExpired = Object.values(platforms || {}).some((platform) => (
    platform && platform.synced && platform.verified === false
  ));
  if (hasExpired) {
    chrome.action.setBadgeText({ text: "!" });
    chrome.action.setBadgeBackgroundColor({ color: "#b42318" });
  } else if (n >= 5) {
    chrome.action.setBadgeText({ text: "5" });
    chrome.action.setBadgeBackgroundColor({ color: "#22c55e" });
  } else if (n > 0) {
    chrome.action.setBadgeText({ text: String(n) });
    chrome.action.setBadgeBackgroundColor({ color: "#2563eb" });
  } else {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#9ca3af" });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  getSyncState().then((state) => updateBadge(state));
  setTimeout(() => doSync(), 3000);
});

chrome.runtime.onStartup.addListener(() => {
  getSyncState().then((state) => updateBadge(state));
  setTimeout(() => doSync(), 5000);
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  if (changeInfo.cookie.domain.includes("tanyuai.com") && changeInfo.cookie.name === "tanyu-agent-account") {
    setTimeout(() => doSync(), 2000);
  }
});

chrome.alarms.create("cookie-check", { periodInMinutes: 30 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "cookie-check") doSync();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "sync_now") {
    doSync(Boolean(msg.force)).then(sendResponse).catch((error) => sendResponse({ status: "error", message: error.message }));
    return true;
  }
  if (msg.type === "force_sync") {
    doSync(true).then(sendResponse).catch((error) => sendResponse({ status: "error", message: error.message }));
    return true;
  }
  if (msg.type === "verify") {
    doVerify().then(sendResponse).catch((error) => sendResponse({ error: error.message }));
    return true;
  }
  if (msg.type === "tanyu_knowledge_event") {
    postKnowledgeEvent(msg.event || {}).then(sendResponse).catch((error) => sendResponse({ status: "error", message: error.message }));
    return true;
  }
  if (msg.type === "get_status") {
    getSyncState().then((state) => {
      sendResponse({
        lastSync: state.lastSync,
        lastResult: state.lastResult,
        lastStatus: state.lastStatus,
        lastError: state.lastError,
        platforms: state.platforms,
        totalSynced: syncedCount(state.platforms),
        totalPlatforms: 5,
        lastVerify: state.lastVerify,
        lastEvent: state.lastEvent,
        eventCount: state.eventCount,
        serverBase: state.serverBase,
      });
    });
    return true;
  }
  if (msg.type === "set_server_base") {
    const serverBase = normalizeServerBase(msg.serverBase);
    chrome.storage.local.set({ serverBase }).then(() => sendResponse({ ok: true, serverBase }));
    return true;
  }
  return false;
});
