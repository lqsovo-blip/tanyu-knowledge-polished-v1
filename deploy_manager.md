#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
探域知识库工作台部署控制器

运行：
  python deploy_manager.py

这个脚本负责：
1. 本地开启/关闭/重启/检测网站。
2. 打包项目并通过 SSH 部署到 Linux 服务器。
3. 绑定域名到 Nginx。
4. 启用/禁用公网访问。
5. 查看服务器运行日志。
"""

from __future__ import annotations

import getpass
import json
import os
import platform
import shutil
import shlex
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
import zipfile
from datetime import datetime
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
except Exception:
    pass


ROOT = Path(__file__).resolve().parent
WORK_DIR = ROOT / "work"
OUTPUTS_DIR = ROOT / "outputs"
SERVER_SCRIPT = WORK_DIR / "tanyu_polish_server.mjs"
BUILD_SCRIPT = WORK_DIR / "build_platform_qa_web.mjs"
HTML_FILE = OUTPUTS_DIR / "tanyu_knowledge_qa_browser.html"
CONFIG_FILE = ROOT / "deploy_config.json"

SERVICE_NAME = "tanyu-knowledge"
NGINX_SITE_NAME = "tanyu-knowledge.conf"
DEFAULT_PORT = 8787

DEFAULT_CONFIG = {
    "local": {
        "host": "127.0.0.1",
        "port": DEFAULT_PORT,
    },
    "server": {
        "ssh_host": "",
        "ssh_user": "root",
        "ssh_port": 22,
        "remote_dir": "/opt/tanyu-knowledge",
        "app_host": "127.0.0.1",
        "app_port": DEFAULT_PORT,
        "domain": "",
        "https_email": "",
        "public_mode": "domain",  # domain or direct_port
        "disable_mode": "maintenance",  # maintenance or stop_service
    },
}


def say(text: str = "") -> None:
    print(text, flush=True)


def ask(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default not in ("", None) else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or str(default or "")


def ask_int(prompt: str, default: int) -> int:
    while True:
        value = ask(prompt, str(default))
        try:
            return int(value)
        except ValueError:
            say("请输入数字。")


def ask_yes(prompt: str, default: bool = True) -> bool:
    suffix = "Y/n" if default else "y/N"
    value = input(f"{prompt} [{suffix}]: ").strip().lower()
    if not value:
        return default
    return value in {"y", "yes", "1", "true", "是", "好", "确认", "开启"}


def q(value: str) -> str:
    return shlex.quote(str(value))


def command_exists(name: str) -> bool:
    return shutil.which(name) is not None


def run(cmd: list[str], *, cwd: Path = ROOT, input_text: str | None = None, check: bool = True) -> subprocess.CompletedProcess:
    shown = " ".join(q(part) for part in cmd)
    if input_text is not None:
        shown += " <script>"
    say("→ " + shown)
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        input=input_text,
        text=True,
        check=check,
    )


def run_capture(cmd: list[str], *, cwd: Path = ROOT, input_text: str | None = None, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd,
        cwd=str(cwd),
        input=input_text,
        text=True,
        capture_output=True,
        check=check,
    )


def deep_merge(base: dict, extra: dict) -> dict:
    result = json.loads(json.dumps(base, ensure_ascii=False))
    for key, value in (extra or {}).items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = deep_merge(result[key], value)
        else:
            result[key] = value
    return result


def load_config() -> dict:
    if not CONFIG_FILE.exists():
        return json.loads(json.dumps(DEFAULT_CONFIG, ensure_ascii=False))
    try:
        return deep_merge(DEFAULT_CONFIG, json.loads(CONFIG_FILE.read_text(encoding="utf-8")))
    except Exception:
        return json.loads(json.dumps(DEFAULT_CONFIG, ensure_ascii=False))


def save_config(config: dict) -> None:
    CONFIG_FILE.write_text(json.dumps(config, ensure_ascii=False, indent=2), encoding="utf-8")
    say(f"配置已保存：{CONFIG_FILE}")


def ensure_project() -> None:
    missing = [p for p in [WORK_DIR, OUTPUTS_DIR, SERVER_SCRIPT, BUILD_SCRIPT] if not p.exists()]
    if missing:
        raise SystemExit("项目文件不完整，缺少：\n" + "\n".join(str(p) for p in missing))


def node_major(version_text: str) -> int:
    version = version_text.strip().lstrip("v").split(".", 1)[0]
    try:
        return int(version)
    except ValueError:
        return 0


def ensure_local_node() -> None:
    if not command_exists("node"):
        raise SystemExit("本机没有找到 node，请先安装 Node.js 22+。")
    result = run_capture(["node", "--version"])
    version = result.stdout.strip()
    say(f"本机 Node：{version}")
    if node_major(version) < 22:
        raise SystemExit("当前项目使用 node:sqlite，建议安装 Node.js 22+ 后再启动/部署。")


def ensure_ssh_tools() -> None:
    missing = [name for name in ["ssh", "scp"] if not command_exists(name)]
    if missing:
        raise SystemExit("本机缺少 SSH 工具：" + "、".join(missing))


def port_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.8):
            return True
    except OSError:
        return False


def stop_local_port(port: int) -> None:
    if platform.system().lower() == "windows":
        script = (
            "$owners = Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue | "
            "Select-Object -ExpandProperty OwningProcess -Unique; "
            "foreach ($owner in $owners) {{ Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue }}"
        ).format(port=port)
        subprocess.run(["powershell", "-NoProfile", "-Command", script], check=False)
    else:
        subprocess.run(["sh", "-lc", f"(lsof -ti:{port} | xargs -r kill -9) 2>/dev/null || fuser -k {port}/tcp 2>/dev/null || true"], check=False)


def read_url(url: str, limit: int = 32768, timeout: float = 5.0) -> tuple[bool, str]:
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "TanyuDeployManager/1.0"})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            text = response.read(limit).decode("utf-8", "ignore")
            return 200 <= response.status < 300, text
    except urllib.error.HTTPError as error:
        return False, f"HTTP {error.code}: {error.reason}"
    except Exception as error:
        return False, str(error)


def check_web(base_url: str, *, quiet: bool = False) -> bool:
    base_url = base_url.rstrip("/")
    health_ok, health_text = read_url(base_url + "/api/health", limit=65536, timeout=4)
    page_ok, page_text = read_url(base_url + "/", limit=32768, timeout=8)
    health_pass = False
    health_info = health_text
    if health_ok:
        try:
            data = json.loads(health_text)
            health_pass = bool(data.get("ok"))
            health_info = "正常；" + ("已登录" if data.get("authenticated") else "未登录，登录页正常")
        except Exception as error:
            health_info = f"状态接口不是 JSON：{error}"
    page_pass = page_ok and (
        "loginForm" in page_text
        or "qa-data" in page_text
        or "探域知识库话术工作台" in page_text
        or "探域知识库工作台" in page_text
    )
    if not quiet:
        say("")
        say("网页检测结果")
        say(f"- 地址：{base_url}/")
        say(f"- 状态接口：{'正常' if health_pass else '异常'} {health_info}")
        say(f"- 首页 HTML：{'正常' if page_pass else '异常'}")
    return health_pass and page_pass


def build_html() -> None:
    ensure_project()
    ensure_local_node()
    say("开始重建 HTML，数据量较大时可能需要几十秒。")
    run(["node", "--max-old-space-size=4096", str(BUILD_SCRIPT)])
    if not HTML_FILE.exists():
        raise SystemExit("HTML 没有生成成功。")
    say(f"HTML 已生成：{HTML_FILE}")


def local_url(config: dict) -> str:
    local = config["local"]
    return f"http://{local['host']}:{int(local['port'])}"


def start_local(config: dict) -> None:
    ensure_project()
    ensure_local_node()
    local = config["local"]
    host = ask("本地监听地址", str(local.get("host") or "127.0.0.1"))
    port = ask_int("本地端口", int(local.get("port") or DEFAULT_PORT))
    local["host"] = host
    local["port"] = port
    save_config(config)
    if not HTML_FILE.exists() or ask_yes("是否先重建 HTML", False):
        build_html()
    if port_open(host, port):
        if ask_yes(f"{host}:{port} 已被占用，是否停止旧服务并重启", True):
            stop_local_port(port)
            time.sleep(1)
        else:
            say("保留现有服务。")
            return
    env = os.environ.copy()
    env["HOST"] = host
    env["PORT"] = str(port)
    out_log = WORK_DIR / "tanyu_polish_server.out.log"
    err_log = WORK_DIR / "tanyu_polish_server.err.log"
    out = out_log.open("a", encoding="utf-8")
    err = err_log.open("a", encoding="utf-8")
    kwargs: dict[str, object] = {}
    if platform.system().lower() == "windows":
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        kwargs["close_fds"] = False
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(["node", str(SERVER_SCRIPT)], cwd=str(ROOT), env=env, stdout=out, stderr=err, **kwargs)
    url = f"http://{host}:{port}"
    say("正在等待服务启动...")
    for _ in range(25):
        if check_web(url, quiet=True):
            say(f"本地网站已开启：{url}/")
            if ask_yes("是否用浏览器打开", True):
                webbrowser.open(url + "/")
            return
        time.sleep(0.8)
    say("服务已尝试启动，但网页检测未通过，请查看日志：")
    say(str(out_log))
    say(str(err_log))


def stop_local(config: dict) -> None:
    local = config["local"]
    host = str(local.get("host") or "127.0.0.1")
    port = int(local.get("port") or DEFAULT_PORT)
    if not port_open(host, port):
        say(f"本地网站当前已关闭：http://{host}:{port}/")
        return
    if ask_yes(f"确认关闭本地网站 http://{host}:{port}/", True):
        stop_local_port(port)
        time.sleep(1)
    say("已执行关闭命令。")


def restart_local(config: dict) -> None:
    local = config["local"]
    stop_local_port(int(local.get("port") or DEFAULT_PORT))
    time.sleep(1)
    start_local(config)


def local_status(config: dict) -> None:
    url = local_url(config)
    if check_web(url):
        say("结论：本地网站可以正常打开。")
    else:
        say("结论：本地网站当前不可用。")


def collect_server_config(config: dict, *, require_domain: bool = False) -> dict:
    server = config["server"]
    server["ssh_host"] = ask("服务器 IP/域名", str(server.get("ssh_host") or ""))
    if not server["ssh_host"]:
        raise SystemExit("服务器 IP/域名不能为空。")
    server["ssh_user"] = ask("SSH 用户", str(server.get("ssh_user") or "root"))
    server["ssh_port"] = ask_int("SSH 端口", int(server.get("ssh_port") or 22))
    server["remote_dir"] = ask("服务器部署目录", str(server.get("remote_dir") or "/opt/tanyu-knowledge"))
    server["app_port"] = ask_int("服务器应用端口", int(server.get("app_port") or DEFAULT_PORT))
    server["domain"] = ask("绑定域名，暂时没有可留空", str(server.get("domain") or ""))
    if require_domain and not server["domain"]:
        raise SystemExit("这个功能需要先填写域名。")
    if server["domain"]:
        server["public_mode"] = "domain"
        server["app_host"] = ask("应用监听地址，域名部署建议保持 127.0.0.1", str(server.get("app_host") or "127.0.0.1"))
    else:
        server["public_mode"] = "direct_port"
        server["app_host"] = ask("应用监听地址，端口直连建议 0.0.0.0", str(server.get("app_host") or "0.0.0.0"))
    server["disable_mode"] = ask("禁用公网方式：maintenance=维护页，stop_service=停止服务", str(server.get("disable_mode") or "maintenance"))
    if server["domain"]:
        server["https_email"] = ask("HTTPS 证书邮箱，暂时不申请可留空", str(server.get("https_email") or ""))
    save_config(config)
    return server


def ssh_target(server: dict) -> str:
    return f"{server['ssh_user']}@{server['ssh_host']}"


def ssh_cmd(server: dict, remote_script: str) -> subprocess.CompletedProcess:
    return run(["ssh", "-p", str(server["ssh_port"]), ssh_target(server), "bash", "-s"], input_text=remote_script)


def ssh_capture(server: dict, remote_command: str) -> subprocess.CompletedProcess:
    return run_capture(["ssh", "-p", str(server["ssh_port"]), ssh_target(server), remote_command], check=False)


def project_files(lightweight: bool) -> list[Path]:
    files: list[Path] = [
        ROOT / "package.json",
        ROOT / "package-lock.json",
        ROOT / "deploy_config.json",
        ROOT / "tanyu_public_deploy.py",
        SERVER_SCRIPT,
        BUILD_SCRIPT,
        WORK_DIR / "mysql_db.mjs",
        WORK_DIR / "mysql_init.mjs",
        WORK_DIR / "mysql_migrate_existing_data.mjs",
        WORK_DIR / "mysql_rebuild_chunks_from_raw.mjs",
        WORK_DIR / "scrape_tanyu_kb.mjs",
        WORK_DIR / "tanyu_cookie_presets.local.json",
        WORK_DIR / "tanyu_scrape_schedule.local.json",
        WORK_DIR / "tanyu_manual_reconcile.local.json",
        WORK_DIR / "tanyu_realtime_sync.local.json",
        WORK_DIR / "tanyu_users.local.json",
        WORK_DIR / "tanyu_model_config.local.json",
        WORK_DIR / ".model_secret.key",
        WORK_DIR / "tanyu_operation_logs.local.json",
        ROOT / "deploy_manager.py",
        ROOT / "DEPLOY_MANAGER_README.md",
    ]
    if HTML_FILE.exists():
        files.append(HTML_FILE)
    if not lightweight:
        files.extend(OUTPUTS_DIR.glob("*_qa_items.json"))
        files.extend(OUTPUTS_DIR.glob("tanyu_platform_sources.json"))
    return sorted({p for p in files if p.exists() and p.is_file()}, key=lambda p: p.as_posix())


def make_package() -> Path:
    ensure_project()
    if not HTML_FILE.exists() or ask_yes("是否打包前重建 HTML", False):
        build_html()
    lightweight = ask_yes("是否使用轻量部署包（推荐，不上传超大的实时同步数据库/原始抓取文件）", True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    package = OUTPUTS_DIR / f"tanyu_deploy_manager_{stamp}.zip"
    files = project_files(lightweight)
    with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
        for path in files:
            rel = path.relative_to(ROOT).as_posix()
            if rel.endswith(".log") or rel.endswith(".sqlite") or "__pycache__" in rel:
                continue
            zf.write(path, rel)
    say(f"部署包已生成：{package}")
    say(f"文件数：{len(files)}，大小：{package.stat().st_size / 1024 / 1024:.1f} MB")
    return package


def remote_env(server: dict) -> str:
    return "\n".join([
        f"HOST={q(str(server['app_host']))}",
        f"PORT={q(str(server['app_port']))}",
        "",
    ])


def remote_install_script(remote_zip: str, server: dict) -> str:
    remote_dir = str(server["remote_dir"])
    app_port = int(server["app_port"])
    return f"""set -e
REMOTE_DIR={q(remote_dir)}
REMOTE_ZIP={q(remote_zip)}
SERVICE_NAME={q(SERVICE_NAME)}

mkdir -p "$REMOTE_DIR"
if command -v python3 >/dev/null 2>&1; then
  python3 -m zipfile -e "$REMOTE_ZIP" "$REMOTE_DIR"
elif command -v unzip >/dev/null 2>&1; then
  unzip -o "$REMOTE_ZIP" -d "$REMOTE_DIR"
else
  echo "服务器缺少 python3 或 unzip，无法解压部署包。" >&2
  exit 31
fi

cd "$REMOTE_DIR"
if ! command -v node >/dev/null 2>&1; then
  echo "服务器没有 node，请先安装 Node.js 22+。" >&2
  exit 32
fi
NODE_MAJOR="$(node -v | sed 's/^v//' | cut -d. -f1)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "服务器 Node 版本过低：$(node -v)。当前项目建议 Node.js 22+。" >&2
  exit 33
fi

cat > .env <<'EOF'
{remote_env(server).rstrip()}
EOF
chmod 600 .env || true

if [ "$(id -u)" = "0" ] && command -v systemctl >/dev/null 2>&1; then
  cat > "/etc/systemd/system/${{SERVICE_NAME}}.service" <<EOF
[Unit]
Description=Tanyu Knowledge Workspace
After=network.target

[Service]
Type=simple
WorkingDirectory=$REMOTE_DIR
EnvironmentFile=$REMOTE_DIR/.env
ExecStart=/usr/bin/env node work/tanyu_polish_server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable "${{SERVICE_NAME}}.service" >/dev/null
  systemctl restart "${{SERVICE_NAME}}.service"
else
  pkill -f 'work/tanyu_polish_server.mjs' || true
  set -a
  . ./.env
  set +a
  nohup node work/tanyu_polish_server.mjs > work/tanyu_polish_server.out.log 2> work/tanyu_polish_server.err.log < /dev/null &
  echo $! > work/tanyu_polish_server.pid
fi

for i in $(seq 1 30); do
  if command -v curl >/dev/null 2>&1 && curl -fsS "http://127.0.0.1:{app_port}/api/health" >/dev/null; then
    echo "DEPLOY_OK"
    exit 0
  fi
  if command -v wget >/dev/null 2>&1 && wget -q -O- "http://127.0.0.1:{app_port}/api/health" >/dev/null; then
    echo "DEPLOY_OK"
    exit 0
  fi
  sleep 1
done
echo "服务已启动，但服务器本机健康检查未通过。" >&2
exit 34
"""


def deploy_server(config: dict) -> None:
    ensure_project()
    ensure_local_node()
    ensure_ssh_tools()
    server = collect_server_config(config)
    package = make_package()
    remote_zip = f"/tmp/{package.name}"
    run(["scp", "-P", str(server["ssh_port"]), str(package), f"{ssh_target(server)}:{remote_zip}"])
    ssh_cmd(server, remote_install_script(remote_zip, server))
    say("服务器部署完成。")
    if server.get("domain"):
        say(f"下一步建议执行：5. 绑定域名 / 更新 Nginx")
    else:
        say(f"端口直连地址：http://{server['ssh_host']}:{server['app_port']}/")


def nginx_proxy_config(domain: str, app_port: int) -> str:
    return f"""server {{
    listen 80;
    server_name {domain};

    client_max_body_size 50m;

    location / {{
        error_page 502 503 504 = @api_error;
        proxy_pass http://127.0.0.1:{app_port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 3600;
    }}

    location @api_error {{
        default_type application/json;
        return 502 '{{"ok":false,"error":"服务暂时不可用，请稍后重试"}}';
    }}
}}
"""


def nginx_maintenance_config(domain: str) -> str:
    return f"""server {{
    listen 80;
    server_name {domain};

    charset utf-8;
    default_type text/html;

    location / {{
        return 503 '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>维护中</title><body style="font-family:Arial,Microsoft YaHei,sans-serif;background:#f6f8fb;color:#17202a;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:520px;background:#fff;border:1px solid #d8dee8;border-radius:8px;padding:28px;text-align:center"><h1>OA 知识库配置后台维护中</h1><p>网站暂时未启用，请稍后再访问或联系管理员。</p></main></body></html>';
    }}
}}
"""


def remote_nginx_script(server: dict, *, mode: str, install_nginx: bool = False, certbot: bool = False) -> str:
    domain = str(server.get("domain") or "")
    app_port = int(server.get("app_port") or DEFAULT_PORT)
    conf_text = nginx_proxy_config(domain, app_port) if mode == "proxy" else nginx_maintenance_config(domain)
    email = str(server.get("https_email") or "")
    install = ""
    if install_nginx:
        install = """
if ! command -v nginx >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then apt-get update && apt-get install -y nginx;
  elif command -v yum >/dev/null 2>&1; then yum install -y nginx;
  elif command -v dnf >/dev/null 2>&1; then dnf install -y nginx;
  else echo "无法自动安装 nginx，请手动安装。" >&2; exit 41; fi
fi
"""
    cert = ""
    if certbot and email:
        cert = f"""
if command -v certbot >/dev/null 2>&1; then
  certbot --nginx -d {q(domain)} --non-interactive --agree-tos -m {q(email)} || true
else
  echo "未找到 certbot，已跳过 HTTPS 证书申请。"
fi
"""
    return f"""set -e
if [ "$(id -u)" != "0" ]; then
  echo "绑定域名/启用禁用公网访问需要 root 权限。" >&2
  exit 40
fi
{install}
if ! command -v nginx >/dev/null 2>&1; then
  echo "服务器没有 nginx，请先安装 nginx。" >&2
  exit 42
fi
CONF_TEXT=$(cat <<'EOF'
{conf_text.rstrip()}
EOF
)
if [ -d /etc/nginx/sites-available ]; then
  echo "$CONF_TEXT" > /etc/nginx/sites-available/{NGINX_SITE_NAME}
  ln -sf /etc/nginx/sites-available/{NGINX_SITE_NAME} /etc/nginx/sites-enabled/{NGINX_SITE_NAME}
else
  echo "$CONF_TEXT" > /etc/nginx/conf.d/{NGINX_SITE_NAME}
fi
nginx -t
systemctl reload nginx 2>/dev/null || nginx -s reload
{cert}
echo NGINX_OK
"""


def bind_domain(config: dict) -> None:
    ensure_ssh_tools()
    server = collect_server_config(config, require_domain=True)
    install_nginx = ask_yes("是否在服务器缺少 Nginx 时尝试自动安装", True)
    apply_https = bool(server.get("https_email")) and ask_yes("是否尝试用 certbot 自动申请 HTTPS 证书", False)
    ssh_cmd(server, remote_nginx_script(server, mode="proxy", install_nginx=install_nginx, certbot=apply_https))
    say(f"域名已绑定到应用：http://{server['domain']}/")
    if apply_https:
        say(f"如果证书申请成功，也可以访问：https://{server['domain']}/")


def enable_public(config: dict) -> None:
    ensure_ssh_tools()
    server = collect_server_config(config)
    ssh_cmd(server, f"""set -e
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^{SERVICE_NAME}.service'; then
  systemctl restart {SERVICE_NAME}.service
else
  cd {q(str(server['remote_dir']))}
  pkill -f 'work/tanyu_polish_server.mjs' || true
  set -a; . ./.env; set +a
  nohup node work/tanyu_polish_server.mjs > work/tanyu_polish_server.out.log 2> work/tanyu_polish_server.err.log < /dev/null &
fi
echo SERVICE_STARTED
""")
    if server.get("domain"):
        ssh_cmd(server, remote_nginx_script(server, mode="proxy", install_nginx=False, certbot=False))
        say(f"公网访问已启用：http://{server['domain']}/")
    else:
        say(f"公网访问已启用：http://{server['ssh_host']}:{server['app_port']}/")


def disable_public(config: dict) -> None:
    ensure_ssh_tools()
    server = collect_server_config(config)
    mode = str(server.get("disable_mode") or "maintenance")
    if server.get("domain") and mode == "maintenance":
        ssh_cmd(server, remote_nginx_script(server, mode="maintenance", install_nginx=False, certbot=False))
        say(f"公网访问已切换为维护页：http://{server['domain']}/")
        return
    ssh_cmd(server, f"""set -e
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^{SERVICE_NAME}.service'; then
  systemctl stop {SERVICE_NAME}.service || true
else
  pkill -f 'work/tanyu_polish_server.mjs' || true
fi
echo SERVICE_STOPPED
""")
    say("公网服务已停止。")


def restart_server(config: dict) -> None:
    ensure_ssh_tools()
    server = collect_server_config(config)
    ssh_cmd(server, f"""set -e
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^{SERVICE_NAME}.service'; then
  systemctl restart {SERVICE_NAME}.service
else
  cd {q(str(server['remote_dir']))}
  pkill -f 'work/tanyu_polish_server.mjs' || true
  set -a; . ./.env; set +a
  nohup node work/tanyu_polish_server.mjs > work/tanyu_polish_server.out.log 2> work/tanyu_polish_server.err.log < /dev/null &
fi
echo SERVER_RESTARTED
""")
    say("服务器服务已重启。")


def server_status(config: dict) -> None:
    ensure_ssh_tools()
    server = collect_server_config(config)
    result = ssh_capture(server, f"""set +e
echo '--- service ---'
if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^{SERVICE_NAME}.service'; then
  systemctl is-active {SERVICE_NAME}.service
else
  pgrep -af 'work/tanyu_polish_server.mjs' || true
fi
echo '--- health ---'
curl -fsS http://127.0.0.1:{int(server['app_port'])}/api/health 2>/dev/null || wget -q -O- http://127.0.0.1:{int(server['app_port'])}/api/health 2>/dev/null || true
echo
echo '--- nginx ---'
if command -v nginx >/dev/null 2>&1; then nginx -t 2>&1 | tail -20; else echo 'nginx not installed'; fi
""")
    say(result.stdout.strip() or result.stderr.strip() or "没有返回状态。")


def view_server_logs(config: dict) -> None:
    ensure_ssh_tools()
    server = collect_server_config(config)
    lines = ask_int("查看最近多少行日志", 120)
    result = ssh_capture(server, f"""set +e
if command -v journalctl >/dev/null 2>&1 && systemctl list-unit-files | grep -q '^{SERVICE_NAME}.service'; then
  journalctl -u {SERVICE_NAME}.service -n {lines} --no-pager
else
  tail -n {lines} {q(str(server['remote_dir']))}/work/tanyu_polish_server.out.log 2>/dev/null
  tail -n {lines} {q(str(server['remote_dir']))}/work/tanyu_polish_server.err.log 2>/dev/null
fi
""")
    say(result.stdout.strip() or result.stderr.strip() or "暂无日志。")


def print_config(config: dict) -> None:
    masked = json.loads(json.dumps(config, ensure_ascii=False))
    say(json.dumps(masked, ensure_ascii=False, indent=2))


def menu() -> str:
    say("")
    say("探域知识库工作台部署控制器")
    say("1. 本地启动网站")
    say("2. 本地关闭网站")
    say("3. 本地查看状态")
    say("4. 本地重启网站")
    say("5. 部署到服务器")
    say("6. 绑定域名 / 更新 Nginx")
    say("7. 开启公网访问")
    say("8. 关闭公网访问")
    say("9. 重启服务器网站")
    say("10. 查看服务器状态")
    say("11. 查看服务器日志")
    say("12. 只生成部署包")
    say("13. 查看当前配置")
    say("0. 退出")
    return ask("请选择", "1")


def main() -> None:
    os.chdir(ROOT)
    config = load_config()
    while True:
        choice = menu()
        try:
            if choice == "1":
                start_local(config)
            elif choice == "2":
                stop_local(config)
            elif choice == "3":
                local_status(config)
            elif choice == "4":
                restart_local(config)
            elif choice == "5":
                deploy_server(config)
            elif choice == "6":
                bind_domain(config)
            elif choice == "7":
                enable_public(config)
            elif choice == "8":
                disable_public(config)
            elif choice == "9":
                restart_server(config)
            elif choice == "10":
                server_status(config)
            elif choice == "11":
                view_server_logs(config)
            elif choice == "12":
                make_package()
            elif choice == "13":
                print_config(config)
            elif choice == "0":
                say("已退出。")
                return
            else:
                say("没有这个选项。")
        except KeyboardInterrupt:
            say("\n已取消当前操作。")
        except subprocess.CalledProcessError as error:
            say(f"命令执行失败，退出码：{error.returncode}")
        except Exception as error:
            say(f"操作失败：{error}")


if __name__ == "__main__":
    main()
