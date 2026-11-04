#!/usr/bin/env python3
"""
upload_bugly_symbol.py - 上传鸿蒙符号表到 Bugly（Step 3.5）

在 Release 构建完成后调用，自动定位:
  - Debug SO:        <Module>/build/default/intermediates/cmake/default/obj/<arch>/*.so
  - nameCache.json:  <Module>/build/default/cache/.../obfuscation/nameCache.json
  - sourceMaps.json: <Module>/build/default/cache/.../sourceMaps.json

用法:
  python3 upload_bugly_symbol.py [--product default] [--strict] <project_root>

环境变量:
  BUGLY_JAR_PATH       显式指定 jar 路径
  BUGLY_JAR_CACHE_DIR  jar 下载缓存目录
  BUGLY_STRICT=YES     与 --strict 等价

退出码:
  0 = 上传成功，或无符号表/凭据而跳过
  1 = 严格模式下失败（凭据缺失 / Java 不可用 / 上传失败）
"""

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _bugly_common import (  # noqa: E402
    BuglyError,
    check_java,
    credentials_from_env,
    get_jar_path,
    load_bugly_env,
)
from _harmony_common import (  # noqa: E402
    child_env_with_path,
    emit_result,
    log,
    read_app_identity,
    read_build_profile,
    module_entries,
)


# ============================================================
# 符号表定位
# ============================================================
def find_debug_so_dirs(project_root, modules):
    so_dirs = []
    for module in modules:
        for candidate in (module["name"], module.get("srcPath", module["name"])):
            build_dir = Path(project_root) / candidate / "build"
            if not build_dir.exists():
                continue
            pattern = str(
                build_dir / "default" / "intermediates" / "cmake" / "default" / "obj" / "*"
            )
            for arch_dir in sorted(glob.glob(pattern)):
                so_files = glob.glob(os.path.join(arch_dir, "*.so"))
                if so_files:
                    so_dirs.append(arch_dir)
                    log(
                        f"  Module [{module['name']}] Debug SO: {arch_dir} ({len(so_files)} 个 .so)",
                        "OK",
                    )
    if not so_dirs:
        log("未找到 Debug SO（工程可能没有 Native C/C++ 代码）", "WARN")
    return so_dirs


def find_mapping_files(project_root, modules):
    mapping_files = []
    for module in modules:
        for candidate in (module["name"], module.get("srcPath", module["name"])):
            cache_base = Path(project_root) / candidate / "build" / "default" / "cache" / "default"
            if not cache_base.exists():
                continue
            compile_dirs = glob.glob(str(cache_base / "*ompile*rk*" / "esmodule" / "release"))
            if not compile_dirs:
                compile_dirs = glob.glob(str(cache_base / "*ompile*rk*" / "*" / "release"))
            for compile_dir in compile_dirs:
                namecache = os.path.join(compile_dir, "obfuscation", "nameCache.json")
                if os.path.exists(namecache):
                    mapping_files.append(namecache)
                    log(f"  Module [{module['name']}] nameCache.json: {namecache}", "OK")
                sourcemaps = os.path.join(compile_dir, "sourceMaps.json")
                if os.path.exists(sourcemaps):
                    mapping_files.append(sourcemaps)
                    log(f"  Module [{module['name']}] sourceMaps.json: {sourcemaps}", "OK")
    if not mapping_files:
        log("未找到 nameCache.json / sourceMaps.json（工程可能未开启代码混淆）", "WARN")
    return mapping_files


def prepare_upload_dirs(so_dirs, mapping_files):
    """把符号表整理进临时目录（jar 工具按目录接收）。"""
    tmp_base = Path(tempfile.mkdtemp(prefix="bugly_symbol_"))
    symbol_dir = tmp_base / "symbol"
    mapping_dir = tmp_base / "mapping"
    symbol_dir.mkdir()
    mapping_dir.mkdir()

    has_symbol = False
    for so_dir in so_dirs:
        for so_file in glob.glob(os.path.join(so_dir, "*.so")):
            shutil.copy2(so_file, symbol_dir / os.path.basename(so_file))
            has_symbol = True

    has_mapping = False
    for mapping_file in mapping_files:
        shutil.copy2(mapping_file, mapping_dir / os.path.basename(mapping_file))
        has_mapping = True

    return str(symbol_dir), str(mapping_dir), has_symbol, has_mapping, tmp_base


# ============================================================
# 上传
# ============================================================
def upload_symbols(project_root, product="default", strict=False, allow_download=True):
    """
    返回 {ok, skipped, reason, version, files, jarOutputTail, strict}。
    不抛异常：失败通过 ok/reason 表达，由调用方决定是否阻塞。
    """
    outcome = {
        "ok": True,
        "skipped": False,
        "reason": None,
        "version": None,
        "files": {"soDirs": [], "mappingFiles": []},
        "jarOutputTail": "",
        "strict": strict,
    }

    try:
        identity = read_app_identity(project_root)
    except (FileNotFoundError, ValueError) as exc:
        outcome.update(ok=False, reason=f"读取版本信息失败: {exc}")
        return outcome
    outcome["version"] = identity

    try:
        app_id, app_key = credentials_from_env()
        java = check_java(child_env_with_path())
    except BuglyError as exc:
        outcome.update(ok=False, reason=str(exc))
        return outcome

    try:
        jar_path = get_jar_path(allow_download=allow_download)
    except BuglyError as exc:
        outcome.update(ok=False, reason=str(exc))
        return outcome
    if not jar_path:
        outcome.update(ok=False, reason="Bugly jar 工具不可用")
        return outcome

    _raw, data = read_build_profile(project_root)
    modules = module_entries(data, project_root)

    log("正在扫描符号表文件...", "STEP")
    so_dirs = find_debug_so_dirs(project_root, modules)
    mapping_files = find_mapping_files(project_root, modules)
    outcome["files"] = {"soDirs": so_dirs, "mappingFiles": mapping_files}

    if not so_dirs and not mapping_files:
        outcome.update(skipped=True, reason="未找到任何符号表文件（可能未开启混淆、无 native 代码）")
        return outcome

    symbol_dir, mapping_dir, has_symbol, has_mapping, tmp_base = prepare_upload_dirs(
        so_dirs, mapping_files
    )

    cmd = [
        java, "-jar", jar_path,
        "-appid", app_id,
        "-appkey", app_key,
        "-version", str(identity["versionName"]),
        "-platform", "Harmony",
        "-buildNo", str(identity["versionCode"]),
    ]
    if has_symbol:
        cmd.extend(["-inputSymbol", symbol_dir])
    if has_mapping:
        cmd.extend(["-inputMapping", mapping_dir])

    log(f"执行 Bugly 上传: -version {identity['versionName']} -buildNo {identity['versionCode']}", "STEP")
    env = child_env_with_path()
    env["LLVM_USE"] = "true"  # Harmony Dwarf 5 格式必须

    try:
        proc = subprocess.run(
            cmd, capture_output=True, text=True, env=env, timeout=900,
        )
        output = (proc.stdout or "") + (proc.stderr or "")
        return_code = proc.returncode
    except (OSError, subprocess.SubprocessError) as exc:
        outcome.update(ok=False, reason=f"调用 jar 失败: {exc}")
        return outcome
    finally:
        shutil.rmtree(tmp_base, ignore_errors=True)
        buglybin = Path(project_root) / "buglybin"
        if buglybin.exists():
            shutil.rmtree(buglybin, ignore_errors=True)

    tail = "\n".join(line for line in output.strip().splitlines() if line.strip())[-4000:]
    outcome["jarOutputTail"] = tail
    for line in tail.splitlines():
        level = "ERROR" if "##[error]" in line else "INFO" if "##[info]" in line else "INFO"
        log(f"  [jar] {line.strip()}", level)

    has_success = "上传成功" in output
    has_failure = ("上传符号表出错" in output or "上传失败" in output) and not has_success
    if has_success and not has_failure:
        return outcome
    if has_failure:
        outcome.update(ok=False, reason="Bugly jar 报告上传失败")
        return outcome
    if return_code == 0:
        return outcome
    outcome.update(ok=False, reason=f"Bugly jar 退出码 {return_code}")
    return outcome


def main():
    parser = argparse.ArgumentParser(description="上传鸿蒙符号表到 Bugly")
    parser.add_argument("--product", default="default")
    parser.add_argument("--strict", action="store_true")
    parser.add_argument("project_root", nargs="?", default=os.getcwd())
    args = parser.parse_args()

    project_root = os.path.abspath(args.project_root)
    load_bugly_env(project_root)
    strict = args.strict or os.environ.get("BUGLY_STRICT", "").upper() == "YES"

    log("=" * 60, "INFO")
    log("Bugly 符号表上传 - HarmonyOS", "STEP")
    log("=" * 60, "INFO")

    outcome = upload_symbols(project_root, args.product, strict=strict)
    if outcome.get("skipped"):
        if strict:
            log((outcome["reason"] or "无符号表") + "（严格模式，视为失败）", "ERROR")
            outcome["exitCode"] = 1
        else:
            log(outcome["reason"] or "已跳过符号表上传", "WARN")
            outcome["exitCode"] = 0
    elif outcome["ok"]:
        log("Bugly 符号表上传成功", "OK")
        outcome["exitCode"] = 0
    elif strict:
        log(outcome["reason"] or "符号表上传失败", "ERROR")
        outcome["exitCode"] = 1
    else:
        log((outcome["reason"] or "符号表上传失败") + "（非严格模式，不中断流程）", "WARN")
        outcome["exitCode"] = 0

    emit_result(outcome)
    sys.exit(outcome["exitCode"])


if __name__ == "__main__":
    main()
