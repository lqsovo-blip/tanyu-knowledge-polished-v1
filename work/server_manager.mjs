#!/usr/bin/env node
/**
 * 探域知识库 · 服务控制台
 * - 管理端口默认 9888（仅本机）
 * - 业务服务：work/tanyu_polish_server.mjs :8787
 *
 * 用法：
 *   node work/server_manager.mjs
 *   node work/server_manager.mjs --autostart
 *   node work/server_manager.mjs --no-autostart
 */
import http from "node:http";
import path from "node:path";
import fs from "node:fs";
import {
  open as fsOpen,
  readFile,
  writeFile,
  mkdir,
  access,
  constants as fsConstants,
  appendFile,
} from "node:fs/promises";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { createReadStream } from "node:fs";
import { gzipSync } from "node:zlib";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const root = path.resolve(__dirname, "..");
const CLOUDFLARED_LOG_FILE = "C:\\ProgramData\\cloudflared\\cloudflared.log";

const DEFAULT_CONFIG = {
  managerHost: "127.0.0.1",
  managerPort: 9888,
  appHost: "127.0.0.1",
  appPort: 8787,
  autostart: true,
  logMaxBytes: 20 * 1024 * 1024,
  healthPath: "/api/health",
  healthTimeoutMs: 2500,
};

const configPath = path.join(__dirname, "server_manager.local.json");
const logsDir = path.join(__dirname, "logs");
const appScript = path.join(__dirname, "tanyu_polish_server.mjs");
const appPidPath = path.join(logsDir, "tanyu_server.pid");
const managerPidPath = path.join(logsDir, "manager.pid");
const appOutLog = path.join(logsDir, "tanyu_polish_server.out.log");
const appErrLog = path.join(logsDir, "tanyu_polish_server.err.log");
const managerLog = path.join(logsDir, "server_manager.log");
const appStopFilePath = path.join(logsDir, ".app_stop_requested");

const cli = parseArgs(process.argv.slice(2));
let config = { ...DEFAULT_CONFIG };
let appChild = null;
let startedAt = null;
const logWatchers = new Set();
let appStopRequested = false;
let watchdogTimer = null;

// ===== 托管服务定义（cloudflared / mysql 为 Windows 服务） =====
const MANAGED_SERVICES = {
  cloudflared: {
    serviceName: "Cloudflared",
    label: "Cloudflare 隧道",
    port: null,
    logFile: () => CLOUDFLARED_LOG_FILE,
    startTimeoutMs: 60000,
    stopTimeoutMs: 60000,
  },
  mysql: {
    serviceName: "MySQL-Tanyu",
    label: "MySQL 数据库",
    port: 3306,
    logFile: () => {
      try {
        const errFiles = fs.readdirSync(path.join(__dirname, "mysql_data")).filter((f) => f.endsWith(".err"));
        if (errFiles.length) return path.join(__dirname, "mysql_data", errFiles.sort().reverse()[0]);
      } catch { /* ignore */ }
      return path.join(__dirname, "mysql_data", "mysql.err");
    },
    startTimeoutMs: 240000,
    stopTimeoutMs: 180000,
  },
};

function parseArgs(args) {
  const out = { autostart: null, help: false };
  for (const arg of args) {
    if (arg === "--autostart") out.autostart = true;
    else if (arg === "--no-autostart") out.autostart = false;
    else if (arg === "--help" || arg === "-h") out.help = true;
  }
  return out;
}

async function loadConfig() {
  try {
    const text = await readFile(configPath, "utf8");
    const raw = JSON.parse(text.replace(/^\uFEFF/, ""));
    config = { ...DEFAULT_CONFIG, ...raw };
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    config = { ...DEFAULT_CONFIG };
    await writeFile(configPath, JSON.stringify(DEFAULT_CONFIG, null, 2), "utf8");
  }
  if (cli.autostart !== null) config.autostart = cli.autostart;
}

async function ensureLogsDir() {
  await mkdir(logsDir, { recursive: true });
  for (const file of [appOutLog, appErrLog, managerLog]) {
    try {
      await access(file, fsConstants.F_OK);
    } catch {
      await writeFile(file, "", "utf8");
    }
  }
}

function nowIso() {
  return new Date().toISOString();
}

async function managerLogLine(message) {
  const line = `[${nowIso()}] ${message}\n`;
  process.stdout.write(line);
  try {
    await appendFile(managerLog, line, "utf8");
  } catch {
    /* ignore */
  }
}

function writeCompressed(res, statusCode, body, headers = {}) {
  const accept = res.__req?.headers?.["accept-encoding"] || "";
  const ct = String(headers["Content-Type"] || headers["content-type"] || "");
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
      /* ignore compression errors */
    }
  }
  res.writeHead(statusCode, {
    ...headers,
    "Content-Length": String(payload.length),
  });
  res.end(payload);
}

function json(res, status, body) {
  writeCompressed(res, status, JSON.stringify(body), {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return { raw };
  }
}

function portOpen(host, port, timeoutMs = 500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.on("connect", () => finish(true));
    socket.on("timeout", () => finish(false));
    socket.on("error", () => finish(false));
  });
}

async function fetchHealth() {
  const url = `http://${config.appHost}:${config.appPort}${config.healthPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.healthTimeoutMs);
  try {
    const resp = await fetch(url, { signal: controller.signal });
    const textBody = await resp.text();
    let body = textBody;
    try {
      body = JSON.parse(textBody);
    } catch {
      /* keep text */
    }
    return { ok: resp.ok, status: resp.status, body };
  } catch (error) {
    return { ok: false, status: 0, error: error.message || String(error) };
  } finally {
    clearTimeout(timer);
  }
}

function isProcessAlive(pid) {
  if (!pid || !Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function readPidFile(filePath) {
  try {
    const raw = (await readFile(filePath, "utf8")).trim();
    const pid = Number(raw);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

async function writePidFile(filePath, pid) {
  await writeFile(filePath, String(pid), "utf8");
}

async function removePidFile(filePath) {
  try {
    await writeFile(filePath, "", "utf8");
  } catch {
    /* ignore */
  }
}

async function readStopFlag() {
  try {
    return (await readFile(appStopFilePath, "utf8")).trim() === "1";
  } catch {
    return false;
  }
}

async function writeStopFlag(value) {
  try {
    if (value) {
      await writeFile(appStopFilePath, "1", "utf8");
    } else {
      await fs.promises.unlink(appStopFilePath).catch(() => {});
    }
  } catch {
    /* ignore */
  }
}

async function findNodePidsForScript() {
  if (process.platform === "win32") {
    return new Promise((resolve) => {
      execFile(
        "powershell.exe",
        [
          "-NoProfile",
          "-Command",
          [
            "$targets = @()",
            "Get-CimInstance Win32_Process -Filter \"name = 'node.exe'\" | ForEach-Object {",
            "  $cmd = $_.CommandLine",
            "  if ($cmd -and $cmd -match 'tanyu_polish_server\\.mjs') { $targets += $_.ProcessId }",
            "}",
            "$targets -join ','",
          ].join(" "),
        ],
        { windowsHide: true, timeout: 8000 },
        (error, stdout) => {
          if (error) return resolve([]);
          const pids = String(stdout || "")
            .trim()
            .split(/[,\s]+/)
            .map((x) => Number(x))
            .filter((n) => Number.isFinite(n) && n > 0);
          resolve([...new Set(pids)]);
        },
      );
    });
  }

  return new Promise((resolve) => {
    execFile("ps", ["-eo", "pid,args"], { timeout: 8000 }, (error, stdout) => {
      if (error) return resolve([]);
      const pids = [];
      for (const line of String(stdout || "").split("\n")) {
        if (!line.includes("tanyu_polish_server.mjs")) continue;
        const m = line.trim().match(/^(\d+)/);
        if (m) pids.push(Number(m[1]));
      }
      resolve([...new Set(pids)]);
    });
  });
}

async function killPid(pid) {
  if (!pid || !isProcessAlive(pid)) return true;
  if (process.platform === "win32") {
    await new Promise((resolve) => {
      execFile(
        "taskkill",
        ["/PID", String(pid), "/T", "/F"],
        { windowsHide: true },
        () => resolve(),
      );
    });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      /* ignore */
    }
    await sleep(800);
    if (isProcessAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }
  await sleep(300);
  return !isProcessAlive(pid);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

let appOpLock = Promise.resolve();
function withAppLock(fn) {
  const run = appOpLock.then(
    () => fn(),
    () => fn(),
  );
  appOpLock = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

async function rotateIfTooLarge(filePath) {
  try {
    const st = await fs.promises.stat(filePath);
    if (st.size <= config.logMaxBytes) return;
    const bak = `${filePath}.1`;
    try {
      await fs.promises.unlink(bak);
    } catch {
      /* ignore */
    }
    await fs.promises.rename(filePath, bak);
    await writeFile(filePath, "", "utf8");
  } catch {
    /* ignore */
  }
}

async function resolveAppState() {
  const pidFromFile = await readPidFile(appPidPath);
  const liveFromChild = appChild && !appChild.killed ? appChild.pid : null;
  let pid = null;
  if (liveFromChild && isProcessAlive(liveFromChild)) pid = liveFromChild;
  else if (pidFromFile && isProcessAlive(pidFromFile)) pid = pidFromFile;
  else {
    const found = await findNodePidsForScript();
    pid = found[0] || null;
  }

  const listening = await portOpen(config.appHost, config.appPort);
  let health = null;
  if (listening) health = await fetchHealth();

  const running = Boolean(pid) || listening;
  return {
    running,
    pid,
    listening,
    health,
    startedAt,
    host: config.appHost,
    port: config.appPort,
    script: path.relative(root, appScript),
    outLog: path.relative(root, appOutLog),
    errLog: path.relative(root, appErrLog),
    workbenchUrl: `http://${config.appHost}:${config.appPort}/`,
  };
}

async function startApp() {
  appStopRequested = false;
  await writeStopFlag(false);
  const state = await resolveAppState();
  if (state.running && state.listening) {
    return { ok: true, already: true, message: "业务服务已在运行", state };
  }
  if (state.listening && !state.pid) {
    await managerLogLine(`端口 ${config.appPort} 被占用但未发现业务 PID，清理占用进程…`);
    const owners = await findPortOwners(config.appPort);
    for (const owner of owners) await killPid(owner);
    await sleep(500);
  }
  if (state.pid && !state.listening) {
    await managerLogLine(`清理残留 PID ${state.pid}`);
    await killPid(state.pid);
    await removePidFile(appPidPath);
  }

  if (!(await fileExists(appScript))) {
    return { ok: false, message: `找不到业务脚本: ${appScript}` };
  }

  await rotateIfTooLarge(appOutLog);
  await rotateIfTooLarge(appErrLog);

  const outFd = await fsOpen(appOutLog, "a");
  const errFd = await fsOpen(appErrLog, "a");
  const stamp = `\n===== start ${nowIso()} =====\n`;
  await outFd.write(stamp);
  await errFd.write(stamp);

  const child = spawn(process.execPath, [appScript], {
    cwd: root,
    env: {
      ...process.env,
      HOST: config.appHost,
      PORT: String(config.appPort),
    },
    detached: true,
    stdio: ["ignore", outFd.fd, errFd.fd],
    windowsHide: true,
  });

  child.unref();
  appChild = child;
  startedAt = nowIso();
  await writePidFile(appPidPath, child.pid);
  await managerLogLine(`启动业务服务 PID=${child.pid} port=${config.appPort}`);

  // close parent handles; child keeps its own fds
  await outFd.close();
  await errFd.close();

  child.on("exit", async (code, signal) => {
    await managerLogLine(`业务服务退出 code=${code} signal=${signal || ""}`);
    if (appChild && appChild.pid === child.pid) appChild = null;
    const current = await readPidFile(appPidPath);
    if (current === child.pid) await removePidFile(appPidPath);
  });

  // wait until listening or timeout
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await portOpen(config.appHost, config.appPort)) break;
    if (!isProcessAlive(child.pid)) {
      const errTail = await readLogTail(appErrLog, 40);
      return {
        ok: false,
        message: "业务进程启动后立即退出",
        pid: child.pid,
        errTail,
      };
    }
    await sleep(300);
  }

  const next = await resolveAppState();
  if (!next.listening) {
    return {
      ok: false,
      message: "进程已启动，但端口尚未就绪，请查看日志",
      state: next,
    };
  }
  return { ok: true, already: false, message: "业务服务已启动", state: next };
}

async function stopApp() {
  appStopRequested = true;
  await writeStopFlag(true);
  const state = await resolveAppState();
  const pids = new Set();
  if (state.pid) pids.add(state.pid);
  for (const p of await findNodePidsForScript()) pids.add(p);

  if (!pids.size && !state.listening) {
    await removePidFile(appPidPath);
    appChild = null;
    startedAt = null;
    return { ok: true, already: true, message: "业务服务未在运行", state: await resolveAppState() };
  }

  await managerLogLine(`停止业务服务 pids=${[...pids].join(",") || "(port only)"}`);
  for (const pid of pids) {
    await killPid(pid);
  }

  // if port still held, try Windows port owners
  if (await portOpen(config.appHost, config.appPort)) {
    const owners = await findPortOwners(config.appPort);
    for (const pid of owners) await killPid(pid);
  }

  await removePidFile(appPidPath);
  appChild = null;
  startedAt = null;

  const stopDeadline = Date.now() + 5000;
  let next = await resolveAppState();
  while ((next.running || next.listening) && Date.now() < stopDeadline) {
    await sleep(400);
    next = await resolveAppState();
  }
  if (next.running || next.listening) {
    return { ok: false, message: "停止失败，端口或进程仍在", state: next };
  }
  return { ok: true, already: false, message: "业务服务已停止", state: next };
}

async function restartApp() {
  const stopped = await stopApp();
  if (!stopped.ok && !stopped.already) return { ok: false, message: `重启前停止失败: ${stopped.message}`, stop: stopped };
  const started = await startApp();
  return {
    ok: started.ok,
    message: started.ok ? "业务服务已重启" : started.message,
    stop: stopped,
    start: started,
    state: started.state || (await resolveAppState()),
  };
}


function decodeWinText(buf) {
  if (!buf || !buf.length) return "";
  // Windows ?????(sc.exe / net.exe)?????? GBK(cp936) ???
  // Node ??? UTF-8 ???????? "Cloudflared agent ????????????"?????????
  try {
    return new TextDecoder("gbk").decode(buf);
  } catch {
    return Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf || "");
  }
}

function runExe(exe, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(exe, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "buffer" }, (error, stdout, stderr) => {
      const toText = (buf) => (process.platform === "win32" ? decodeWinText(buf) : String(buf || ""));
      resolve({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout: toText(stdout), stderr: toText(stderr), error });
    });
  });
}

async function queryWindowsService(serviceName) {
  const out = await runExe("sc.exe", ["queryex", serviceName], 15000);
  const text = out.stdout + out.stderr;
  let state = "UNKNOWN";
  let pid = null;
  const stateM = text.match(/STATE\s*:\s*\d+\s+(\w+)/i);
  if (stateM) state = stateM[1].toUpperCase();
  const pidM = text.match(/PID\s*:\s*(\d+)/i);
  if (pidM) pid = Number(pidM[1]) || null;
  const running = state === "RUNNING" || state === "START_PENDING" || state === "STOP_PENDING";
  const stopped = state === "STOPPED" || state === "UNKNOWN";
  return { serviceName, state, pid, running, stopped, raw: text.trim() };
}

async function waitServiceState(serviceName, wantRunning, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let cur = await queryWindowsService(serviceName);
  while (Date.now() < deadline) {
    if (wantRunning && cur.state === "RUNNING") return cur;
    if (!wantRunning && cur.state === "STOPPED") return cur;
    await sleep(2000);
    cur = await queryWindowsService(serviceName);
  }
  return cur;
}

async function startWindowsService(name) {
  const def = MANAGED_SERVICES[name];
  const cur = await queryWindowsService(def.serviceName);
  if (cur.state === "RUNNING") return { ok: true, already: true, message: def.label + "已在运行", service: cur };
  const out = await runExe("net.exe", ["start", def.serviceName], def.startTimeoutMs);
  const fin = await waitServiceState(def.serviceName, true, def.startTimeoutMs);
  if (fin.state === "RUNNING") {
    return { ok: true, already: false, message: def.label + "已启动", service: fin };
  }
  const detail = (out.stdout + out.stderr).trim() || (fin.raw ? "state=" + fin.state : "");
  return { ok: false, message: def.label + "启动失败：" + detail.slice(0, 300), service: fin };
}

async function stopWindowsService(name) {
  const def = MANAGED_SERVICES[name];
  const cur = await queryWindowsService(def.serviceName);
  if (cur.state === "STOPPED" || cur.state === "UNKNOWN") {
    return { ok: true, already: true, message: def.label + "未在运行", service: cur };
  }
  const out = await runExe("net.exe", ["stop", def.serviceName], def.stopTimeoutMs);
  const fin = await waitServiceState(def.serviceName, false, def.stopTimeoutMs);
  if (fin.state === "STOPPED" || fin.state === "UNKNOWN") {
    return { ok: true, already: false, message: def.label + "已停止", service: fin };
  }
  const detail = (out.stdout + out.stderr).trim() || (fin.raw ? "state=" + fin.state : "");
  return { ok: false, message: def.label + "停止失败：" + detail.slice(0, 300), service: fin };
}

async function restartWindowsService(name) {
  const stopped = await stopWindowsService(name);
  const started = await startWindowsService(name);
  return {
    ok: started.ok,
    message: started.ok ? started.message : ("重启失败：" + (started.message || "")),
    stop: stopped,
    start: started,
    service: started.service,
  };
}

function resolveServiceLogPath(type) {
  if (type === "cloudflared") return CLOUDFLARED_LOG_FILE;
  if (type === "mysql") {
    try {
      const errFiles = fs.readdirSync(path.join(__dirname, "mysql_data")).filter((f) => f.endsWith(".err"));
      if (errFiles.length) return path.join(__dirname, "mysql_data", errFiles.sort().reverse()[0]);
    } catch { /* ignore */ }
  }
  return null;
}

async function serviceStatus(name) {
  if (name === "app") {
    const s = await resolveAppState();
    return { name: "app", label: "业务服务", state: s.running ? "RUNNING" : "STOPPED", running: s.running, stopped: !s.running, pid: s.pid, port: s.port, portOpen: s.listening, logFile: path.relative(root, appOutLog) };
  }
  const def = MANAGED_SERVICES[name];
  if (!def) return null;
  const s = await queryWindowsService(def.serviceName);
  let portOk = null;
  if (def.port) portOk = await portOpen("127.0.0.1", def.port, 800);
  return {
    name,
    label: def.label,
    serviceName: def.serviceName,
    state: s.state,
    running: s.running,
    stopped: s.stopped,
    pid: s.pid,
    port: def.port,
    portOpen: portOk,
    logFile: def.logFile ? path.relative(root, def.logFile()) : null,
  };
}


// ===== 异步服务任务（隧道/MySQL 重启耗时较长：先返回 202，后台执行，前端轮询）=====
const serviceTasks = new Map();

function serviceTaskSnapshot(name) {
  const task = serviceTasks.get(name);
  if (!task) return { ok: true, name, task: null };
  return {
    ok: true,
    name,
    task: {
      name,
      action: task.action,
      status: task.status,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      detail: task.detail,
      result: task.result,
    },
  };
}

function setServiceTask(name, status, extra = {}) {
  const task = serviceTasks.get(name) || {
    name,
    status: "pending",
    action: null,
    startedAt: nowIso(),
    finishedAt: null,
    detail: null,
    result: null,
  };
  Object.assign(task, extra);
  if (status) task.status = status;
  if (status === "done" || status === "error") task.finishedAt = nowIso();
  serviceTasks.set(name, task);
  return task;
}

function runServiceTask(name, action, fn) {
  const task = setServiceTask(name, "pending", { action, detail: "任务已提交，正在后台执行…" });
  (async () => {
    try {
      const result = await fn();
      const detail = (result && (result.detail || result.message)) || "操作完成";
      setServiceTask(name, "done", { result, detail });
      await managerLogLine(`[task] ${name}/${action} 完成: ${detail}`);
    } catch (error) {
      const detail = (error && (error.stack || error.message)) || String(error);
      setServiceTask(name, "error", { result: null, detail });
      await managerLogLine(`[task] ${name}/${action} 失败: ${detail}`);
    }
  })();
  return task;
}

async function verifyCloudLinks(timeoutMs = 90000) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let results = { www: null };
  while (Date.now() < deadline) {
    results = {
      www: await probeHttp("https://www.smartphrase.xyz/api/health", 8000),
    };
    const wwwOk = results.www.ok && results.www.status >= 200 && results.www.status < 500;
    if (wwwOk) {
      return { ok: true, ms: Date.now() - started, results };
    }
    await sleep(3000);
  }
  return { ok: false, message: "等待云端链接恢复超时（90秒）", ms: Date.now() - started, results };
}

async function serviceAction(name, action) {
  if (name === "app") {
    if (action === "start") return withAppLock(() => startApp());
    if (action === "stop") return withAppLock(() => stopApp());
    if (action === "restart") return withAppLock(() => restartApp());
    return { ok: false, message: "未知操作: " + action };
  }
  const def = MANAGED_SERVICES[name];
  if (!def) return { ok: false, message: "未知服务: " + name };
  if (action === "start") return startWindowsService(name);
  if (action === "stop") return stopWindowsService(name);
  if (action === "restart") {
    if (name === "cloudflared" || name === "mysql") {
      runServiceTask(name, "restart", async () => {
        const result = await restartWindowsService(name);
        if (name === "cloudflared" && result.ok) {
          const verify = await verifyCloudLinks(90000);
          result.verify = verify;
          result.detail =
            (result.message || "") + (verify.ok ? "；云端链接已恢复" : "；服务已重启，但云端链接暂未恢复，请稍后检查");
        }
        return result;
      });
      return {
        ok: true,
        pending: true,
        message: def.label + "重启已提交，正在后台执行（约1-2分钟），请稍候查看结果…",
        task: serviceTaskSnapshot(name).task,
      };
    }
    return restartWindowsService(name);
  }
  return { ok: false, message: "未知操作: " + action };
}

async function probeHttp(url, timeoutMs = 5000, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const resp = await fetch(url, { signal: controller.signal, headers, redirect: "follow" });
    return { ok: true, status: resp.status, ms: Date.now() - start };
  } catch (error) {
    return { ok: false, error: error.message || String(error), ms: Date.now() - start };
  } finally {
    clearTimeout(timer);
  }
}

async function buildLinkStatus() {
  const base = `http://${config.managerHost}:${config.managerPort}`;
  const appBase = `http://${config.appHost}:${config.appPort}`;
  const [localManager, localApp, cloudApp] = await Promise.all([
    probeHttp(base + "/api/health", 5000),
    probeHttp(appBase + "/api/health", 5000),
    probeHttp("https://www.smartphrase.xyz/api/health", 6000),
  ]);
  return {
    ok: true,
    time: nowIso(),
    links: {
      local_manager: { ...localManager, url: base + "/" },
      local_app: { ...localApp, url: appBase + "/" },
      cloud_app: { ...cloudApp, url: "https://www.smartphrase.xyz/" },
    },
  };
}

async function buildOverview() {
  const app = await resolveAppState();
  return {
    ok: true,
    time: nowIso(),
    manager: {
      pid: process.pid,
      host: config.managerHost,
      port: config.managerPort,
      uptimeSec: Math.floor(process.uptime()),
      root,
      url: "http://" + config.managerHost + ":" + config.managerPort + "/",
    },
    services: {
      app,
      cloudflared: await serviceStatus("cloudflared"),
      mysql: await serviceStatus("mysql"),
    },
    config: {
      autostart: config.autostart,
      logMaxBytes: config.logMaxBytes,
    },
    logs: {
      out: path.relative(root, appOutLog),
      err: path.relative(root, appErrLog),
      manager: path.relative(root, managerLog),
    },
  };
}

async function watchdogTick() {
  if (!config.autostart) return;
  if (await readStopFlag()) return;
  const state = await resolveAppState();
  if (!state.running || !state.listening) {
    await managerLogLine("[watchdog] 检测到业务服务未运行，尝试自动拉起…");
    const result = await withAppLock(() => startApp());
    await managerLogLine("[watchdog] " + result.message);
  }
}

async function findPortOwners(port) {
  if (process.platform !== "win32") return [];
  return new Promise((resolve) => {
    execFile(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        `(Get-NetTCPConnection -LocalPort ${Number(port)} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) -join ','`,
      ],
      { windowsHide: true, timeout: 8000 },
      (error, stdout) => {
        if (error) return resolve([]);
        const pids = String(stdout || "")
          .trim()
          .split(/[,\s]+/)
          .map((x) => Number(x))
          .filter((n) => Number.isFinite(n) && n > 0 && n !== process.pid);
        resolve([...new Set(pids)]);
      },
    );
  });
}

async function fileExists(filePath) {
  try {
    await access(filePath, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function readLogTail(filePath, lines = 200) {
  try {
    const content = await readFile(filePath, "utf8");
    const all = content.split(/\r?\n/);
    const slice = all.slice(Math.max(0, all.length - lines));
    // drop trailing empty from final newline
    if (slice.length && slice[slice.length - 1] === "") slice.pop();
    return slice.join("\n");
  } catch (error) {
    if (error.code === "ENOENT") return "";
    return `[read error] ${error.message}`;
  }
}

async function clearLog(type) {
  const map = {
    out: appOutLog,
    err: appErrLog,
    manager: managerLog,
  };
  const filePath = map[type];
  if (!filePath) throw new Error("未知日志类型，可用: out | err | manager");
  await writeFile(filePath, `===== cleared ${nowIso()} =====\n`, "utf8");
  return { ok: true, type, file: path.relative(root, filePath) };
}

function resolveLogPath(type) {
  if (type === "out") return appOutLog;
  if (type === "err") return appErrLog;
  if (type === "manager") return managerLog;
  return null;
}

function attachLogStream(req, res, type, filePathOverride) {
  const filePath = filePathOverride || resolveLogPath(type);
  if (!filePath) {
    json(res, 400, { ok: false, message: "未知日志类型" });
    return;
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
  });
  res.write(`event: ready\ndata: ${JSON.stringify({ type, file: path.relative(root, filePath) })}\n\n`);

  let offset = 0;
  try {
    offset = fs.statSync(filePath).size;
  } catch {
    offset = 0;
  }

  // first push recent tail
  readLogTail(filePath, 120).then((tail) => {
    if (tail) {
      res.write(`event: tail\ndata: ${JSON.stringify({ text: tail })}\n\n`);
    }
  });

  const watcher = {
    type,
    filePath,
    offset,
    res,
    alive: true,
  };
  logWatchers.add(watcher);

  const timer = setInterval(() => {
    if (!watcher.alive) return;
    try {
      const st = fs.statSync(filePath);
      if (st.size < watcher.offset) {
        watcher.offset = 0;
        res.write(`event: reset\ndata: ${JSON.stringify({ reason: "truncated" })}\n\n`);
      }
      if (st.size > watcher.offset) {
        const stream = createReadStream(filePath, {
          start: watcher.offset,
          end: st.size - 1,
          encoding: "utf8",
        });
        let buf = "";
        stream.on("data", (chunk) => {
          buf += chunk;
        });
        stream.on("end", () => {
          watcher.offset = st.size;
          if (buf) {
            res.write(`event: chunk\ndata: ${JSON.stringify({ text: buf })}\n\n`);
          }
        });
        stream.on("error", () => {
          /* ignore */
        });
      } else {
        res.write(`: ping ${Date.now()}\n\n`);
      }
    } catch {
      res.write(`: ping ${Date.now()}\n\n`);
    }
  }, 1000);

  const cleanup = () => {
    if (!watcher.alive) return;
    watcher.alive = false;
    clearInterval(timer);
    logWatchers.delete(watcher);
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  res.on("error", cleanup);
}

async function buildStatus() {
  const app = await resolveAppState();
  return {
    ok: true,
    manager: {
      pid: process.pid,
      host: config.managerHost,
      port: config.managerPort,
      uptimeSec: Math.floor(process.uptime()),
      root,
      url: `http://${config.managerHost}:${config.managerPort}/`,
    },
    app,
    config: {
      autostart: config.autostart,
      logMaxBytes: config.logMaxBytes,
    },
    logs: {
      out: path.relative(root, appOutLog),
      err: path.relative(root, appErrLog),
      manager: path.relative(root, managerLog),
    },
    time: nowIso(),
  };
}

async function handleApi(req, res, url) {
  const { pathname } = url;

  if (req.method === "GET" && pathname === "/api/health") {
    return json(res, 200, { ok: true, service: "server_manager", time: nowIso() });
  }

  if (req.method === "GET" && pathname === "/api/status") {
    return json(res, 200, await buildStatus());
  }
  if (req.method === "GET" && pathname === "/api/overview") {
    return json(res, 200, await buildOverview());
  }

  if (req.method === "GET" && pathname === "/api/link/status") {
    return json(res, 200, await buildLinkStatus());
  }

  if (req.method === "GET" && /^\/api\/service\/[^/]+\/?$/.test(pathname) && !pathname.includes("/logs")) {
    const name = pathname.split("/")[3];
    const status = await serviceStatus(name);
    if (!status) return json(res, 404, { ok: false, message: "未知服务" });
    return json(res, 200, { ok: true, service: status });
  }

  if (req.method === "GET" && /^\/api\/service\/[^/]+\/task\/?$/.test(pathname)) {
    const name = pathname.split("/")[3];
    return json(res, 200, serviceTaskSnapshot(name));
  }

  if (req.method === "POST" && /^\/api\/service\/[^/]+\/[^/]+$/.test(pathname)) {
    const parts = pathname.split("/");
    const name = parts[3];
    const action = parts[4];
    const result = await serviceAction(name, action);
    await managerLogLine(`[api] ${name}/${action}: ${result.message || JSON.stringify(result)}`);
    const status = await serviceStatus(name);
    if (result.pending) {
      return json(res, 202, { ...result, service: status });
    }
    return json(res, result.ok ? 200 : 500, { ...result, service: status });
  }

  if (req.method === "GET" && pathname === "/api/service/logs") {
    const type = url.searchParams.get("type") || "cloudflared";
    const lines = Math.min(2000, Math.max(1, Number(url.searchParams.get("lines") || 200)));
    const filePath = resolveServiceLogPath(type);
    if (!filePath) return json(res, 400, { ok: false, message: "未知日志类型" });
    const tail = await readLogTail(filePath, lines);
    return json(res, 200, { ok: true, type, file: path.relative(root, filePath), text: tail });
  }

  if (req.method === "GET" && pathname === "/api/service/logs/stream") {
    const type = url.searchParams.get("type") || "cloudflared";
    const filePath = resolveServiceLogPath(type);
    if (!filePath) return json(res, 400, { ok: false, message: "未知日志类型" });
    return attachLogStream(req, res, type, filePath);
  }

  if (req.method === "GET" && pathname === "/api/service/logs/download") {
    const type = url.searchParams.get("type") || "cloudflared";
    const filePath = resolveServiceLogPath(type);
    if (!filePath || !(await fileExists(filePath))) return json(res, 404, { ok: false, message: "日志不存在" });
    const name = path.basename(filePath);
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": 'attachment; filename="' + name + '"',
      "Cache-Control": "no-store",
    });
    createReadStream(filePath).pipe(res);
    return;
  }



  if (req.method === "POST" && pathname === "/api/server/start") {
    const result = await withAppLock(() => startApp());
    await managerLogLine(`[api] 手动启动业务：${result.message || JSON.stringify(result)}`);
    return json(res, result.ok ? 200 : 500, result);
  }

  if (req.method === "POST" && pathname === "/api/server/stop") {
    const result = await withAppLock(() => stopApp());
    await managerLogLine(`[api] 手动停止业务：${result.message || JSON.stringify(result)}`);
    return json(res, result.ok ? 200 : 500, result);
  }

  if (req.method === "POST" && pathname === "/api/server/restart") {
    const result = await withAppLock(() => restartApp());
    await managerLogLine(`[api] 手动重启业务：${result.message || JSON.stringify(result)}`);
    return json(res, result.ok ? 200 : 500, result);
  }

  if (req.method === "GET" && pathname === "/api/logs/tail") {
    const type = url.searchParams.get("type") || "out";
    const offset = Math.max(0, Number(url.searchParams.get("offset") || 0));
    const filePath = resolveLogPath(type);
    if (!filePath) return json(res, 400, { ok: false, message: "未知日志类型" });
    let text = "";
    let size = 0;
    try {
      const st = await fs.promises.stat(filePath);
      size = st.size;
      if (size > offset) {
        const fd = await fsOpen(filePath, "r");
        const maxRead = Math.min(size - offset, 1024 * 1024);
        const buf = Buffer.alloc(maxRead);
        const { bytesRead } = await fd.read(buf, 0, maxRead, offset);
        await fd.close();
        text = buf.slice(0, bytesRead).toString("utf8");
      }
    } catch (error) {
      if (error.code !== "ENOENT") return json(res, 500, { ok: false, message: error.message });
    }
    return json(res, 200, { ok: true, type, offset, size, text });
  }

  if (req.method === "GET" && pathname === "/api/logs") {
    const type = url.searchParams.get("type") || "out";
    const lines = Math.min(2000, Math.max(1, Number(url.searchParams.get("lines") || 200)));
    const filePath = resolveLogPath(type);
    if (!filePath) return json(res, 400, { ok: false, message: "未知日志类型" });
    const textBody = await readLogTail(filePath, lines);
    return json(res, 200, {
      ok: true,
      type,
      lines,
      file: path.relative(root, filePath),
      text: textBody,
    });
  }

  if (req.method === "GET" && pathname === "/api/logs/stream") {
    const type = url.searchParams.get("type") || "out";
    return attachLogStream(req, res, type);
  }

  if (req.method === "POST" && pathname === "/api/logs/clear") {
    const body = await readBody(req);
    const type = body.type || url.searchParams.get("type") || "out";
    try {
      const result = await clearLog(type);
      return json(res, 200, result);
    } catch (error) {
      return json(res, 400, { ok: false, message: error.message });
    }
  }

  if (req.method === "GET" && pathname === "/api/logs/download") {
    const type = url.searchParams.get("type") || "out";
    const filePath = resolveLogPath(type);
    if (!filePath || !(await fileExists(filePath))) {
      return json(res, 404, { ok: false, message: "日志不存在" });
    }
    const name = path.basename(filePath);
    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": `attachment; filename="${name}"`,
      "Cache-Control": "no-store",
    });
    createReadStream(filePath).pipe(res);
    return;
  }

  return json(res, 404, { ok: false, message: "API not found" });
}


function createServer() {
  return http.createServer(async (req, res) => {
    res.__req = req;
    try {
      const url = new URL(req.url || "/", `http://${config.managerHost}:${config.managerPort}`);

      // 仅允许本机访问（桌面控制台专用）。即使云端隧道仍保留 manage 路由，
      // 非本机 Host 的请求也会被拒绝，不再提供任何网页端/令牌。
      const host = String(req.headers.host || "").toLowerCase();
      const localHosts = new Set([
        `${config.managerHost}:${config.managerPort}`,
        `localhost:${config.managerPort}`,
        `127.0.0.1:${config.managerPort}`,
        `[::1]:${config.managerPort}`,
      ]);
      if (!localHosts.has(host)) {
        return json(res, 403, { ok: false, message: "仅允许本机访问" });
      }

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        });
        return res.end();
      }

      if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
        return json(res, 200, { ok: true, service: "server_manager-api", local: true });
      }

      if (url.pathname.startsWith("/api/")) {
        return handleApi(req, res, url);
      }

      return json(res, 404, { ok: false, message: "Not found" });
    } catch (error) {
      await managerLogLine(`请求处理错误: ${error.stack || error.message}`);
      if (!res.headersSent) {
        json(res, 500, { ok: false, message: error.message || String(error) });
      }
    }
  });
}

async function main() {
  if (cli.help) {
    console.log(`Usage: node work/server_manager.mjs [--autostart|--no-autostart]`);
    process.exit(0);
  }

  await loadConfig();
  await ensureLogsDir();

  if (await portOpen(config.managerHost, config.managerPort)) {
    console.error(
      `管理端口 ${config.managerPort} 已被占用，请确认桌面控制台（探域服务控制台.exe）正在运行`,
    );
    process.exit(0);
  }

  await writePidFile(managerPidPath, process.pid);
  await managerLogLine(`服务控制台启动 PID=${process.pid}`);

  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.managerPort, config.managerHost, resolve);
  });

  const managerUrl = `http://${config.managerHost}:${config.managerPort}/`;
  await managerLogLine(`管理 API 已就绪: ${managerUrl}（仅本机访问，桌面控制台专用）`);
  console.log(`探域服务管理 API: ${managerUrl}（仅本机访问）`);
  console.log(`业务脚本: ${appScript}`);
  console.log(`日志目录: ${logsDir}`);

  if (config.autostart) {
    if (await readStopFlag()) {
      await managerLogLine("检测到上次手动停止标志，跳过自动启动（可在控制台点击「启动」恢复）");
    } else {
      const result = await startApp();
      await managerLogLine(`autostart: ${result.message}`);
    }
  }

  watchdogTimer = setInterval(async () => {
    try {
      await watchdogTick();
    } catch (error) {
      await managerLogLine(`[watchdog] 异常：${error.stack || error.message || error}`);
    }
  }, 10000);
  if (watchdogTimer.unref) watchdogTimer.unref();

  const shutdown = async (signal) => {
    if (watchdogTimer) clearInterval(watchdogTimer);
    await managerLogLine(`收到 ${signal}，关闭管理端（业务服务保持运行）`);
    await removePidFile(managerPidPath);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch(async (error) => {
  console.error(error);
  try {
    await appendFile(managerLog, `[${nowIso()}] FATAL ${error.stack || error}\n`);
  } catch {
    /* ignore */
  }
  process.exit(1);
});
