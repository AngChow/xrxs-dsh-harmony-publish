#!/usr/bin/env python3
"""
check_version.py - 版本号校验（Step 2）

本地 versionCode 必须 > AGC 在架 versionCode 才能继续。

用法:
  python3 check_version.py [--offline] <project_root>

退出码:
  0 = 版本号检查通过
  1 = 版本号不满足要求（<= 在架版本）
  2 = 查询 AGC 失败（凭据缺失 / 网络 / API 错误）
"""

import argparse
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _agc_common import AgcError, app_versions, bootstrap  # noqa: E402
from _harmony_common import emit_result, log, read_app_identity  # noqa: E402


def check_version(project_root):
    """返回 {ok, local, agc, exitCode, messages}。"""
    outcome = {"ok": False, "local": None, "agc": None, "exitCode": 0, "messages": []}
    try:
        local = read_app_identity(project_root)
    except (FileNotFoundError, ValueError) as exc:
        outcome["messages"].append(f"读取本地版本失败: {exc}")
        outcome["exitCode"] = 1
        return outcome
    outcome["local"] = local
    log(f"本地版本: versionCode={local['versionCode']} versionName={local['versionName']}", "INFO")

    try:
        app_id, _client_id, _token, headers = bootstrap()
        agc = app_versions(app_id, headers)
    except AgcError as exc:
        outcome["messages"].append(f"查询 AGC 应用信息失败: {exc}")
        outcome["exitCode"] = 2
        return outcome
    outcome["agc"] = agc

    if local["versionCode"] <= agc["onShelfVersionCode"]:
        outcome["messages"].append(
            f"本地 versionCode ({local['versionCode']}) <= 在架 versionCode "
            f"({agc['onShelfVersionCode']})；请先升级版本号再打包上传"
        )
        outcome["exitCode"] = 1
        return outcome

    outcome["ok"] = True
    outcome["messages"].append(
        f"版本号检查通过: 本地 {local['versionCode']} > 在架 {agc['onShelfVersionCode']}"
    )
    return outcome


def main():
    parser = argparse.ArgumentParser(description="鸿蒙版本号校验")
    parser.add_argument("--offline", action="store_true", help="跳过 AGC 查询（仅本地读取）")
    parser.add_argument("project_root", nargs="?", default=os.getcwd())
    args = parser.parse_args()

    project_root = os.path.abspath(args.project_root)
    log(f"项目目录: {project_root}", "STEP")

    if args.offline:
        try:
            local = read_app_identity(project_root)
        except (FileNotFoundError, ValueError) as exc:
            log(str(exc), "ERROR")
            emit_result({"ok": False, "local": None, "agc": None, "exitCode": 1, "messages": [str(exc)]})
            sys.exit(1)
        emit_result({"ok": True, "local": local, "agc": None, "exitCode": 0,
                     "messages": ["offline: 已跳过 AGC 在架版本校验"]})
        sys.exit(0)

    outcome = check_version(project_root)
    for message in outcome["messages"]:
        log(message, "OK" if outcome["ok"] else "ERROR")
    emit_result(outcome)
    sys.exit(outcome["exitCode"])


if __name__ == "__main__":
    main()
