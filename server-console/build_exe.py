#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把桌面控制台打包成 Windows 程序（.exe）。"""

from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROJECT = ROOT.parent
APP = ROOT / "app.py"
DIST = PROJECT / "dist"
NAME = "探域服务控制台"


def main() -> int:
    try:
        import PyInstaller  # noqa: F401
    except ImportError:
        print("正在安装 pyinstaller…")
        subprocess.check_call([sys.executable, "-m", "pip", "install", "pyinstaller"])

    DIST.mkdir(parents=True, exist_ok=True)
    work = ROOT / "build"
    spec_dir = ROOT / "build"

    cmd = [
        sys.executable,
        "-m",
        "PyInstaller",
        "--noconfirm",
        "--clean",
        "--windowed",
        "--onefile",
        "--name",
        NAME,
        "--distpath",
        str(DIST),
        "--workpath",
        str(work),
        "--specpath",
        str(spec_dir),
        str(APP),
    ]
    print("→", " ".join(cmd))
    subprocess.check_call(cmd)

    exe = DIST / f"{NAME}.exe"
    # 同时复制到项目根，方便双击
    target = PROJECT / f"{NAME}.exe"
    if exe.is_file():
        shutil.copy2(exe, target)
        print(f"\n打包完成：\n  {exe}\n  {target}\n")
        print("请双击「探域服务控制台.exe」启动程序。")
        return 0

    print("打包失败：未找到输出 exe", file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
