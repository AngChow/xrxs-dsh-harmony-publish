#!/usr/bin/env python3
"""
build_and_submit.py - HarmonyOS 一条龙：签名切换 -> 版本校验 -> Release 构建
                      -> Bugly 符号表 -> 上传 AGC -> 提审

用法:
  # 仅构建（+ Bugly 符号表）
  python3 build_and_submit.py --mode buildOnly --remark "内部构建" <project_root>

  # 构建 + 上传 AGC（不提审）
  python3 build_and_submit.py --mode upload --remark "修复已知问题" <project_root>

  # 构建 + 上传 + 提审（双重安全锁：flag + HARMONY_CONFIRM_SUBMIT=YES）
  HARMONY_CONFIRM_SUBMIT=YES python3 build_and_submit.py \
      --mode submit --i-know-this-submits-to-production --remark "修复已知问题" <project_root>

  # 复用已签名 .app，跳过构建
  python3 build_and_submit.py --mode upload --app /path/to/xxx-signed.app <project_root>

选项:
  --mode {buildOnly,upload,submit}   发布模式（必填）
  --product <name>                   构建 product，默认 default
  --remark <text>                    提审备注 / 版本说明
  --app <path>                       已签名 .app，跳过构建
  --skip-bugly                       跳过 Bugly 符号表上传
  --bugly-optional                   符号表上传失败不阻塞（默认按严格处理）
  --skip-version-check               跳过 AGC 在架版本校验
  --new-features-json <path>         submit 必传：新版本特性逐语言 JSON（由宿主工具生成）
  --i-know-this-submits-to-production  submit 模式必需的安全锁

退出码:
  0 = 全流程成功（含被跳过的非阻塞步骤）
  1 = 任一步骤失败
  2 = submit 安全锁未满足（未做任何发布动作）
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

from _agc_common import (  # noqa: E402
    AgcError,
    bootstrap,
    language_configured,
    language_entries,
    load_agc_env,
    submit_app,
    update_new_features,
)
from _bugly_common import load_bugly_env  # noqa: E402
from _harmony_common import (  # noqa: E402
    child_env_with_path,
    discover_app_artifacts,
    emit_progress,
    emit_result,
    ensure_release_signing,
    log,
    read_app_identity,
    resolve_devecocli,
    run_command,
)
from check_version import check_version  # noqa: E402
from submit_review import SAFETY_ENV, SAFETY_ENV_VALUE, safety_lock_satisfied  # noqa: E402
from upload_app import upload_application  # noqa: E402
from upload_bugly_symbol import upload_symbols  # noqa: E402

STEP_TITLES = {
    "precheck": "工程与环境预检",
    "signing": "发布签名检查/切换",
    "version": "版本号校验",
    "build": "Release 构建",
    "bugly": "Bugly 符号表上传",
    "upload": "上传 AGC",
    "newFeatures": "新版本特性",
    "submit": "提交审核",
}


class StepFailure(RuntimeError):
    """某一步失败，携带步骤名。"""

    def __init__(self, step, message):
        super().__init__(message)
        self.step = step


def build_steps(mode, has_app):
    steps = [name for name in ("precheck", "signing")]
    if mode != "buildOnly":
        steps.append("version")
    if not has_app:
        steps.append("build")
    steps.append("bugly")
    if mode != "buildOnly":
        steps.append("upload")
    if mode == "submit":
        steps.append("newFeatures")
        steps.append("submit")
    return steps


def main():
    parser = argparse.ArgumentParser(description="鸿蒙打包/上传/提审一条龙", add_help=False)
    parser.add_argument("--mode", default="buildOnly", choices=["buildOnly", "upload", "submit"])
    parser.add_argument("--product", default="default")
    parser.add_argument("--remark", default="")
    parser.add_argument("--app", default=None)
    parser.add_argument("--skip-bugly", action="store_true")
    parser.add_argument("--bugly-optional", action="store_true")
    parser.add_argument("--skip-version-check", action="store_true")
    parser.add_argument("--new-features-json", default=None)
    parser.add_argument("--i-know-this-submits-to-production", dest="confirm", action="store_true")
    parser.add_argument("--help", "-h", action="store_true")
    parser.add_argument("project_root", nargs="?", default=os.getcwd())
    args = parser.parse_args()

    if args.help:
        print(__doc__)
        sys.exit(0)

    project_root = os.path.abspath(args.project_root)
    app_path = os.path.abspath(args.app) if args.app else None
    steps_order = build_steps(args.mode, app_path is not None)

    # 安全锁：submit 必须在做任何动作之前检查
    if args.mode == "submit" and not safety_lock_satisfied(args.confirm):
        log("安全锁未通过，已阻止提审（未做任何发布动作）", "ERROR")
        emit_result({
            "ok": False,
            "mode": args.mode,
            "projectRoot": project_root,
            "steps": [],
            "issues": ["安全锁未满足：需要命令行 flag 与 HARMONY_CONFIRM_SUBMIT=YES"],
            "exitCode": 2,
        })
        sys.exit(2)

    # 独立 CLI 使用时允许读项目本地 env；插件模式下这两个函数直接返回 False
    load_agc_env(project_root)
    load_bugly_env(project_root)

    env = child_env_with_path()

    result = {
        "ok": False,
        "mode": args.mode,
        "product": args.product,
        "projectRoot": project_root,
        "remark": args.remark,
        "steps": [],
        "issues": [],
        "warnings": [],
        "exitCode": 1,
    }

    def record(name, ok, started_ms, skipped=False, detail=None, extra=None):
        entry = {
            "name": name,
            "ok": ok,
            "skipped": skipped,
            "durationMs": int(time.time() * 1000 - started_ms),
        }
        if detail:
            entry["detail"] = detail
        if extra:
            entry.update(extra)
        result["steps"].append(entry)
        level = "OK" if ok else "ERROR"
        if skipped:
            level = "WARN"
        log(f"{STEP_TITLES.get(name, name)}: " + (detail or ("跳过" if skipped else "完成")), level)

    log("=" * 60, "INFO")
    log(f"鸿蒙发布流程开始 | mode={args.mode} product={args.product}", "STEP")
    log(f"项目目录: {project_root}", "INFO")
    log("=" * 60, "INFO")

    total = len(steps_order)

    def begin(name):
        index = steps_order.index(name) + 1
        emit_progress(name, f"[{index}/{total}] {STEP_TITLES.get(name, name)}")
        return int(time.time() * 1000)

    # ---------- 1. 预检 ----------
    started = begin("precheck")
    try:
        identity = read_app_identity(project_root)
        result["identity"] = identity
        cli = resolve_devecocli(env)
        result["devecocli"] = cli
        if app_path is None and not cli["ok"]:
            raise StepFailure("precheck", "devecocli 不可用；请配置 plainEnv.DEVECO_CLI 或安装 DevEco CLI")
        if app_path is not None and not os.path.exists(app_path):
            raise StepFailure("precheck", f"指定的 .app 不存在: {app_path}")
        record("precheck", True, started, detail=(
            f"{identity['bundleName']} v{identity['versionName']}({identity['versionCode']})"
        ), extra={"identity": identity})
    except (StepFailure, FileNotFoundError, ValueError) as exc:
        record("precheck", False, started, detail=str(exc))
        result["issues"].append(str(exc))
        return finish(result)

    # ---------- 2. 签名 ----------
    started = begin("signing")
    signing = ensure_release_signing(project_root, args.product, apply=True)
    result["signing"] = signing
    if not signing["ok"]:
        record("signing", False, started, detail="; ".join(signing["issues"]))
        result["issues"].extend(signing["issues"])
        return finish(result)
    record(
        "signing", True, started,
        detail="已切换为发布签名" if signing["changed"] else "已是发布签名",
        extra={k: signing[k] for k in ("mode", "from", "to", "changed")},
    )

    # ---------- 3. 版本 ----------
    if "version" in steps_order:
        started = begin("version")
        if args.skip_version_check:
            record("version", True, started, skipped=True, detail="按请求跳过版本校验")
        else:
            version = check_version(project_root)
            result["version"] = version
            for message in version["messages"]:
                log(message, "INFO")
            if not version["ok"]:
                record("version", False, started, detail="; ".join(version["messages"]))
                result["issues"].extend(version["messages"])
                return finish(result, exit_code=version["exitCode"] or 1)
            record("version", True, started, detail=version["messages"][-1] if version["messages"] else "通过")

    # ---------- 4. 构建 ----------
    if "build" in steps_order:
        started = begin("build")
        cli = resolve_devecocli(env)
        if not cli["ok"]:
            record("build", False, started, detail="devecocli 不可用")
            result["issues"].append("devecocli 不可用")
            return finish(result)
        build_argv = [cli["path"], "build", "--product", args.product, "--build-mode", "release"]
        log("执行: " + " ".join(build_argv), "STEP")
        try:
            return_code = run_command(build_argv, env=env, timeout=60 * 60, cwd=project_root)
        except Exception as exc:  # noqa: BLE001 - 构建失败一律作为步骤失败
            record("build", False, started, detail=f"构建命令失败: {exc}")
            result["issues"].append(f"构建失败: {exc}")
            return finish(result)
        if return_code != 0:
            record("build", False, started, detail=f"devecocli 退出码 {return_code}")
            result["issues"].append(f"devecocli 构建失败（退出码 {return_code}）")
            return finish(result)
        app_path = pick_artifact(project_root, args.product, started)
        if not app_path:
            record("build", False, started, detail="构建成功但未找到 *-signed.app 产物")
            result["issues"].append("未找到构建产物 *-signed.app")
            return finish(result)
        record("build", True, started, detail=os.path.basename(app_path), extra={"appPath": app_path})

    result["appPath"] = app_path

    # ---------- 5. Bugly 符号表 ----------
    started = begin("bugly")
    if args.skip_bugly:
        record("bugly", True, started, skipped=True, detail="按策略跳过符号表上传")
    else:
        bugly = upload_symbols(
            project_root, args.product, strict=not args.bugly_optional, allow_download=True,
        )
        result["bugly"] = bugly
        if bugly.get("skipped"):
            if not args.bugly_optional:
                record("bugly", False, started, detail=(bugly.get("reason") or "无符号表") + "（required 策略）")
                result["issues"].append("未找到可上传的符号表文件，但插件策略要求上传")
                return finish(result)
            record("bugly", True, started, skipped=True, detail=bugly.get("reason") or "无符号表")
        elif bugly.get("ok"):
            record("bugly", True, started, detail="符号表上传成功")
        else:
            record("bugly", False, started, detail=bugly.get("reason") or "符号表上传失败")
            result["issues"].append("Bugly 符号表上传失败: " + str(bugly.get("reason")))
            return finish(result)

    # ---------- 6. 上传 AGC ----------
    if "upload" in steps_order:
        started = begin("upload")
        try:
            app_id, _client_id, _token, headers = bootstrap()
            upload = upload_application(project_root, app_path, app_id, headers)
            result["upload"] = upload
            record(
                "upload", True, started,
                detail=f"packageId={upload.get('packageId') or 'n/a'}",
                extra={"packageId": upload.get("packageId"), "objectId": upload.get("objectId")},
            )
        except AgcError as exc:
            record("upload", False, started, detail=str(exc))
            result["issues"].append(f"上传 AGC 失败: {exc}")
            return finish(result)

    # ---------- 7. 新版本特性 ----------
    if "newFeatures" in steps_order:
        started = begin("newFeatures")
        if not args.new_features_json:
            record("newFeatures", False, started, detail="缺少 --new-features-json")
            result["issues"].append("提审必须提供新版本特性（newFeatures），否则 AGC 会拒绝提交")
            return finish(result)
        try:
            app_id, _client_id, _token, headers = bootstrap()
            outcome = apply_new_features(app_id, headers, args.new_features_json)
            result["newFeatures"] = outcome
            if outcome["failed"]:
                detail = "写入失败: " + "; ".join(outcome["failed"])
                record("newFeatures", False, started, detail=detail)
                result["issues"].append("新版本特性写入失败: " + "; ".join(outcome["failed"]))
                return finish(result)
            skipped = outcome["skipped"]
            detail = f"已写入 {len(outcome['written'])} 种语言"
            if skipped:
                detail += f"；AGC 未配置、已跳过: {', '.join(skipped)}"
            record("newFeatures", True, started, detail=detail)
        except AgcError as exc:
            record("newFeatures", False, started, detail=str(exc))
            result["issues"].append(f"新版本特性写入失败: {exc}")
            return finish(result)

    # ---------- 8. 提审 ----------
    if "submit" in steps_order:
        started = begin("submit")
        try:
            app_id, _client_id, _token, headers = bootstrap()
            submit = submit_app(app_id, headers, args.remark)
            result["submit"] = submit
            if not submit.get("ok"):
                record("submit", False, started, detail=submit.get("message") or "提交失败")
                result["issues"].append("提审失败: " + str(submit.get("message")))
                return finish(result)
            record("submit", True, started, detail=f"ret.code={submit.get('retCode')}")
        except AgcError as exc:
            record("submit", False, started, detail=str(exc))
            result["issues"].append(f"提审失败: {exc}")
            return finish(result)

    log("全流程完成", "OK")
    return finish(result, exit_code=0)


def pick_artifact(project_root, product, build_started_ms):
    """构建后定位产物：优先 mtime 不早于构建开始的产物。"""
    candidates = discover_app_artifacts(project_root, product_name=product)
    if not candidates:
        return None
    fresh = []
    for candidate in candidates:
        try:
            if os.path.getmtime(candidate) * 1000 >= build_started_ms - 60_000:
                fresh.append(candidate)
        except OSError:
            continue
    if fresh:
        return fresh[0]
    log(
        "未发现构建后新生成的 .app，回退到最近一次产物: " + candidates[0],
        "WARN",
    )
    return candidates[0]


def finish(result, exit_code=None):
    result["ok"] = not result["issues"]
    if exit_code is not None:
        result["exitCode"] = exit_code
    else:
        result["exitCode"] = 0 if result["ok"] else 1
    emit_result(result)
    sys.exit(result["exitCode"])


def apply_new_features(app_id, headers, payload_path):
    """
    逐语言写入 newFeatures，以 **AGC 上实际配置的语言清单** 为目标集合。

    profile 的 `newFeatures.languages` 只是内置译文的覆盖范围：AGC 侧语言增减
    （例如后来加了 en-GB / zh-HK）时若仍按 profile 写，`app-submit` 会报
    `newFeatures is necessary!`。因此这里：

    1. 用 `app-info.languages` 取 AGC 真实语言清单（拿不到时退回逐个探测的旧路径）；
    2. 每个语言取译文：profile translations → 默认文案模式的 fallbackTranslations；
       两处都没有就直接 fail-closed 并列出缺译文的语言，绝不把中文原文塞进外语；
    3. 写完后重新读取 AGC 复验，仍有空值即视为失败，由调用方阻断提审。
    """
    log("正在读取新版本特性配置...", "STEP")
    try:
        with open(payload_path, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, ValueError) as exc:
        raise AgcError(f"读取新版本特性配置失败: {exc}") from exc

    translations = payload.get("translations") or {}
    languages = payload.get("languages") or list(translations.keys())
    fallback = payload.get("fallbackTranslations") or {}
    if not isinstance(translations, dict) or not translations:
        raise AgcError("新版本特性配置缺少 translations")

    entries = language_entries(app_id, headers)
    targets = [lang for lang, _features in entries]
    if not targets:
        # 理论上不会发生：AGC 一定返回语言清单。兜底走逐个探测的旧路径。
        log("AGC 未返回语言清单，退回逐语言探测", "WARN")
        targets = [lang for lang in languages if language_configured(app_id, headers, lang)]
    skipped = [lang for lang in languages if lang not in targets]
    if skipped:
        log("AGC 未配置这些语言，跳过新版本特性写入: " + ", ".join(skipped), "WARN")

    written, failed, missing = [], [], []
    for lang in targets:
        text = str(translations.get(lang) or fallback.get(lang) or "").strip()
        if not text:
            missing.append(lang)
            continue
        try:
            log(f"正在写入 {lang} 新版本特性...", "STEP")
            update_new_features(app_id, headers, lang, text)
            written.append(lang)
            log(f"{lang} 新版本特性写入成功", "OK")
        except AgcError as exc:
            failed.append(f"{lang}: {exc}")

    if missing:
        raise AgcError(
            "AGC 已配置这些语言但缺少新版本特性译文: "
            + ", ".join(missing)
            + "（在 profile 的 newFeatures.translations 里补充，"
              "或用 newFeaturesMode=custom 传入全量译文）"
        )
    if not failed:
        # 写后复验：AGC 是唯一真相源，任何一条为空都会让提审被拒
        remaining = [lang for lang, features in language_entries(app_id, headers) if not features]
        if remaining:
            failed.append("写入后仍为空: " + ", ".join(remaining))

    return {"written": written, "skipped": skipped, "failed": failed}


if __name__ == "__main__":
    main()
