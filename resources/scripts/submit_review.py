#!/usr/bin/env python3
"""
submit_review.py - 提交 HarmonyOS 应用审核（Step 5，⚠️ 写线上）

POST /api/publish/v3/app-submit

双重安全锁（缺一不可，否则退出码 2 且不发送任何请求）:
  1. 命令行带 --i-know-this-submits-to-production
  2. 环境变量 HARMONY_CONFIRM_SUBMIT=YES

用法:
  HARMONY_CONFIRM_SUBMIT=YES python3 submit_review.py \
      --i-know-this-submits-to-production [--remark "版本说明"] <project_root>

退出码:
  0 = 提交成功
  1 = 提交失败（HTTP 错误 / 业务错误 / 轮询超时）
  2 = 安全锁未满足（未发出任何请求）
"""

import argparse
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _agc_common import AgcError, bootstrap, load_agc_env, submit_app  # noqa: E402
from _harmony_common import emit_result, log  # noqa: E402

SAFETY_FLAG = "--i-know-this-submits-to-production"
SAFETY_ENV = "HARMONY_CONFIRM_SUBMIT"
SAFETY_ENV_VALUE = "YES"


def safety_lock_satisfied(flag_present):
    return bool(flag_present) and os.environ.get(SAFETY_ENV, "") == SAFETY_ENV_VALUE


def main():
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument(SAFETY_FLAG, dest="confirm", action="store_true")
    parser.add_argument("--remark", default="")
    parser.add_argument("--help", "-h", action="store_true")
    parser.add_argument("project_root", nargs="?", default=None)
    args = parser.parse_args()

    if args.help:
        print(__doc__)
        sys.exit(0)

    load_agc_env(args.project_root)

    if not safety_lock_satisfied(args.confirm):
        log("=" * 60, "ERROR")
        log("安全锁未通过，已阻止提交。提审是写线上操作，必须双重确认:", "ERROR")
        log(f"  1) 命令行加 {SAFETY_FLAG}    "
            f"{'OK' if args.confirm else 'MISSING'}", "ERROR")
        log(f"  2) 环境变量 {SAFETY_ENV}={SAFETY_ENV_VALUE}    "
            f"{'OK' if os.environ.get(SAFETY_ENV, '') == SAFETY_ENV_VALUE else 'MISSING'}", "ERROR")
        log("=" * 60, "ERROR")
        emit_result({"ok": False, "exitCode": 2, "error": "safety lock not satisfied"})
        sys.exit(2)

    log("双重安全锁已通过，正在提交审核...", "WARN")
    try:
        app_id, _client_id, _token, headers = bootstrap()
        outcome = submit_app(app_id, headers, args.remark)
    except AgcError as exc:
        log(str(exc), "ERROR")
        emit_result({"ok": False, "exitCode": 1, "error": str(exc)})
        sys.exit(1)

    outcome["exitCode"] = 0 if outcome.get("ok") else 1
    emit_result(outcome)
    sys.exit(outcome["exitCode"])


if __name__ == "__main__":
    main()
