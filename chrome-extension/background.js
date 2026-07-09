const COOKIE_NAMES = ["tanyu-account-id", "tanyu-agent-account", "tanyu-group-account", "tanyu-group-id"];
const LOCAL_API = "http://127.0.0.1:8787/api/cookie/sync";
const PLATFORM_LABELS = {
  "2605315603630915736": "天猫1",
  "2605315603630915743": "天猫2",
  "2605315603630915722": "抖音",
  "2605315603630915729": "京东",
  "1901419852011174006": "拼多多"
};

async function getSyncState() {
  const data = await chrome.storage.local.get(["platforms", "lastSync", "lastResult", "lastStatus", "lastError", "lastVerify"]);
  return {
    platforms: data.platforms || {},
    lastSync: data.lastSync || null,
    lastResult: data.lastResult || null,
    lastStatus: data.lastStatus || "idle",
    lastError: data.lastError || "",
    lastVerify: data.lastVerify || null
  };
}

async function saveSyncState(state) {
  await chrome.storage.local.set(state);
}

function syncedCount(platforms) {
  return Object.values(platforms).filter(p => p.synced).length;
}

// force: bypass cookie-validity guard on the server
async function doSync(force = false) {
  const state = await getSyncState();
  const cookies = {};
  let missing = [];
  for (const name of COOKIE_NAMES) {
    try {
      const cookie = await chrome.cookies.get({ url: "https://agent.tanyuai.com", name });
      if (cookie && cookie.value) { cookies[name] = cookie.value; }
      else { missing.push(name); }
    } catch (e) { missing.push(name + "(读取失败)"); }
  }

  if (missing.length > 0) {
    state.lastSync = Date.now();
    state.lastStatus = "no_cookie";
    state.lastResult = { status: "no_cookie", message: "请先登录 agent.tanyuai.com", missing };
    state.lastError = "";
    await saveSyncState(state);
    updateBadge(state);
    return state.lastResult;
  }

  const groupId = cookies["tanyu-group-id"];
  const agentAccount = cookies["tanyu-agent-account"];
  const label = PLATFORM_LABELS[groupId] || groupId;

  updateBadge(state, "syncing");
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const response = await fetch(LOCAL_API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cookie: COOKIE_NAMES.map(n => n + "=" + (cookies[n] || "")).join("; "), force }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    const data = await response.json();
    if (data.ok) {
      state.platforms[groupId] = {
        label, groupId,
        accountId: cookies["tanyu-account-id"] || "",
        agentAccount: agentAccount.substring(0, 16) + "...",
        synced: true, updatedAt: Date.now()
      };
      state.lastSync = Date.now();
      state.lastStatus = "ok";
      const result = { status: "ok", matched: data.matched, updated: data.updated, skipped: data.skipped || 0, currentPlatform: label, totalSynced: syncedCount(state.platforms) };
      state.lastError = "";
      if (data.skipped > 0 && data.updated === 0) {
        state.lastStatus = "skipped";
        result.status = "skipped";
      }
      state.lastResult = result;
      state.lastError = "";
      await saveSyncState(state);
      updateBadge(state);
    } else {
      state.lastSync = Date.now();
      state.lastStatus = "error";
      state.lastResult = { status: "error", message: data.error || "服务返回失败" };
      state.lastError = data.error || "";
      await saveSyncState(state);
      updateBadge(state);
    }
  } catch (e) {
    const errMsg = e.name === "AbortError" ? "连接超时" : ("连接失败: " + (e.message || ""));
    state.lastSync = Date.now();
    state.lastStatus = "error";
    state.lastResult = { status: "error", message: errMsg };
    state.lastError = errMsg;
    await saveSyncState(state);
    updateBadge(state);
  }
  return state.lastResult;
}

// 验证已同步平台的 Cookie 是否真实有效
async function doVerify() {
  const state = await getSyncState();
  const platformIds = Object.keys(state.platforms).filter(id => state.platforms[id].synced);
  if (platformIds.length === 0) {
    return { verified: 0, failed: 0, results: [] };
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch("http://127.0.0.1:8787/api/cookie/verify", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ platformIds }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    const data = await response.json();
    // 更新验证状态
    if (data.results) {
      for (const r of data.results) {
        if (state.platforms[r.platformId]) {
          state.platforms[r.platformId].verified = r.valid;
          state.platforms[r.platformId].verifiedAt = Date.now();
          state.platforms[r.platformId].verifyMsg = r.message || "";
        }
      }
    }
    state.lastVerify = { at: Date.now(), ...data };
    await saveSyncState(state);
    updateBadge(state);
    return data;
  } catch (e) {
    return { verified: 0, failed: platformIds.length, error: e.message };
  }
}

function updateBadge(state, override) {
  const n = syncedCount(state ? state.platforms : {});
  if (n >= 5) {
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
  getSyncState().then(state => updateBadge(state));
  setTimeout(() => doSync(), 3000);
});

chrome.runtime.onStartup.addListener(() => {
  getSyncState().then(state => updateBadge(state));
  setTimeout(() => doSync(), 5000);
});

chrome.cookies.onChanged.addListener((changeInfo) => {
  if (changeInfo.cookie.domain.includes("tanyuai.com") && changeInfo.cookie.name === "tanyu-agent-account") {
    setTimeout(() => doSync(), 2000);
  }
});

chrome.alarms.create("cookie-check", { periodInMinutes: 30 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "cookie-check") { doSync(); }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "sync_now") {
    const force = Boolean(msg.force);
    doSync(force).then(r => sendResponse(r)).catch(e => sendResponse({ status: "error", message: e.message }));
    return true;
  }
  if (msg.type === "force_sync") {
    doSync(true).then(r => sendResponse(r)).catch(e => sendResponse({ status: "error", message: e.message }));
    return true;
  }
  if (msg.type === "verify") {
    doVerify().then(r => sendResponse(r)).catch(e => sendResponse({ error: e.message }));
    return true;
  }
  if (msg.type === "get_status") {
    getSyncState().then(state => {
      sendResponse({
        lastSync: state.lastSync, lastResult: state.lastResult,
        lastStatus: state.lastStatus, lastError: state.lastError,
        platforms: state.platforms, totalSynced: syncedCount(state.platforms),
        totalPlatforms: 5, lastVerify: state.lastVerify
      });
    });
    return true;
  }
});