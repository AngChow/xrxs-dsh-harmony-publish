#!/usr/bin/env python3
"""
upload_app.py - 上传 .app 到 AppGallery Connect（Step 4）

流程:
  1. 计算 .app 的 SHA256
  2. GET /api/publish/v2/upload-url/for-obs 获取 OBS 预签名地址
  3. PUT 上传文件到 OBS
  4. PUT /api/publish/v3/app-package-info 登记软件包信息

完成后**不会**自动提审。

用法:
  python3 upload_app.py <app_file_path> <project_root>

退出码:
  0 = 上传并登记成功
  1 = 任一步骤失败
"""

import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _agc_common import (  # noqa: E402
    AgcError,
    bootstrap,
    file_sha256,
    get_app_info,
    get_upload_url,
    load_agc_env,
    update_package_info,
    upload_to_obs,
)
from _harmony_common import emit_result, log  # noqa: E402


def upload_application(project_root, app_path, app_id=None, headers=None):
    """
    上传并登记一个 .app。返回 {ok, fileName, size, sha256, objectId, packageId, appId}。
    未传入 app_id/headers 时自行 bootstrap。
    """
    if not os.path.exists(app_path):
        raise AgcError(f"文件不存在: {app_path}")
    if not app_path.endswith(".app"):
        log(f"文件后缀不是 .app: {app_path}", "WARN")

    file_size = os.path.getsize(app_path)
    file_name = os.path.basename(app_path)
    log(f"目标文件: {app_path} ({file_size / 1024 / 1024:.1f} MB)", "INFO")

    if app_id is None or headers is None:
        app_id, _client_id, _token, headers = bootstrap()

    sha256 = file_sha256(app_path)
    upload_info = get_upload_url(app_id, headers, app_path, sha256, file_size)
    object_id = upload_to_obs(upload_info, app_path, file_size)
    package_id = update_package_info(app_id, headers, file_name, object_id)

    return {
        "ok": True,
        "appId": app_id,
        "fileName": file_name,
        "size": file_size,
        "sha256": sha256,
        "objectId": object_id,
        "packageId": package_id,
    }


def main():
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    app_path = os.path.abspath(sys.argv[1])
    project_root = os.path.abspath(sys.argv[2]) if len(sys.argv) >= 3 else os.getcwd()
    load_agc_env(project_root)

    log("=" * 60, "INFO")
    log("AGC 上传 - HarmonyOS .app", "STEP")
    log("=" * 60, "INFO")
    try:
        outcome = upload_application(project_root, app_path)
        # 顺带打印一份应用信息，便于人工确认在架版本
        app_id, _client_id, _token, headers = bootstrap()
        get_app_info(app_id, headers)
    except AgcError as exc:
        log(str(exc), "ERROR")
        emit_result({"ok": False, "exitCode": 1, "error": str(exc)})
        sys.exit(1)

    outcome["exitCode"] = 0
    emit_result(outcome)
    log("上传完成；如需提审请运行 submit_review.py（双重安全锁）", "OK")
    sys.exit(0)


if __name__ == "__main__":
    main()
