var ALL_PLATFORMS = [
  { groupId: "2605315603630915736", label: "天猫1" },
  { groupId: "2605315603630915743", label: "天猫2" },
  { groupId: "2605315603630915722", label: "抖音" },
  { groupId: "2605315603630915729", label: "京东" },
  { groupId: "1901419852011174006", label: "拼多多" }
];

var statusDiv = document.getElementById("status");
var syncBtn = document.getElementById("syncBtn");
var verifyBtn = document.getElementById("verifyBtn");
var forceSyncBtn = document.getElementById("forceSyncBtn");
var platformsDiv = document.getElementById("platforms");
var summaryDiv = document.getElementById("summary");
var verifyInfoDiv = document.getElementById("verifyInfo");
var skipHintDiv = document.getElementById("skipHint");
var eventInfoDiv = document.getElementById("eventInfo");
var serverBaseInput = document.getElementById("serverBaseInput");
var saveServerBaseBtn = document.getElementById("saveServerBaseBtn");

function formatTime(ts) {
  if (!ts) return "";
  var diff = Math.round((Date.now() - ts) / 1000);
  if (diff < 60) return diff + "秒前";
  if (diff < 3600) return Math.round(diff / 60) + "分钟前";
  var h = Math.round(diff / 3600);
  return h < 24 ? h + "小时前" : Math.round(h / 24) + "天前";
}

// 从本地服务拉取 Cookie 状态
async function fetchCookieStatus(serverBase) {
  try {
    var base = (serverBase || "http://127.0.0.1:8787").replace(/\/+$/, "");
    var r = await fetch(base + "/api/cookie/status");
    var data = await r.json();
    if (data.ok && data.platforms) {
      return data.platforms;
    }
  } catch (e) {}
  return null;
}

function renderPlatforms(serverPlatforms, extPlatforms, verifyData) {
  var html = "";
  for (var i = 0; i < ALL_PLATFORMS.length; i++) {
    var p = ALL_PLATFORMS[i];
    var sp = serverPlatforms ? serverPlatforms.find(function(x) { return x.platformId === p.groupId; }) : null;
    var ep = extPlatforms ? extPlatforms[p.groupId] : null;
    var synced = ep && ep.synced;
    var verified = ep && ep.verified;
    var vResult = verifyData && verifyData.results ? verifyData.results.find(function(x) { return x.platformId === p.groupId; }) : null;

    html += '<div class="platform-item">';
    html += '<span class="platform-name">' + p.label + '</span>';

    if (synced) {
      html += '<span class="platform-info" title="' + (ep.agentAccount || "") + '">' + (ep.agentAccount || "") + '</span>';
      if (vResult && vResult.valid) {
        html += '<span class="platform-status valid">已同步 · 有效</span>';
      } else if (vResult && !vResult.valid) {
        html += '<span class="platform-status expired">已同步 · 过期</span>';
      } else if (verified === false) {
        html += '<span class="platform-status expired">已同步 · 过期</span>';
      } else {
        html += '<span class="platform-status synced">已同步 · 未验证 ' + formatTime(ep.updatedAt) + '</span>';
      }
    } else if (sp && sp.hasExtensionCookie) {
      html += '<span class="platform-info">' + (sp.extensionCookiePreview ? sp.extensionCookiePreview.substring(40, 60) : "") + '</span>';
      html += '<span class="platform-status synced">插件已同步</span>';
    } else if (sp && sp.hasConfigCookie) {
      html += '<span class="platform-info">' + (sp.configCookiePreview ? sp.configCookiePreview.substring(40, 60) : "") + '</span>';
      html += '<span class="platform-status unsynced">后端有Cookie</span>';
    } else {
      html += '<span class="platform-info">-</span>';
      html += '<span class="platform-status unsynced">未同步</span>';
    }
    html += '</div>';
  }
  platformsDiv.innerHTML = html;
}

function renderEventInfo(extData) {
  if (!eventInfoDiv) return;
  var eventCount = extData.eventCount || 0;
  var lastEvent = extData.lastEvent || null;
  if (!lastEvent) {
    eventInfoDiv.innerHTML = '<strong>接口事件</strong>：等待探域后台新增/修改/删除';
    return;
  }
  var statusText = {
    ok: "已写入 MySQL",
    ignored: "已忽略",
    error: "推送失败",
    no_cookie: "缺少 Cookie"
  }[lastEvent.status] || lastEvent.status || "-";
  eventInfoDiv.innerHTML = '<strong>接口事件</strong>：' + statusText +
    '<br>平台：' + (lastEvent.platformLabel || "-") +
    '；动作：' + (lastEvent.changeType || lastEvent.action || "-") +
    '<br>累计写入：' + eventCount + ' 次；最近：' + formatTime(lastEvent.at) +
    (lastEvent.message ? '<br>' + lastEvent.message : "");
}

function updateUI() {
  new Promise(function(resolve) {
    chrome.runtime.sendMessage({ type: "get_status" }, function(data) { resolve(data || {}); });
  }).then(function(extData) {
    if (serverBaseInput && extData.serverBase && serverBaseInput.value !== extData.serverBase) {
      serverBaseInput.value = extData.serverBase;
    }
    return Promise.all([fetchCookieStatus(extData.serverBase), Promise.resolve(extData)]);
  }).then(function(results) {
    var serverPlatforms = results[0];
    var extData = results[1];
    var extPlatforms = extData.platforms || {};
    var lastResult = extData.lastResult;
    var totalSynced = extData.totalSynced || 0;
    var totalPlatforms = 5;

    // 状态横幅
    if (!lastResult || lastResult.status === "idle") {
      statusDiv.className = "status off";
      statusDiv.textContent = "等待首次同步...";
    } else if (lastResult.status === "ok") {
      if (totalSynced >= totalPlatforms) {
        statusDiv.className = "status ok";
        statusDiv.textContent = "全部 " + totalPlatforms + " 个平台已同步";
      syncBtn.disabled = false;
      syncBtn.textContent = "同步";
      syncBtn.style.opacity = "1";
      forceNextSync = false;
      if (skipHintDiv) skipHintDiv.style.display = "none";
      if (forceSyncBtn) { forceSyncBtn.style.display = "none"; }
      } else {
        statusDiv.className = "status ok";
        statusDiv.textContent = (lastResult.currentPlatform || "") + " 已同步（" + totalSynced + "/" + totalPlatforms + "）";
      syncBtn.disabled = false;
      syncBtn.textContent = "同步";
      syncBtn.style.opacity = "1";
      forceNextSync = false;
      if (skipHintDiv) skipHintDiv.style.display = "none";
      if (forceSyncBtn) { forceSyncBtn.style.display = "none"; }
      }
    } else if (lastResult.status === "no_cookie") {
      statusDiv.className = "status off";
      statusDiv.textContent = "请先登录 agent.tanyuai.com";
    } else if (lastResult.status === "skipped") {
      statusDiv.className = "status warn";
      statusDiv.textContent = lastResult.currentPlatform ? (lastResult.currentPlatform + " Cookie仍有效，跳过同步") : "Cookie仍有效，跳过同步";
      if (skipHintDiv) skipHintDiv.style.display = "block";
      forceNextSync = true;
      syncBtn.disabled = true;
      syncBtn.textContent = "Cookie未过期";
      syncBtn.style.opacity = "0.5";
      if (forceSyncBtn) { forceSyncBtn.style.display = "inline-block"; }
    } else if (lastResult.status === "error") {
      statusDiv.className = "status error";
      statusDiv.textContent = lastResult.message || "同步失败";
    }

    renderPlatforms(serverPlatforms, extPlatforms, extData.lastVerify);
    renderEventInfo(extData);

    if (totalSynced >= totalPlatforms) {
      summaryDiv.innerHTML = '<span>✓</span> ' + totalPlatforms + '/' + totalPlatforms + ' 平台已同步';
    } else if (totalSynced > 0) {
      summaryDiv.innerHTML = '已同步 <span>' + totalSynced + '/' + totalPlatforms + '</span> 个平台';
    } else {
      summaryDiv.innerHTML = '切换探域平台登录后自动同步';
    }

    if (extData.lastVerify && extData.lastVerify.at) {
      verifyInfoDiv.textContent = "上次验证：" + formatTime(extData.lastVerify.at) + " | 有效：" + (extData.lastVerify.verified || 0) + " 失效：" + (extData.lastVerify.failed || 0);
    } else {
      verifyInfoDiv.textContent = "点击「验证」检测 Cookie 是否真实有效";
    }
  }).catch(function() {
    statusDiv.className = "status error";
    statusDiv.textContent = "无法连接本地服务";
  });
}

// 加载
updateUI();

// 同步
var forceNextSync = false;

syncBtn.addEventListener("click", function() {
  syncBtn.disabled = true;
  var msgType = forceNextSync ? "force_sync" : "sync_now";
  syncBtn.textContent = forceNextSync ? "强制同步中..." : "同步中...";
  chrome.runtime.sendMessage({ type: msgType }, function() {
    syncBtn.disabled = false;
    syncBtn.textContent = "同步";
    forceNextSync = false;
    if (skipHintDiv) skipHintDiv.style.display = "none";
    updateUI();
  });
});

// 验证
verifyBtn.addEventListener("click", function() {
  verifyBtn.disabled = true;
  verifyBtn.textContent = "验证中...";
  statusDiv.className = "status warn";
  statusDiv.textContent = "正在向探域后台验证 Cookie...";
  chrome.runtime.sendMessage({ type: "verify" }, function(result) {
    verifyBtn.disabled = false;
    verifyBtn.textContent = "验证";
    updateUI();
  });
});

// 强制同步
if (forceSyncBtn) {
  forceSyncBtn.addEventListener("click", function() {
    forceSyncBtn.disabled = true;
    forceSyncBtn.textContent = "强制同步中...";
    syncBtn.disabled = true;
    chrome.runtime.sendMessage({ type: "force_sync" }, function() {
      forceSyncBtn.disabled = false;
      forceSyncBtn.textContent = "强制同步";
      syncBtn.disabled = false;
      syncBtn.textContent = "同步";
      syncBtn.style.opacity = "1";
      forceNextSync = false;
      if (skipHintDiv) skipHintDiv.style.display = "none";
      if (forceSyncBtn) { forceSyncBtn.style.display = "none"; }
      updateUI();
    });
  });
}

if (saveServerBaseBtn && serverBaseInput) {
  saveServerBaseBtn.addEventListener("click", function() {
    saveServerBaseBtn.disabled = true;
    saveServerBaseBtn.textContent = "保存中";
    chrome.runtime.sendMessage({ type: "set_server_base", serverBase: serverBaseInput.value }, function(result) {
      saveServerBaseBtn.disabled = false;
      saveServerBaseBtn.textContent = "保存";
      if (result && result.serverBase) serverBaseInput.value = result.serverBase;
      updateUI();
    });
  });
}
