#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
探域知识库话术工作台一键部署脚本。

运行方式：
  python outputs/tanyu_deploy.py
  python outputs/tanyu_deploy.py --mode local
  python outputs/tanyu_deploy.py --mode package
  python outputs/tanyu_deploy.py --mode server

说明：
- 本地部署：可选择是否重建 HTML，然后启动 http://127.0.0.1:8787
- 服务器部署包：生成 zip，便于手动上传
- SSH 服务器部署：通过 scp/ssh 上传 zip，并在服务器用 node 启动服务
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


SCRIPT_PATH = Path(__file__).resolve()
ROOT = SCRIPT_PATH.parent.parent if SCRIPT_PATH.parent.name == "outputs" else SCRIPT_PATH.parent
WORK_DIR = ROOT / "work"
OUTPUTS_DIR = ROOT / "outputs"
SERVER_SCRIPT = WORK_DIR / "tanyu_polish_server.mjs"
BUILD_SCRIPT = WORK_DIR / "build_platform_qa_web.mjs"
HTML_FILE = OUTPUTS_DIR / "tanyu_knowledge_qa_browser.html"
DEFAULT_BASE_URL = "https://sub2.diamondruby.xyz"
DEFAULT_MODEL = "gpt-5.5"
DEFAULT_PORT = 8787


def say(text: str = "") -> None:
    print(text, flush=True)


def ask(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or default


def ask_yes(prompt: str, default: bool = True) -> bool:
    default_text = "Y/n" if default else "y/N"
    value = input(f"{prompt} [{default_text}]: ").strip().lower()
    if not value:
        return default
    return value in {"y", "yes", "1", "true", "是", "好"}


def run(
    cmd: list[str],
    cwd: Path = ROOT,
    env: dict[str, str] | None = None,
    check: bool = True,
    display: list[str] | None = None,
) -> subprocess.CompletedProcess:
    shown = display or cmd
    say("→ " + " ".join(shlex.quote(part) for part in shown))
    return subprocess.run(cmd, cwd=str(cwd), env=env, check=check)


def command_exists(name: str) -> bool:
    return shutil.which(name) is not None


def require_node() -> None:
    if not command_exists("node"):
        raise SystemExit("没有找到 node，请先安装 Node.js 18+。")
    result = subprocess.run(["node", "--version"], text=True, capture_output=True, check=True)
    say(f"Node: {result.stdout.strip()}")


def check_project() -> None:
    missing = [path for path in [SERVER_SCRIPT, BUILD_SCRIPT, OUTPUTS_DIR] if not path.exists()]
    if missing:
        raise SystemExit("项目文件不完整，缺少：\n" + "\n".join(str(path) for path in missing))


def port_is_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.8):
            return True
    except OSError:
        return False


def health_check(host: str, port: int, timeout: float = 20.0) -> bool:
    url = f"http://{host}:{port}/api/health"
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.5) as response:
                data = json.loads(response.read().decode("utf-8"))
                return bool(data.get("ok"))
        except Exception:
            time.sleep(0.6)
    return False


def stop_local_port(port: int) -> None:
    system = platform.system().lower()
    if system == "windows":
        script = (
            "$c=Get-NetTCPConnection -LocalPort {port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; "
            "if($c){{ Stop-Process -Id $c.OwningProcess -Force }}"
        ).format(port=port)
        subprocess.run(["powershell", "-NoProfile", "-Command", script], check=False)
    else:
        subprocess.run(["sh", "-lc", f"(lsof -ti:{port} | xargs -r kill -9) 2>/dev/null || fuser -k {port}/tcp 2>/dev/null || true"], check=False)


def runtime_env(host: str, port: int) -> dict[str, str]:
    env = os.environ.copy()
    env["HOST"] = host
    env["PORT"] = str(port)
    env["OPENAI_BASE_URL"] = ask("模型 Base URL，留空用默认", env.get("OPENAI_BASE_URL") or DEFAULT_BASE_URL)
    env["OPENAI_MODEL"] = ask("模型名称，留空用默认", env.get("OPENAI_MODEL") or DEFAULT_MODEL)
    if env.get("OPENAI_API_KEY"):
        if ask_yes("检测到环境变量里已有 API Key，是否沿用", True):
            return env
    key = getpass.getpass("API Key（可留空，留空后只影响润色功能）: ").strip()
    if key:
        env["OPENAI_API_KEY"] = key
    return env


def build_html() -> None:
    require_node()
    say("开始重建知识库 HTML，这一步数据较大，可能需要几十秒。")
    run(["node", "--max-old-space-size=4096", str(BUILD_SCRIPT)], cwd=ROOT)
    if not HTML_FILE.exists():
        raise SystemExit("HTML 未生成成功。")
    say(f"HTML 已生成：{HTML_FILE}")


def start_local() -> None:
    check_project()
    require_node()
    host = ask("本地监听地址", "127.0.0.1")
    port = int(ask("端口", str(DEFAULT_PORT)))

    if ask_yes("是否先重建知识库 HTML", False):
        build_html()
    elif not HTML_FILE.exists():
        say("当前没有 HTML 文件，将自动重建。")
        build_html()

    if port_is_open(host, port):
        if ask_yes(f"{host}:{port} 已被占用，是否停止旧服务并重启", True):
            stop_local_port(port)
            time.sleep(0.8)
        else:
            say(f"已保留旧服务：http://{host}:{port}/")
            return

    env = runtime_env(host, port)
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

    if health_check(host, port):
        url = f"http://{host}:{port}/"
        say(f"部署完成：{url}")
        if ask_yes("是否自动打开浏览器", True):
            webbrowser.open(url)
    else:
        say("服务启动后未通过健康检查，请查看日志：")
        say(str(out_log))
        say(str(err_log))


def iter_package_files(profile: str) -> list[Path]:
    files: list[Path] = []
    for name in [
        "tanyu_polish_server.mjs",
        "build_platform_qa_web.mjs",
        "scrape_tanyu_kb.mjs",
        "tanyu_cookie_presets.local.json",
        "tanyu_scrape_schedule.local.json",
    ]:
        path = WORK_DIR / name
        if path.exists():
            files.append(path)

    if HTML_FILE.exists():
        files.append(HTML_FILE)
    for path in OUTPUTS_DIR.glob("*_qa_items.json"):
        files.append(path)
    platform_sources = OUTPUTS_DIR / "tanyu_platform_sources.json"
    if platform_sources.exists():
        files.append(platform_sources)

    if profile == "full":
        for path in OUTPUTS_DIR.iterdir():
            if path.is_file() and path.suffix.lower() != ".zip":
                files.append(path)

    files.append(SCRIPT_PATH)
    return sorted(set(files), key=lambda item: str(item.relative_to(ROOT)))


def make_package(profile: str = "slim") -> Path:
    check_project()
    OUTPUTS_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
    package = OUTPUTS_DIR / f"tanyu_deploy_{profile}_{stamp}.zip"
    files = iter_package_files(profile)
    say(f"开始打包：{profile}，共 {len(files)} 个文件。")
    with zipfile.ZipFile(package, "w", compression=zipfile.ZIP_DEFLATED, allowZip64=True) as zf:
      for path in files:
          rel = path.relative_to(ROOT)
          if rel.name.endswith(".log"):
              continue
          zf.write(path, rel.as_posix())
    size_mb = package.stat().st_size / 1024 / 1024
    say(f"部署包已生成：{package}")
    say(f"大小：{size_mb:.1f} MB")
    return package


def package_menu() -> Path:
    say("打包模式：")
    say("1. slim：推荐，包含服务脚本、Cookie 预设、HTML、QA 数据，不包含 raw/csv/md 大文件")
    say("2. full：完整包，包含 outputs 下几乎所有数据，体积很大")
    choice = ask("请选择", "1")
    profile = "full" if choice == "2" else "slim"
    return make_package(profile)


def require_ssh_tools() -> None:
    missing = [name for name in ["ssh", "scp"] if not command_exists(name)]
    if missing:
        raise SystemExit("当前机器缺少 SSH 工具：" + "、".join(missing))


def q(value: str) -> str:
    return shlex.quote(value)


def deploy_server() -> None:
    check_project()
    require_ssh_tools()
    require_node()
    package = package_menu()
    host = ask("服务器 IP/域名")
    if not host:
        raise SystemExit("服务器地址不能为空。")
    user = ask("SSH 用户", "root")
    ssh_port = ask("SSH 端口", "22")
    remote_path = ask("服务器部署目录", "/opt/tanyu-knowledge")
    app_port = int(ask("服务器服务端口", str(DEFAULT_PORT)))
    remote_host = ask("服务器监听地址", "0.0.0.0")
    env = runtime_env(remote_host, app_port)

    remote_tmp = f"/tmp/{package.name}"
    target = f"{user}@{host}"
    run(["scp", "-P", ssh_port, str(package), f"{target}:{remote_tmp}"], cwd=ROOT)

    env_parts = [
        f"HOST={q(remote_host)}",
        f"PORT={q(str(app_port))}",
        f"OPENAI_BASE_URL={q(env.get('OPENAI_BASE_URL', DEFAULT_BASE_URL))}",
        f"OPENAI_MODEL={q(env.get('OPENAI_MODEL', DEFAULT_MODEL))}",
        f"OPENAI_API_KEY={q(env.get('OPENAI_API_KEY', ''))}",
    ]
    remote_cmd = "\n".join([
        "set -e",
        f"mkdir -p {q(remote_path)}",
        f"python3 -m zipfile -e {q(remote_tmp)} {q(remote_path)}",
        f"cd {q(remote_path)}",
        "pkill -f 'work/tanyu_polish_server.mjs' || true",
        "sleep 1",
        " ".join(env_parts) + " nohup node work/tanyu_polish_server.mjs > work/tanyu_polish_server.out.log 2> work/tanyu_polish_server.err.log < /dev/null &",
        "sleep 2",
        "echo DEPLOY_OK",
    ])
    run(
        ["ssh", "-p", ssh_port, target, remote_cmd],
        cwd=ROOT,
        display=["ssh", "-p", ssh_port, target, "<remote deploy command>"],
    )
    say(f"服务器部署命令已执行。访问地址通常是：http://{host}:{app_port}/")
    say("如果服务器有防火墙或安全组，请放行该端口。")


def menu() -> str:
    say("请选择部署方式：")
    say("1. 本地部署/启动")
    say("2. 生成服务器部署包")
    say("3. SSH 上传并部署到服务器")
    return ask("输入编号", "1")


def main() -> None:
    parser = argparse.ArgumentParser(description="探域知识库话术工作台一键部署脚本")
    parser.add_argument("--mode", choices=["local", "package", "server"], help="部署模式")
    args = parser.parse_args()

    os.chdir(ROOT)
    choice = args.mode or {"1": "local", "2": "package", "3": "server"}.get(menu(), "local")
    if choice == "local":
        start_local()
    elif choice == "package":
        package_menu()
    elif choice == "server":
        deploy_server()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        say("\n已取消。")
    except subprocess.CalledProcessError as error:
        say(f"命令执行失败，退出码：{error.returncode}")
        raise SystemExit(error.returncode)
