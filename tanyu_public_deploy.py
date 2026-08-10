#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
探域知识库工作台：网页检测 + 服务器对外部署脚本

放置位置：项目根目录
运行方式：
  python tanyu_public_deploy.py
  python tanyu_public_deploy.py --mode control
  python tanyu_public_deploy.py --mode start
  python tanyu_public_deploy.py --mode stop
  python tanyu_public_deploy.py --mode check
  python tanyu_public_deploy.py --mode server

主要能力：
1. 作为总控制开启、关闭、重启当前网址。
2. 检查当前网页是否能正常打开。
3. 自动打包并通过 SSH 部署到 Linux 服务器，对外开放访问。
"""

from __future__ import annotations

import argparse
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

DEFAULT_LOCAL_HOST = "127.0.0.1"
DEFAULT_SERVER_HOST = "0.0.0.0"
DEFAULT_PORT = 8787
DEFAULT_BASE_URL = "https://sub2.diamondruby.xyz"
DEFAULT_MODEL = "gpt-5.5"
SERVICE_NAME = "tanyu-knowledge"


def say(text: str = "") -> None:
    print(text, flush=True)


def ask(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or default


def ask_yes(prompt: str, default: bool = True) -> bool:
    suffix = "Y/n" if default else "y/N"
    value = input(f"{prompt} [{suffix}]: ").strip().lower()
    if not value:
        return default
    return value in {"y", "yes", "1", "true", "是", "好", "确认"}


def shell_quote(value: str) -> str:
    return shlex.quote(str(value))


def run(
    cmd: list[str],
    *,
    cwd: Path = ROOT,
    env: dict[str, str] | None = None,
    check: bool = True,
    display: list[str] | None = None,
) -> subprocess.CompletedProcess:
    shown = display or cmd
    say("→ " + " ".join(shell_quote(part) for part in shown))
    return subprocess.run(cmd, cwd=str(cwd), env=env, check=check)


def command_exists(name: str) -> bool:
    return shutil.which(name) is not None


def require_project() -> None:
    missing = [p for p in [WORK_DIR, OUTPUTS_DIR, SERVER_SCRIPT, BUILD_SCRIPT] if not p.exists()]
    if missing:
        raise SystemExit("项目文件不完整，缺少：\n" + "\n".join(str(p) for p in missing))


def require_local_node() -> None:
    if not command_exists("node"):
        raise SystemExit("本机没有找到 node，请先安装 Node.js 18+。")
    result = subprocess.run(["node", "--version"], text=True, capture_output=True, check=True)
    say(f"本机 Node：{result.stdout.strip()}")


def require_ssh_tools() -> None:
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
    system = platform.system().lower()
    if system == "windows":
        ps = (
            "$c=Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue | "
            "Select-Object -First 1; if($c){{ Stop-Process -Id $c.OwningProcess -Force }}"
        ).format(port=port)
        subprocess.run(["powershell", "-NoProfile", "-Command", ps], check=False)
    else:
        subprocess.run(
            ["sh", "-lc", f"(lsof -ti:{port} | xargs -r kill -9) 2>/dev/null || fuser -k {port}/tcp 2>/dev/null || true"],
            check=False,
        )


def read_url(url: str, limit: int = 8192, timeout: float = 5.0) -> tuple[bool, str]:
    try:
        request = urllib.request.Request(url, headers={"User-Agent": "TanyuDeployCheck/1.0"})
        with urllib.request.urlopen(request, timeout=timeout) as response:
            chunk = response.read(limit)
            return 200 <= response.status < 300, chunk.decode("utf-8", "ignore")
    except urllib.error.HTTPError as error:
        return False, f"HTTP {error.code}: {error.reason}"
    except Exception as error:
        return False, str(error)


def check_web(base_url: str, *, quiet: bool = False) -> bool:
    base_url = base_url.rstrip("/")
    ok_status, status_text = read_url(f"{base_url}/api/health", limit=65536, timeout=4.0)
    ok_page, page_text = read_url(f"{base_url}/", limit=16384, timeout=8.0)

    status_ok = False
    status_info = ""
    if ok_status:
        try:
            data = json.loads(status_text)
            status_ok = bool(data.get("ok"))
            auth_text = "已登录" if data.get("authenticated") else "未登录，登录页正常"
            status_info = f"auth={auth_text}"
        except Exception as error:
            status_info = f"状态接口返回不是 JSON：{error}"
    else:
        status_info = status_text

    page_ok = ok_page and (
        "loginForm" in page_text
        or "qa-data" in page_text
        or "探域知识库话术工作台" in page_text
        or "探域知识库工作台" in page_text
    )
    if not quiet:
        say("")
        say("网页检测结果")
        say(f"- 地址：{base_url}/")
        say(f"- 状态接口：{'正常' if status_ok else '异常'} {status_info}")
        say(f"- 首页 HTML：{'正常' if page_ok else '异常'}")
    return status_ok and page_ok


def build_html() -> None:
    require_project()
    require_local_node()
    say("开始重建 HTML，数据量较大时可能需要几十秒。")
    run(["node", "--max-old-space-size=4096", str(BUILD_SCRIPT)])
    if not HTML_FILE.exists():
        raise SystemExit("HTML 未生成成功。")
    say(f"HTML 已生成：{HTML_FILE}")


def runtime_env(host: str, port: int, *, ask_key: bool = True) -> dict[str, str]:
    env = os.environ.copy()
    env["HOST"] = host
    env["PORT"] = str(port)
    env["OPENAI_BASE_URL"] = ask("模型 Base URL，留空用默认", env.get("OPENAI_BASE_URL") or DEFAULT_BASE_URL)
    env["OPENAI_MODEL"] = ask("模型名称，留空用默认", env.get("OPENAI_MODEL") or DEFAULT_MODEL)
    if ask_key:
        if env.get("OPENAI_API_KEY") and ask_yes("检测到本机环境变量已有 API Key，是否沿用", True):
            return env
        key = getpass.getpass("API Key（可留空；留空只影响润色功能）: ").strip()
        if key:
            env["OPENAI_API_KEY"] = key
    return env


def start_local_service(host: str, port: int) -> None:
    require_project()
    require_local_node()
    if not HTML_FILE.exists() or ask_yes("是否先重建 HTML", False):
        build_html()

    if port_open(host, port):
        if ask_yes(f"{host}:{port} 已被占用，是否停止旧服务并重启", True):
            stop_local_port(port)
            time.sleep(1)
        else:
            say("保留现有服务。")
            return

    env = runtime_env(host, port, ask_key=True)
    out_log = WORK_DIR / "tanyu_polish_server.out.log"
    err_log = WORK_DIR / "tanyu_polish_server.err.log"
    out_log.parent.mkdir(parents=True, exist_ok=True)
    out = out_log.open("a", encoding="utf-8")
    err = err_log.open("a", encoding="utf-8")
    kwargs: dict[str, object] = {}
    if platform.system().lower() == "windows":
        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        kwargs["start_new_session"] = True
    subprocess.Popen(["node", str(SERVER_SCRIPT)], cwd=str(ROOT), env=env, stdout=out, stderr=err, **kwargs)


def wait_until_web_ready(url: str, timeout_seconds: float = 24.0) -> bool:
    deadline = time.time() + timeout_seconds
    while time.time() < deadline:
        if check_web(url, quiet=True):
            return True
        time.sleep(0.8)
    return False


def open_website_control() -> None:
    require_project()
    host = ask("开启地址", DEFAULT_LOCAL_HOST)
    port = int(ask("开启端口", str(DEFAULT_PORT)))
    url = f"http://{host}:{port}"

    if check_web(url, quiet=True):
        say(f"网址已经开启：{url}/")
        if ask_yes("是否用浏览器打开", True):
            webbrowser.open(f"{url}/")
        return

    say("正在开启网址服务...")
    start_local_service(host, port)
    if wait_until_web_ready(url):
        say(f"网址已开启并可正常访问：{url}/")
        if ask_yes("是否用浏览器打开", True):
            webbrowser.open(f"{url}/")
    else:
        say("服务已尝试启动，但网页检测未通过。请查看日志：")
        say(str(WORK_DIR / "tanyu_polish_server.out.log"))
        say(str(WORK_DIR / "tanyu_polish_server.err.log"))


def close_website_control() -> None:
    require_project()
    host = ask("关闭地址", DEFAULT_LOCAL_HOST)
    port = int(ask("关闭端口", str(DEFAULT_PORT)))
    url = f"http://{host}:{port}"

    if not port_open(host, port):
        say(f"网址当前已经是关闭状态：{url}/")
        return

    if not ask_yes(f"确认关闭 {url}/ 对应的本地服务", True):
        say("已取消关闭。")
        return

    stop_local_port(port)
    time.sleep(1.0)
    if port_open(host, port):
        say("关闭命令已执行，但端口仍然可连接。请检查是否有其他程序占用该端口。")
    else:
        say(f"网址已关闭：{url}/")


def restart_website_control() -> None:
    require_project()
    host = ask("重启地址", DEFAULT_LOCAL_HOST)
    port = int(ask("重启端口", str(DEFAULT_PORT)))
    url = f"http://{host}:{port}"

    if port_open(host, port):
        say("正在关闭旧服务...")
        stop_local_port(port)
        time.sleep(1.0)
    say("正在重新开启网址服务...")
    start_local_service(host, port)
    if wait_until_web_ready(url):
        say(f"网址已重启并可正常访问：{url}/")
        if ask_yes("是否用浏览器打开", True):
            webbrowser.open(f"{url}/")
    else:
        say("重启后网页检测未通过，请查看日志：")
        say(str(WORK_DIR / "tanyu_polish_server.out.log"))
        say(str(WORK_DIR / "tanyu_polish_server.err.log"))


def website_control_menu() -> None:
    say("网址总控制：")
    say("1. 开启网址")
    say("2. 关闭网址")
    say("3. 重启网址")
    say("4. 检测网址是否能打开")
    choice = ask("输入编号", "1")
    if choice == "1":
        open_website_control()
    elif choice == "2":
        close_website_control()
    elif choice == "3":
        restart_website_control()
    else:
        check_or_start_local()


def check_or_start_local() -> None:
    require_project()
    host = ask("检测地址", DEFAULT_LOCAL_HOST)
    port = int(ask("检测端口", str(DEFAULT_PORT)))
    url = f"http://{host}:{port}"

    if check_web(url):
        say("结论：网页可以正常打开。")
        if ask_yes("是否用浏览器打开", True):
            webbrowser.open(f"{url}/")
        return

    say("结论：当前网页不能正常打开。")
    if ask_yes("是否现在启动/重启本地服务后再检测", True):
        start_local_service(host, port)
        say("等待服务启动...")
        for _ in range(25):
            if check_web(url, quiet=True):
                say("结论：启动后网页可以正常打开。")
                if ask_yes("是否用浏览器打开", True):
                    webbrowser.open(f"{url}/")
                return
            time.sleep(0.8)
        say("仍未通过检测，请查看日志：")
        say(str(WORK_DIR / "tanyu_polish_server.out.log"))
        say(str(WORK_DIR / "tanyu_polish_server.err.log"))


def package_files() -> list[Path]:
    files: list[Path] = [
        ROOT / "package.json",
        ROOT / "package-lock.json",
        SERVER_SCRIPT,
        BUILD_SCRIPT,
        WORK_DIR / "mysql_db.mjs",
        WORK_DIR / "mysql_init.mjs",
        WORK_DIR / "mysql_migrate_existing_data.mjs",
        WORK_DIR / "mysql_rebuild_chunks_from_raw.mjs",
        WORK_DIR / "scrape_tanyu_kb.mjs",
        WORK_DIR / "tanyu_cookie_presets.local.json",
        WORK_DIR / "tanyu_scrape_schedule.local.json",
        Path(__file__).resolve(),
    ]
    if HTML_FILE.exists():
        files.append(HTML_FILE)
    for path in OUTPUTS_DIR.glob("*_qa_items.json"):
        files.append(path)
    platform_sources = OUTPUTS_DIR / "tanyu_platform_sources.json"
    if platform_sources.exists():
        files.append(platform_sources)
    return sorted({p for p in files if p.exists()}, key=lambda p: p.as_posix())


def make_deploy_zip() -> Path:
    require_project()
    if not HTML_FILE.exists() or ask_yes("是否部署前重建 HTML", False):
        build_html()
    OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    target = OUTPUTS_DIR / f"tanyu_public_deploy_{stamp}.zip"
    files = package_files()
    say(f"开始生成部署包，共 {len(files)} 个文件。")
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
        for path in files:
            rel = path.relative_to(ROOT)
            if rel.name.endswith(".log"):
                continue
            zf.write(path, rel.as_posix())
    say(f"部署包：{target}")
    say(f"大小：{target.stat().st_size / 1024 / 1024:.1f} MB")
    return target


def env_file_text(env: dict[str, str], host: str, port: int) -> str:
    values = {
        "HOST": host,
        "PORT": str(port),
        "OPENAI_BASE_URL": env.get("OPENAI_BASE_URL", DEFAULT_BASE_URL),
        "OPENAI_MODEL": env.get("OPENAI_MODEL", DEFAULT_MODEL),
        "OPENAI_API_KEY": env.get("OPENAI_API_KEY", ""),
    }
    return "\n".join(f"{key}={shlex.quote(value)}" for key, value in values.items()) + "\n"


def remote_deploy_script(
    remote_zip: str,
    remote_dir: str,
    env_text: str,
    port: int,
    open_firewall: bool,
) -> str:
    service = f"""{{
cat > /etc/systemd/system/{SERVICE_NAME}.service <<'EOF'
[Unit]
Description=Tanyu Knowledge Workspace
After=network.target

[Service]
Type=simple
WorkingDirectory={remote_dir}
EnvironmentFile={remote_dir}/.env
ExecStart=/usr/bin/env node work/tanyu_polish_server.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable {SERVICE_NAME}.service >/dev/null
systemctl restart {SERVICE_NAME}.service
}}
"""
    firewall = ""
    if open_firewall:
        firewall = f"""
if [ "$(id -u)" = "0" ]; then
  if command -v ufw >/dev/null 2>&1; then ufw allow {port}/tcp || true; fi
  if command -v firewall-cmd >/dev/null 2>&1; then firewall-cmd --permanent --add-port={port}/tcp || true; firewall-cmd --reload || true; fi
fi
"""
    return f"""set -e
mkdir -p {shell_quote(remote_dir)}
if command -v python3 >/dev/null 2>&1; then
  python3 -m zipfile -e {shell_quote(remote_zip)} {shell_quote(remote_dir)}
elif command -v unzip >/dev/null 2>&1; then
  unzip -o {shell_quote(remote_zip)} -d {shell_quote(remote_dir)}
else
  echo '服务器缺少 python3 或 unzip，无法解压部署包。' >&2
  exit 31
fi
cd {shell_quote(remote_dir)}
if ! command -v node >/dev/null 2>&1; then
  echo '服务器没有 node，请先安装 Node.js 18+。' >&2
  exit 32
fi
cat > .env <<'EOF'
{env_text.rstrip()}
EOF
chmod 600 .env || true
{firewall}
if command -v systemctl >/dev/null 2>&1 && [ "$(id -u)" = "0" ]; then
  {service}
else
  pkill -f 'work/tanyu_polish_server.mjs' || true
  set -a
  . ./.env
  set +a
  nohup node work/tanyu_polish_server.mjs > work/tanyu_polish_server.out.log 2> work/tanyu_polish_server.err.log < /dev/null &
  echo $! > work/tanyu_polish_server.pid
fi
for i in $(seq 1 25); do
  if command -v curl >/dev/null 2>&1 && curl -fsS http://127.0.0.1:{port}/api/health >/dev/null; then
    echo DEPLOY_OK
    exit 0
  fi
  if command -v wget >/dev/null 2>&1 && wget -q -O- http://127.0.0.1:{port}/api/health >/dev/null; then
    echo DEPLOY_OK
    exit 0
  fi
  sleep 1
done
echo '服务已启动，但服务器本机健康检查未通过，请查看 work/tanyu_polish_server.err.log。' >&2
exit 33
"""


def deploy_to_server() -> None:
    require_project()
    require_local_node()
    require_ssh_tools()

    zip_path = make_deploy_zip()
    server = ask("服务器 IP/域名")
    if not server:
        raise SystemExit("服务器 IP/域名不能为空。")
    ssh_user = ask("SSH 用户", "root")
    ssh_port = ask("SSH 端口", "22")
    remote_dir = ask("服务器部署目录", "/opt/tanyu-knowledge")
    public_port = int(ask("对外访问端口", str(DEFAULT_PORT)))
    bind_host = ask("服务器监听地址", DEFAULT_SERVER_HOST)
    open_firewall = ask_yes("是否尝试放行服务器防火墙端口", True)

    env = runtime_env(bind_host, public_port, ask_key=True)
    remote_zip = f"/tmp/{zip_path.name}"
    target = f"{ssh_user}@{server}"

    run(["scp", "-P", ssh_port, str(zip_path), f"{target}:{remote_zip}"])
    deploy_script = remote_deploy_script(
        remote_zip=remote_zip,
        remote_dir=remote_dir,
        env_text=env_file_text(env, bind_host, public_port),
        port=public_port,
        open_firewall=open_firewall,
    )
    run(
        ["ssh", "-p", ssh_port, target, deploy_script],
        display=["ssh", "-p", ssh_port, target, "<deploy script>"],
    )

    public_url = f"http://{server}:{public_port}"
    say("")
    say(f"服务器部署完成：{public_url}/")
    if check_web(public_url):
        say("公网检测：当前机器可以打开服务器网页。")
    else:
        say("公网检测：当前机器暂时打不开服务器网页。")
        say("请确认云服务器安全组/防火墙已放行端口，或使用域名/反向代理。")


def menu() -> str:
    say("请选择功能：")
    say("1. 网址总控制：开启 / 关闭 / 重启 / 检测")
    say("2. 检查网页是否能正常打开；必要时启动本地服务")
    say("3. 自动部署到服务器并对外开放")
    say("4. 只生成服务器部署包")
    return ask("输入编号", "1")


def main() -> None:
    parser = argparse.ArgumentParser(description="探域知识库工作台：网页检测 + 服务器对外部署")
    parser.add_argument(
        "--mode",
        choices=["control", "start", "stop", "restart", "check", "server", "package"],
        help="control=网址总控制，start=开启网址，stop=关闭网址，restart=重启网址，check=检测网页，server=部署服务器，package=只打包",
    )
    args = parser.parse_args()
    os.chdir(ROOT)

    mode = args.mode
    if not mode:
        mode = {"1": "control", "2": "check", "3": "server", "4": "package"}.get(menu(), "control")
    if mode == "control":
        website_control_menu()
    elif mode == "start":
        open_website_control()
    elif mode == "stop":
        close_website_control()
    elif mode == "restart":
        restart_website_control()
    elif mode == "check":
        check_or_start_local()
    elif mode == "server":
        deploy_to_server()
    elif mode == "package":
        make_deploy_zip()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        say("\n已取消。")
    except subprocess.CalledProcessError as error:
        say(f"命令执行失败，退出码：{error.returncode}")
        raise SystemExit(error.returncode)
