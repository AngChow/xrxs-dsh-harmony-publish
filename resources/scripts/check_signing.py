#!/usr/bin/env python3
"""
check_signing.py - 发布签名配置检查与切换（Step 1）

用法:
  python3 check_signing.py [--product default] [--dry-run] <project_root>

行为:
  - 双签名配置（signingConfigs 有 debug 与 release）：把目标 product 的
    signingConfig 从调试配置切换为发布配置
  - 单签名配置（仅一套）：把 profile / certpath 替换为发布证书与发布 Profile
  - storeFile（.p12 密钥库）在调试与发布之间共用，不修改

退出码:
  0 = 已是发布配置，或已成功切换
  1 = 切换失败（无法安全定位、缺少发布证书等）
  3 = dry-run 且需要切换
"""

import argparse
import json
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _harmony_common import emit_result, ensure_release_signing, log  # noqa: E402


def main():
    parser = argparse.ArgumentParser(description="鸿蒙发布签名检查/切换")
    parser.add_argument("--product", default="default")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("project_root", nargs="?", default=os.getcwd())
    args = parser.parse_args()

    project_root = os.path.abspath(args.project_root)
    log(f"项目目录: {project_root}", "STEP")
    outcome = ensure_release_signing(project_root, args.product, apply=not args.dry_run)
    outcome["dryRun"] = bool(args.dry_run)

    for note in outcome["notes"]:
        log(note, "INFO")
    for issue in outcome["issues"]:
        log(issue, "ERROR")

    if not outcome["ok"]:
        outcome["exitCode"] = 1
    elif args.dry_run and outcome["changed"]:
        outcome["exitCode"] = 3
    else:
        outcome["exitCode"] = 0

    emit_result(outcome)
    sys.exit(outcome["exitCode"])


if __name__ == "__main__":
    main()
