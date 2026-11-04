#!/usr/bin/env python3
"""
query_app_info.py - 查询 AGC 应用信息（只读）

用法:
  python3 query_app_info.py <project_root>

输出: AGC /api/publish/v3/app-info 的完整 JSON 到 stdout。
插件模式下凭据来自子进程环境；独立使用时自动加载 <project_root>/.agc_env。
"""

import json
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _agc_common import AgcError, bootstrap, get_app_info, load_agc_env  # noqa: E402


def main():
    project_root = os.path.abspath(sys.argv[1]) if len(sys.argv) >= 2 else None
    load_agc_env(project_root)
    try:
        app_id, _client_id, _token, headers = bootstrap()
        data = get_app_info(app_id, headers)
    except AgcError as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)
    print(json.dumps(data, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
