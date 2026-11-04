#!/usr/bin/env python3
"""
pre_check.py - 鸿蒙发布预检查（只读，不构建、不上传、不提交）

检查项:
  1. 工程结构: build-profile.json5 / AppScope/app.json5
  2. 应用标识: bundleName / versionName / versionCode
  3. Product: build-profile.json5 中是否存在目标 product
  4. 签名配置: 调试 / 发布判定，发布证书与 Profile 是否到位（不修改文件）
  5. devecocli 可用性
  6. AGC 在架版本对比（mode != buildOnly 时）: 本地 versionCode 必须 > 在架

用法:
  python3 pre_check.py [--mode buildOnly|upload|submit] [--product default] [--offline] <project_root>

退出码:
  0 = 检查通过
  1 = 存在阻塞问题（签名/版本/工程结构/工具）
  2 = AGC 查询失败（凭据缺失或网络/API 错误）

输出:
  stdout 末行为 @@HARMONY_PUBLISH_RESULT@@ {json}
"""

import argparse
import json
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _agc_common import AgcError, app_versions, bootstrap  # noqa: E402
from _harmony_common import (  # noqa: E402
    app_json5_path,
    build_profile_path,
    discover_app_artifacts,
    emit_result,
    find_product,
    inspect_signing,
    log,
    read_app_identity,
    read_build_profile,
    resolve_devecocli,
    resolve_release_material,
)


def run_preflight(project_root, mode="upload", product="default", offline=False):
    result = {
        "ok": False,
        "mode": mode,
        "product": product,
        "projectRoot": str(project_root),
        "identity": None,
        "signing": None,
        "devecocli": None,
        "artifacts": [],
        "agc": None,
        "issues": [],
        "warnings": [],
        "exitCode": 0,
    }

    # 1. 工程结构
    if not build_profile_path(project_root).exists():
        result["issues"].append(f"找不到 build-profile.json5: {build_profile_path(project_root)}")
    if not app_json5_path(project_root).exists():
        result["issues"].append(f"找不到 AppScope/app.json5: {app_json5_path(project_root)}")
    if result["issues"]:
        result["exitCode"] = 1
        return result

    # 2. 应用标识
    try:
        identity = read_app_identity(project_root)
        result["identity"] = identity
        log(
            "应用: {bundleName} versionName={versionName} versionCode={versionCode}".format(**identity),
            "OK",
        )
    except (FileNotFoundError, ValueError, json.JSONDecodeError) as exc:
        result["issues"].append(f"读取应用标识失败: {exc}")
        result["exitCode"] = 1
        return result

    # 3. Product
    _raw, data = read_build_profile(project_root)
    product_entry = find_product(data, product)
    if product_entry is None:
        result["issues"].append(f"build-profile.json5 中找不到 product \"{product}\"")
    else:
        result["product"] = product
        log(
            f'products["{product}"].signingConfig = {product_entry.get("signingConfig")}',
            "INFO",
        )

    # 4. 签名配置
    signing = inspect_signing(project_root, product)
    result["signing"] = signing
    if signing.get("issues"):
        result["issues"].extend(signing["issues"])
    if signing.get("needsSwitch"):
        result["warnings"].append(
            "当前是调试签名配置，发布时会自动切换为发布配置"
            + (f"（{signing.get('activeConfig')} -> {signing.get('releaseConfig')}）" if signing.get("releaseConfig") else "")
        )
    else:
        log("签名配置: 已是发布配置", "OK")

    material = resolve_release_material()
    result["releaseMaterial"] = {
        "profile": material.get("profile"),
        "certificate": material.get("cert"),
        "source": material.get("source"),
    }
    if not material.get("profile"):
        result["issues"].append("未找到发布 Profile (.p7b)")
    elif not os.path.exists(material["profile"]):
        result["issues"].append(f"发布 Profile 不存在: {material['profile']}")
    if not material.get("cert"):
        result["issues"].append("未找到发布证书 (.cer)")
    elif not os.path.exists(material["cert"]):
        result["issues"].append(f"发布证书不存在: {material['cert']}")

    # 5. devecocli
    cli = resolve_devecocli(os.environ)
    result["devecocli"] = cli
    if not cli["ok"]:
        result["issues"].append(
            "devecocli 不可用；请安装 DevEco CLI 或配置 plainEnv.DEVECO_CLI 为绝对路径"
        )

    # 6. 构建产物（仅信息）
    result["artifacts"] = discover_app_artifacts(project_root, product_name=product)[:5]

    # 7. AGC 版本对比
    if mode == "buildOnly" or offline:
        result["warnings"].append("已跳过 AGC 在架版本校验（buildOnly / offline）")
    else:
        try:
            app_id, _client_id, _token, headers = bootstrap()
            versions = app_versions(app_id, headers)
            result["agc"] = versions
            local_code = identity["versionCode"]
            shelf_code = versions["onShelfVersionCode"]
            if local_code <= shelf_code:
                result["issues"].append(
                    f"版本号未升级: 本地 versionCode={local_code} <= 在架 versionCode={shelf_code}；"
                    "请先提升 AppScope/app.json5 的 versionCode 与 versionName"
                )
            else:
                log(f"版本号检查通过: 本地 {local_code} > 在架 {shelf_code}", "OK")
            if versions.get("bundleName") and identity.get("bundleName") \
                    and versions["bundleName"] != identity["bundleName"]:
                result["issues"].append(
                    f"包名不一致: 本地 bundleName={identity['bundleName']} vs AGC {versions['bundleName']}"
                )
        except AgcError as exc:
            result["issues"].append(f"AGC 查询失败: {exc}")
            result["exitCode"] = 2
            return result

    result["ok"] = not result["issues"]
    result["exitCode"] = 0 if result["ok"] else 1
    return result


def main():
    parser = argparse.ArgumentParser(description="鸿蒙发布预检查（只读）")
    parser.add_argument("--mode", default="upload", choices=["buildOnly", "upload", "submit"])
    parser.add_argument("--product", default="default")
    parser.add_argument("--offline", action="store_true", help="跳过 AGC 在架版本校验")
    parser.add_argument("project_root", nargs="?", default=os.getcwd())
    args = parser.parse_args()

    project_root = os.path.abspath(args.project_root)
    log(f"项目目录: {project_root}", "STEP")
    result = run_preflight(project_root, args.mode, args.product, args.offline)

    for issue in result["issues"]:
        log(issue, "ERROR")
    for warning in result["warnings"]:
        log(warning, "WARN")
    log("预检查通过" if result["ok"] else "预检查未通过", "OK" if result["ok"] else "ERROR")

    emit_result(result)
    sys.exit(result["exitCode"])


if __name__ == "__main__":
    main()
