# -*- coding: utf-8 -*-
"""
探域知识库 · 服务控制台（Windows 桌面程序 · 唯一总控入口）— 重构版
=====================================================================
架构：所有网络请求在后台线程执行，主线程只负责渲染，界面永不卡死。
- 只读任务（状态 / 日志 / 入口探测）与操作任务（启停 / 重启）分两个线程，互不阻塞
- 本地 + 云端双入口（总控 / 工作台），带实时可达性状态点
- 日志增量流式拉取（/api/logs/tail）
- 隧道一键检测 / 一键重启
- 操作记录时间线

打包：python server-console/build_exe.py
"""

from __future__ import annotations

import json
import os
import queue
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
import webbrowser
from datetime import datetime
from pathlib import Path

import tkinter as tk
from tkinter import messagebox, ttk

APP_TITLE = "探域服务控制台"
APP_HOST = "127.0.0.1"
APP_PORT = 8787
MANAGER_HOST = "127.0.0.1"
MANAGER_PORT = 9888
MANAGER_URL = f"http://{MANAGER_HOST}:{MANAGER_PORT}"
PUBLIC_APP_URL = "https://www.smartphrase.xyz/"

STATUS_INTERVAL_MS = 3000
LOG_POLL_MS = 3000
LINK_POLL_MS = 15000
ACTION_TIMEOUT = 150.0
API_TIMEOUT = 8.0

SERVICE_META = [
    ("app", "业务服务", "8787"),
    ("mysql", "MySQL 数据库", "3306"),
    ("cloudflared", "Cloudflare 隧道", "-"),
]

# key, 名称, 地址, 是否可点击（本地/云端总控仅保留状态显示，不提供网页入口）
LINK_META = [
    ("local_manager", "本地总控", f"http://{MANAGER_HOST}:{MANAGER_PORT}/", False),
    ("local_app", "本地工作台", f"http://{APP_HOST}:{APP_PORT}/", True),
    ("cloud_app", "云端工作台", PUBLIC_APP_URL, True),
]


def now_text() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def now_hm() -> str:
    return datetime.now().strftime("%H:%M:%S")


def port_open(host: str, port: int, timeout: float = 0.4) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def which_node() -> str | None:
    from shutil import which

    return which("node")


def app_base_dir() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys.executable).resolve().parent
    return Path(__file__).resolve().parent


def find_project_root() -> Path:
    candidates = []
    base = app_base_dir()
    candidates.extend([base, base.parent, Path.cwd(), Path.cwd().parent])
    for p in list(candidates):
        candidates.append(p.parent)
        candidates.append(p.parent.parent)
    seen = set()
    for root in candidates:
        try:
            root = root.resolve()
        except Exception:
            continue
        if root in seen:
            continue
        seen.add(root)
        if (root / "work" / "server_manager.mjs").is_file():
            return root
    raise FileNotFoundError(
        "找不到项目根目录（缺少 work/server_manager.mjs）。\n"
        "请把本程序放在项目根目录，或 server-console 目录旁。"
    )


def api_json(project_root: Path, method: str, path: str, body: dict | None = None, timeout: float = API_TIMEOUT):
    url = MANAGER_URL + path
    headers = {}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace")
            try:
                return resp.status, json.loads(raw)
            except Exception:
                return resp.status, {"raw": raw}
    except urllib.error.HTTPError as exc:
        raw = exc.read().decode("utf-8", errors="replace")
        try:
            return exc.code, json.loads(raw)
        except Exception:
            return exc.code, {"raw": raw, "error": str(exc)}
    except Exception as exc:
        return 0, {"error": str(exc)}


def manager_running() -> bool:
    return port_open(MANAGER_HOST, MANAGER_PORT, timeout=0.3)


def ensure_manager(project_root: Path) -> tuple[bool, str]:
    """确保 9888 管理服务在运行；未运行则后台拉起（不阻塞 UI）。"""
    if manager_running():
        return True, "总控已在运行"
    node = which_node()
    if not node:
        return False, "未找到 node，请先安装 Node.js 22+ 并加入 PATH"
    script = project_root / "work" / "server_manager.mjs"
    if not script.is_file():
        return False, f"找不到总控脚本：{script}"
    log_dir = project_root / "work" / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    out_f = (log_dir / "server_manager.launch.out.log").open("a", encoding="utf-8", errors="replace")
    err_f = (log_dir / "server_manager.launch.err.log").open("a", encoding="utf-8", errors="replace")
    stamp = f"\n===== launch by desktop console {now_text()} =====\n"
    out_f.write(stamp)
    out_f.flush()
    err_f.write(stamp)
    err_f.flush()
    creation = 0
    if os.name == "nt":
        creation = subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP  # type: ignore[attr-defined]
    try:
        subprocess.Popen(
            [node, str(script), "--autostart"],
            cwd=str(project_root),
            stdin=subprocess.DEVNULL,
            stdout=out_f,
            stderr=err_f,
            creationflags=creation,
            close_fds=False,
        )
    except Exception as exc:
        return False, f"启动总控失败：{exc}"
    deadline = time.time() + 10
    while time.time() < deadline:
        if manager_running():
            return True, "总控已自动启动"
        time.sleep(0.4)
    return False, "总控启动后未就绪，请查看 work/logs/server_manager.launch.err.log"


def fetch_overview(project_root: Path) -> tuple[dict, str]:
    status, body = api_json(project_root, "GET", "/api/overview", timeout=API_TIMEOUT)
    if status != 200 or not body.get("ok"):
        return {}, body.get("message") or f"总控接口异常（HTTP {status}）"
    return body.get("services") or {}, ""


def fetch_link_status(project_root: Path) -> tuple[dict, str]:
    status, body = api_json(project_root, "GET", "/api/link/status", timeout=12.0)
    if status != 200 or not body.get("ok"):
        return {}, body.get("message") or f"入口探测接口异常（HTTP {status}）"
    return body.get("links") or {}, ""


def fetch_logs_tail(project_root: Path, which: str, offset: int) -> tuple[str, int]:
    safe_offset = max(0, int(offset) - 8)
    status, body = api_json(
        project_root, "GET", f"/api/logs/tail?type={which}&offset={safe_offset}", timeout=API_TIMEOUT
    )
    if status == 200 and body.get("ok"):
        text = str(body.get("text") or "")
        size = int(body.get("size") or 0)
        if safe_offset > 0:
            nl = text.find("\n")
            if nl >= 0:
                text = text[nl + 1 :]
        return text, size
    return "", int(offset)


def clear_logs(project_root: Path, which: str) -> bool:
    status, body = api_json(project_root, "POST", "/api/logs/clear", {"type": which}, timeout=API_TIMEOUT)
    return status == 200 and bool(body.get("ok"))


def service_action(project_root: Path, name: str, action: str) -> tuple[bool, str, bool]:
    status, body = api_json(project_root, "POST", f"/api/service/{name}/{action}", timeout=ACTION_TIMEOUT)
    if status in (200, 201) and body.get("ok"):
        return True, body.get("message") or "操作成功", False
    if status == 202 and body.get("pending"):
        return True, body.get("message") or "操作已提交", True
    return False, body.get("message") or f"操作失败（HTTP {status}）", False


def poll_service_task(project_root: Path, name: str, timeout: float = 180.0) -> tuple[bool, str]:
    """轮询后台服务任务（隧道/MySQL 重启），直到完成或超时。"""
    deadline = time.time() + timeout
    last_detail = "任务执行中…"
    while time.time() < deadline:
        time.sleep(3)
        status, body = api_json(project_root, "GET", f"/api/service/{name}/task", timeout=API_TIMEOUT)
        task = (body or {}).get("task") or {}
        tstatus = task.get("status")
        detail = task.get("detail") or last_detail
        if tstatus == "done":
            result = task.get("result") or {}
            ok = bool(result.get("ok", True))
            return ok, detail or result.get("message") or "操作完成"
        if tstatus == "error":
            return False, detail or "任务执行失败"
        if tstatus in ("pending", "running", None):
            last_detail = detail
    return False, f"任务等待超时（{timeout}秒），请稍后在控制台查看结果"


def link_ok(link: dict | None) -> bool:
    """HTTP 能响应（含 401 鉴权）即视为可达。"""
    if not link:
        return False
    if not link.get("ok"):
        return False
    try:
        status = int(link.get("status") or 500)
    except Exception:
        return False
    return status < 500


class ApiWorker:
    """后台双线程：只读任务与操作任务分离，互不阻塞。"""

    def __init__(self, project_root: Path):
        self.root = project_root
        self._read_q: queue.Queue = queue.Queue()
        self._action_q: queue.Queue = queue.Queue()
        self._result_q: queue.Queue = queue.Queue()
        self._running = True
        threading.Thread(target=self._read_loop, daemon=True, name="console-read").start()
        threading.Thread(target=self._action_loop, daemon=True, name="console-action").start()

    def stop(self) -> None:
        self._running = False

    # ---------- 提交任务 ----------
    def ask_overview(self) -> None:
        self._read_q.put(("overview", None))

    def ask_link_status(self) -> None:
        self._read_q.put(("link_status", None))

    def ask_logs(self, which: str, offset: int) -> None:
        self._read_q.put(("logs", (which, int(offset))))

    def ask_action(self, name: str, action: str) -> None:
        self._action_q.put(("action", (name, action)))

    def ask_ensure(self) -> None:
        self._action_q.put(("ensure", None))

    def ask_clear_logs(self, which: str) -> None:
        self._action_q.put(("clear_logs", which))

    def results(self) -> list:
        out = []
        while True:
            try:
                out.append(self._result_q.get_nowait())
            except queue.Empty:
                break
        return out

    # ---------- 只读线程 ----------
    def _read_loop(self) -> None:
        while self._running:
            try:
                kind, arg = self._read_q.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                if kind == "overview":
                    services, err = fetch_overview(self.root)
                    self._result_q.put(("overview", services, err))
                elif kind == "link_status":
                    links, err = fetch_link_status(self.root)
                    self._result_q.put(("link_status", links, err))
                elif kind == "logs":
                    which, offset = arg
                    text, size = fetch_logs_tail(self.root, which, offset)
                    self._result_q.put(("logs", which, offset, text, size))
            except Exception as exc:
                self._result_q.put(("read_error", kind, str(exc)))

    # ---------- 操作线程 ----------
    def _action_loop(self) -> None:
        while self._running:
            try:
                kind, arg = self._action_q.get(timeout=0.5)
            except queue.Empty:
                continue
            try:
                if kind == "action":
                    name, action = arg
                    ok, msg, pending = service_action(self.root, name, action)
                    if pending:
                        self._result_q.put(("action_pending", name, action, msg))
                        ok, msg = poll_service_task(self.root, name)
                        self._result_q.put(("action", name, action, ok, msg))
                    else:
                        self._result_q.put(("action", name, action, ok, msg))
                elif kind == "ensure":
                    ok, msg = ensure_manager(self.root)
                    self._result_q.put(("ensure", ok, msg))
                elif kind == "clear_logs":
                    ok = clear_logs(self.root, arg)
                    self._result_q.put(("clear_logs", arg, ok))
            except Exception as exc:
                self._result_q.put(("action_error", str(exc)))


class ConsoleApp(tk.Tk):
    def __init__(self, client_root: Path):
        super().__init__()
        self.project_root = client_root
        self.worker = ApiWorker(client_root)

        self.title(APP_TITLE)
        self.geometry("980x700")
        self.minsize(820, 580)
        self.configure(bg="#0b1220")

        self._links: dict = {}
        self._services: dict = {}
        self._log_offsets = {"manager": 0, "out": 0, "err": 0}
        self._log_busy = set()
        self._busy = False
        self._diag_pending = False
        self._last_link_time = 0.0

        self._build_style()
        self._build_ui()
        self.protocol("WM_DELETE_WINDOW", self._on_close)

        self.after(120, self._poll_results)
        self.after(200, self._boot)
        self._refresh_status()
        self._refresh_link()
        self._refresh_logs()

    # ================= 样式 =================
    def _build_style(self) -> None:
        style = ttk.Style(self)
        try:
            style.theme_use("clam")
        except Exception:
            pass
        bg = "#0b1220"
        panel = "#121a2b"
        text = "#e7eefc"
        muted = "#8fa3c4"
        accent = "#4c8dff"
        border = "#243049"
        style.configure(".", background=bg, foreground=text, fieldbackground=panel)
        style.configure("TFrame", background=bg)
        style.configure("Card.TFrame", background=panel)
        style.configure("TLabel", background=bg, foreground=text, font=("Segoe UI", 10))
        style.configure("Card.TLabel", background=panel, foreground=text, font=("Segoe UI", 10))
        style.configure("Muted.TLabel", background=panel, foreground=muted, font=("Segoe UI", 9))
        style.configure("Title.TLabel", background=bg, foreground=text, font=("Segoe UI", 16, "bold"))
        style.configure("Link.TButton", font=("Segoe UI", 9, "bold"), padding=(8, 4))
        style.configure("TButton", font=("Segoe UI", 10), padding=(10, 6))
        style.configure("Small.TButton", font=("Segoe UI", 9), padding=(6, 3))
        style.configure("TNotebook", background=bg, borderwidth=0)
        style.configure("TNotebook.Tab", background=panel, foreground=text, padding=(12, 6))
        style.map("TNotebook.Tab", background=[("selected", accent)])
        self._colors = {
            "bg": bg,
            "panel": panel,
            "text": text,
            "muted": muted,
            "accent": accent,
            "border": border,
            "green": "#3dd68c",
            "red": "#ff6b7a",
            "amber": "#f5c542",
        }

    # ================= UI =================
    def _build_ui(self) -> None:
        pad = {"padx": 16, "pady": 8}

        # 顶栏
        header = ttk.Frame(self)
        header.pack(fill="x", **pad)
        ttk.Label(header, text="探域知识库 · 服务控制台", style="Title.TLabel").pack(side="left")
        self.lbl_header_status = ttk.Label(header, text="检测中…", style="TLabel")
        self.lbl_header_status.pack(side="right")

        # 入口区（本地 / 云端双入口）
        link_card = tk.Frame(self, bg=self._colors["panel"], highlightbackground=self._colors["border"], highlightthickness=1)
        link_card.pack(fill="x", padx=16, pady=(0, 8))
        link_inner = ttk.Frame(link_card, style="Card.TFrame")
        link_inner.pack(fill="x", padx=14, pady=10)
        ttk.Label(link_inner, text="入口与状态（本地 / 云端）", style="Muted.TLabel").pack(side="left", padx=(0, 12))
        self.link_rows: dict[str, dict] = {}
        for idx, (key, label, _url, need_token) in enumerate(LINK_META):
            clickable = key in ("local_app", "cloud_app")
            group = ttk.Frame(link_inner, style="Card.TFrame")
            group.pack(side="left", padx=(0, 8))
            dot = tk.Canvas(group, width=14, height=14, bg=self._colors["panel"], highlightthickness=0)
            dot.pack(side="left", padx=(0, 4))
            dot_id = dot.create_oval(2, 2, 12, 12, fill=self._colors["amber"], outline="")
            if clickable:
                btn = ttk.Button(
                    group,
                    text=label,
                    style="Link.TButton",
                    command=lambda k=key: self._open_link(k),
                )
                btn.pack(side="left")
            else:
                btn = None
                ttk.Label(group, text=label, style="Muted.TLabel").pack(side="left")
            self.link_rows[key] = {"dot": dot, "dot_id": dot_id, "btn": btn}

        # 服务卡片
        svc_card = tk.Frame(self, bg=self._colors["panel"], highlightbackground=self._colors["border"], highlightthickness=1)
        svc_card.pack(fill="x", padx=16, pady=(0, 8))
        svc_inner = ttk.Frame(svc_card, style="Card.TFrame")
        svc_inner.pack(fill="x", padx=14, pady=10)
        ttk.Label(svc_inner, text="服务", style="Muted.TLabel").pack(anchor="w")
        self.service_rows: dict[str, dict] = {}
        for idx, (name, label, port) in enumerate(SERVICE_META):
            row = ttk.Frame(svc_inner, style="Card.TFrame")
            row.pack(fill="x", pady=(6, 0))
            dot = tk.Canvas(row, width=14, height=14, bg=self._colors["panel"], highlightthickness=0)
            dot.pack(side="left", padx=(0, 8))
            dot_id = dot.create_oval(2, 2, 12, 12, fill=self._colors["amber"], outline="")
            ttk.Label(row, text=label, style="Card.TLabel", width=18).pack(side="left")
            info = ttk.Label(row, text="检测中…", style="Muted.TLabel")
            info.pack(side="left", padx=(4, 0))
            btns = ttk.Frame(row, style="Card.TFrame")
            btns.pack(side="right")
            action_btns = {}
            for act, text in (("start", "启动"), ("stop", "停止"), ("restart", "重启")):
                b = ttk.Button(
                    btns,
                    text=text,
                    style="Small.TButton",
                    command=lambda n=name, a=act: self._on_action(n, a),
                )
                b.pack(side="left", padx=3)
                action_btns[act] = b
            self.service_rows[name] = {"dot": dot, "dot_id": dot_id, "info": info, "btns": action_btns}

        # 隧道诊断条
        diag = ttk.Frame(self)
        diag.pack(fill="x", padx=16, pady=(0, 8))
        ttk.Button(diag, text="检测隧道", style="Small.TButton", command=self._tunnel_diag).pack(side="left")
        ttk.Button(diag, text="重启隧道服务", style="Small.TButton", command=lambda: self._on_action("cloudflared", "restart")).pack(side="left", padx=6)
        self.lbl_diag = ttk.Label(diag, text="点击「检测隧道」查看本地/云端连通情况", style="TLabel")
        self.lbl_diag.pack(side="left", padx=10)

        self.lbl_busy = ttk.Label(self, text="", style="TLabel")
        self.lbl_busy.pack(fill="x", padx=16)

        # 操作记录
        op_card = tk.Frame(self, bg=self._colors["panel"], highlightbackground=self._colors["border"], highlightthickness=1)
        op_card.pack(fill="x", padx=16, pady=(0, 8))
        op_inner = ttk.Frame(op_card, style="Card.TFrame")
        op_inner.pack(fill="x", padx=14, pady=8)
        ttk.Label(op_inner, text="操作记录", style="Muted.TLabel").pack(anchor="w")
        self.txt_ops = tk.Text(
            op_inner,
            height=3,
            bg="#0a0f1a",
            fg="#cfe0f5",
            relief="flat",
            font=("Consolas", 9),
            state="disabled",
        )
        self.txt_ops.pack(fill="x", pady=(4, 0))

        # 日志
        nb = ttk.Notebook(self)
        nb.pack(fill="both", expand=True, padx=16, pady=(0, 10))
        self.nb = nb
        log_frame = ttk.Frame(nb, style="TFrame")
        nb.add(log_frame, text="日志")
        log_bar = ttk.Frame(log_frame, style="TFrame")
        log_bar.pack(fill="x", padx=8, pady=6)
        self._log_which = tk.StringVar(value="manager")
        for key, text in (("manager", "总控日志"), ("out", "业务 stdout"), ("err", "业务 stderr")):
            ttk.Radiobutton(
                log_bar,
                text=text,
                value=key,
                variable=self._log_which,
                command=self._switch_log,
            ).pack(side="left", padx=4)
        self._auto_scroll = tk.BooleanVar(value=True)
        ttk.Checkbutton(log_bar, text="自动滚动", variable=self._auto_scroll).pack(side="left", padx=8)
        ttk.Button(log_bar, text="清空", style="Small.TButton", command=self._clear_log_now).pack(side="right", padx=4)
        ttk.Button(log_bar, text="打开日志目录", style="Small.TButton", command=self._open_logs_dir).pack(side="right", padx=4)

        self.txt_log = tk.Text(
            log_frame,
            bg="#0a0f1a",
            fg="#cfe0f5",
            insertbackground="#cfe0f5",
            relief="flat",
            font=("Consolas", 9),
            wrap="none",
            state="disabled",
        )
        sb = ttk.Scrollbar(log_frame, command=self.txt_log.yview)
        self.txt_log.configure(yscrollcommand=sb.set)
        self.txt_log.pack(side="left", fill="both", expand=True, padx=(8, 0), pady=(0, 8))
        sb.pack(side="right", fill="y", padx=(0, 8), pady=(0, 8))

    # ================= 基础工具 =================
    def _set_dot(self, row: dict, color: str) -> None:
        row["dot"].itemconfigure(row["dot_id"], fill=color)

    def _append_op(self, text: str) -> None:
        self.txt_ops.configure(state="normal")
        self.txt_ops.insert("end", f"[{now_hm()}] {text}\n")
        # 只保留最近 15 行
        lines = int(self.txt_ops.index("end-1c").split(".")[0])
        if lines > 15:
            self.txt_ops.delete("1.0", f"{lines - 15}.0")
        self.txt_ops.configure(state="disabled")

    def _check_cloud_proxy(self, url: str) -> tuple[bool, str, bool]:
        """检测系统代理是否开启，以及云端是否可直连。"""
        proxy_on = False
        proxy_srv = ""
        if os.name == "nt":
            try:
                import winreg
                with winreg.OpenKey(
                    winreg.HKEY_CURRENT_USER,
                    r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
                ) as key:
                    proxy_on = bool(winreg.QueryValueEx(key, "ProxyEnable")[0])
                    try:
                        proxy_srv = str(winreg.QueryValueEx(key, "ProxyServer")[0] or "")
                    except OSError:
                        proxy_srv = ""
            except Exception:
                pass
        direct_ok = False
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with opener.open(urllib.request.Request(url, method="GET"), timeout=6) as resp:
                direct_ok = int(resp.status) < 500
        except Exception:
            direct_ok = False
        return proxy_on, proxy_srv, direct_ok

    def _open_link(self, key: str) -> None:
        meta = next((m for m in LINK_META if m[0] == key), None)
        if not meta:
            return
        url = meta[2]
        link = self._links.get(key)
        if link and not link_ok(link):
            detail = link.get("error") or f"HTTP {link.get('status')}"
            if not messagebox.askyesno(APP_TITLE, f"{meta[1]} 当前不可达（{detail}）。\n仍然打开？"):
                return
        if key.startswith("cloud_"):
            proxy_on, proxy_srv, direct_ok = self._check_cloud_proxy(url)
            if proxy_on and direct_ok:
                tip = (
                    f"检测到系统代理已开启（{proxy_srv or '未知'}），但云端直连正常。\n"
                    "浏览器走代理时可能无法打开 smartphrase.xyz（TLS 握手失败）。\n\n"
                    "建议：在代理工具（如 Clash Verge）中添加直连规则：\n"
                    "DOMAIN-SUFFIX,smartphrase.xyz,DIRECT\n\n仍然打开浏览器？"
                )
                if not messagebox.askyesno(APP_TITLE, tip):
                    return
        webbrowser.open(url)

    # ================= 状态刷新（后台线程） =================
    def _refresh_status(self) -> None:
        self.worker.ask_overview()
        self.after(STATUS_INTERVAL_MS, self._refresh_status)

    def _refresh_link(self) -> None:
        self.worker.ask_link_status()
        self.after(LINK_POLL_MS, self._refresh_link)

    def _refresh_logs(self) -> None:
        which = self._log_which.get()
        if which not in self._log_busy:
            self._log_busy.add(which)
            self.worker.ask_logs(which, self._log_offsets[which])
        self.after(LOG_POLL_MS, self._refresh_logs)

    def _switch_log(self) -> None:
        self.txt_log.configure(state="normal")
        self.txt_log.delete("1.0", "end")
        self.txt_log.configure(state="disabled")
        which = self._log_which.get()
        self._log_offsets[which] = 0
        if which not in self._log_busy:
            self._log_busy.add(which)
            self.worker.ask_logs(which, 0)

    # ================= 操作 =================
    def _set_busy(self, busy: bool, text: str) -> None:
        self._busy = busy
        self.lbl_busy.configure(text=text)
        for row in self.service_rows.values():
            for btn in row["btns"].values():
                if busy:
                    btn.state(["disabled"])
                else:
                    btn.state(["!disabled"])

    def _on_action(self, name: str, action: str) -> None:
        if self._busy:
            return
        names = {"app": "业务服务", "mysql": "MySQL", "cloudflared": "隧道"}
        labels = {"start": "启动", "stop": "停止", "restart": "重启"}
        self._set_busy(True, f"{names.get(name, name)} {labels.get(action, action)}中，请稍候…")
        self._append_op(f"{names.get(name, name)} {labels.get(action, action)} → 请求中…")
        self.worker.ask_action(name, action)

    def _tunnel_diag(self) -> None:
        self._diag_pending = True
        self.lbl_diag.configure(text="正在检测隧道与云端连通性…")
        self.worker.ask_overview()
        self.worker.ask_link_status()

    def _compose_diag(self) -> None:
        self._diag_pending = False
        cf = self._services.get("cloudflared") or {}
        state = str(cf.get("state") or "UNKNOWN")
        pid = cf.get("pid")
        cloud_app = self._links.get("cloud_app")
        app_ok = link_ok(cloud_app)
        app_ms = cloud_app.get("ms") if cloud_app else None
        parts = [f"隧道服务: {state}" + (f" (PID {pid})" if pid else "")]
        parts.append("云端工作台: " + ("可达" if app_ok else "不可达") + (f" ({app_ms}ms)" if app_ms is not None else ""))
        if state == "RUNNING" and app_ok:
            parts.append("结论: 隧道正常，云端工作台可用")
        elif state == "RUNNING":
            parts.append("结论: 服务在运行但云端不可达，请检查 Cloudflare 隧道连接")
        else:
            parts.append("结论: 隧道服务未运行，可点击「重启隧道服务」")
        msg = " | ".join(parts)
        self.lbl_diag.configure(text=msg)
        self._append_op("检测隧道: " + msg)

    def _clear_log_now(self) -> None:
        which = self._log_which.get()
        self.worker.ask_clear_logs(which)

    # ================= 结果轮询（主线程） =================
    def _poll_results(self) -> None:
        for item in self.worker.results():
            kind = item[0]
            try:
                if kind == "overview":
                    services, err = item[1], item[2]
                    self._services = services or {}
                    self._apply_overview(services or {}, err)
                elif kind == "link_status":
                    links, err = item[1], item[2]
                    self._links = links or {}
                    self._apply_links(links or {}, err)
                    if self._diag_pending:
                        self._compose_diag()
                elif kind == "logs":
                    which, offset, text, size = item[1], item[2], item[3], item[4]
                    self._log_busy.discard(which)
                    self._apply_logs(which, offset, text, size)
                elif kind == "read_error":
                    self._log_busy.discard(item[1]) if item[1] == "logs" else None
                    self.lbl_busy.configure(text=f"刷新失败：{item[2]}")
                elif kind == "action_pending":
                    name, action, msg = item[1], item[2], item[3]
                    names = {"app": "业务服务", "mysql": "MySQL", "cloudflared": "隧道"}
                    labels = {"start": "启动", "stop": "停止", "restart": "重启"}
                    self.lbl_busy.configure(text=msg)
                    self._append_op(f"{names.get(name, name)} {labels.get(action, action)} → 已提交，后台执行中…")
                elif kind == "action":
                    name, action, ok, msg = item[1], item[2], item[3], item[4]
                    names = {"app": "业务服务", "mysql": "MySQL", "cloudflared": "隧道"}
                    labels = {"start": "启动", "stop": "停止", "restart": "重启"}
                    self._set_busy(False, msg)
                    if not ok:
                        messagebox.showerror(APP_TITLE, msg)
                    self._append_op(f"{names.get(name, name)} {labels.get(action, action)} → {msg}")
                    self.worker.ask_overview()
                    self.worker.ask_link_status()
                elif kind == "ensure":
                    ok, msg = item[1], item[2]
                    self.lbl_busy.configure(text=msg)
                    if ok:
                        self.worker.ask_overview()
                        self.worker.ask_link_status()
                elif kind == "clear_logs":
                    which, ok = item[1], item[2]
                    if ok:
                        self._log_offsets[which] = 0
                        self.txt_log.configure(state="normal")
                        self.txt_log.delete("1.0", "end")
                        self.txt_log.configure(state="disabled")
                        self._append_op(f"日志已清空（{which}）")
                elif kind == "action_error":
                    self._set_busy(False, f"操作异常：{item[1]}")
            except Exception as exc:
                self.lbl_busy.configure(text=f"渲染异常：{exc}")
        self.after(150, self._poll_results)

    # ================= 渲染 =================
    def _apply_overview(self, services: dict, err: str) -> None:
        if err:
            self.lbl_header_status.configure(text="总控异常", foreground=self._colors["red"])
            self.lbl_busy.configure(text=err)
            for name, _, _ in SERVICE_META:
                row = self.service_rows.get(name)
                if row:
                    self._set_dot(row, self._colors["amber"])
                    row["info"].configure(text=err)
            return
        self.lbl_header_status.configure(text=f"总控运行中 · {now_hm()}", foreground=self._colors["green"])
        for name, _, _ in SERVICE_META:
            self._apply_service(name, services.get(name))

    def _apply_service(self, name: str, state: dict | None) -> None:
        row = self.service_rows.get(name)
        if not row:
            return
        if state is None:
            self._set_dot(row, self._colors["amber"])
            row["info"].configure(text="未知")
            return
        running = bool(state.get("running"))
        state_text = str(state.get("state") or ("RUNNING" if running else "STOPPED"))
        pid = state.get("pid")
        port = state.get("port")
        port_ok = state.get("portOpen")
        if port_ok is None:
            port_ok = state.get("listening")
        parts = [state_text]
        if pid:
            parts.append(f"PID {pid}")
        if port:
            parts.append(f"端口 {port}" + (" ✓" if port_ok else " ✗"))
        self._set_dot(row, self._colors["green"] if running else self._colors["red"])
        row["info"].configure(text="  ".join(parts))

    def _apply_links(self, links: dict, err: str) -> None:
        if err:
            return
        for key, row in self.link_rows.items():
            link = links.get(key)
            if not link:
                self._set_dot(row, self._colors["amber"])
                continue
            if link_ok(link):
                self._set_dot(row, self._colors["green"])
            else:
                self._set_dot(row, self._colors["red"])

    def _apply_logs(self, which: str, offset: int, text: str, size: int) -> None:
        if which != self._log_which.get():
            self._log_offsets[which] = size
            return
        self._log_offsets[which] = size
        if text:
            self.txt_log.configure(state="normal")
            if offset == 0:
                self.txt_log.delete("1.0", "end")
            self.txt_log.insert("end", text)
            if not text.endswith("\n"):
                self.txt_log.insert("end", "\n")
            self.txt_log.configure(state="disabled")
            if self._auto_scroll.get():
                self.txt_log.see("end")

    # ================= 其他 =================
    def _boot(self) -> None:
        if not manager_running():
            self.lbl_busy.configure(text="服务总控未运行，正在自动拉起…")
            self._append_op("总控未运行，自动拉起中…")
            self.worker.ask_ensure()
        else:
            self.worker.ask_overview()
            self.worker.ask_link_status()

    def _open_logs_dir(self) -> None:
        log_dir = self.project_root / "work" / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        if os.name == "nt":
            os.startfile(str(log_dir))  # type: ignore[attr-defined]
        else:
            webbrowser.open(log_dir.as_uri())

    def _on_close(self) -> None:
        self.worker.stop()
        self.destroy()


def acquire_single_instance_lock():
    lock_port = 19887
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", lock_port))
        sock.listen(1)
        return sock
    except OSError:
        sock.close()
        return None


def main() -> int:
    try:
        project_root = find_project_root()
    except FileNotFoundError as exc:
        root = tk.Tk()
        root.withdraw()
        messagebox.showerror(APP_TITLE, str(exc))
        root.destroy()
        return 1

    if os.name == "nt":
        try:
            import ctypes
            if not ctypes.windll.shell32.IsUserAnAdmin():
                root = tk.Tk()
                root.withdraw()
                if messagebox.askyesno(
                    APP_TITLE,
                    "当前未以管理员身份运行。\n\n"
                    "管理服务（隧道 / MySQL 启停与重启）需要管理员权限，"
                    "否则操作会失败（HTTP 0）。\n\n"
                    "是否以管理员身份重新启动控制台？",
                ):
                    args = " ".join(f'\"{a}\"' for a in sys.argv)
                    ctypes.windll.shell32.ShellExecuteW(None, "runas", sys.executable, args, None, 1)
                    root.destroy()
                    return 0
                root.destroy()
        except Exception:
            pass

    lock = acquire_single_instance_lock()
    if lock is None:
        root = tk.Tk()
        root.withdraw()
        messagebox.showinfo(APP_TITLE, "服务控制台已在运行。")
        root.destroy()
        return 0

    app = ConsoleApp(project_root)
    app._instance_lock = lock  # type: ignore[attr-defined]
    app.mainloop()
    try:
        lock.close()
    except Exception:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
