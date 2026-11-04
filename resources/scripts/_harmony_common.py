#!/usr/bin/env python3
"""
_harmony_common.py - DSH xrxs-harmony-publish 插件的 HarmonyOS 项目公共模块

集中处理:
1. 进度/结果协议标记（供 plugin_runner.py 与 DSH 侧识别）
2. JSON5 解析（build-profile.json5 / app.json5）
3. 应用标识读取（bundleName / versionName / versionCode）
4. Module / Product 枚举
5. 签名配置检查与「调试 -> 发布」切换（双签名配置优先，单签名配置按路径关键词兜底）
6. 发布证书/Profile 定位
7. 构建产物（*-signed.app）发现
8. 子进程 PATH 补全（devecocli 依赖 node，Java 工具依赖 java）

安全约定:
- 本模块**不读取**任何凭据文件；凭据由 DSH 侧解析后经子进程环境注入
- 项目本地明文凭据文件（.agc_env / .bugly_env）在插件驱动的运行中一律禁用
"""

import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

# ============================================================
# 协议标记
# ============================================================
PROGRESS_PREFIX = "@@HARMONY_PUBLISH_PROGRESS@@"
RESULT_PREFIX = "@@HARMONY_PUBLISH_RESULT@@"

# ============================================================
# 常量
# ============================================================
RELEASE_KEYWORDS = ["发布", "Release", "release"]
DEBUG_KEYWORDS = ["调试", "Debug", "debug"]

DEFAULT_ARTIFACT_GLOB = "**/build/outputs/**/*-signed.app"

#: 插件驱动运行时必须设置，脚本侧据此禁用项目本地明文凭据文件
PROJECT_ENV_GUARD = "HARMONY_PUBLISH_DISABLE_PROJECT_ENV"

#: 兜底 PATH（devecocli 依赖 node；Bugly 工具依赖 java）
BASE_PATH_DIRS = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
]


# ============================================================
# 日志 / 协议输出
# ============================================================
def log(msg, level="INFO"):
    """人工日志写 stderr（不污染结构化结果），带简单颜色。"""
    colors = {
        "INFO": "\033[36m", "OK": "\033[32m", "WARN": "\033[33m",
        "ERROR": "\033[31m", "STEP": "\033[35m",
    }
    color = colors.get(level, "")
    reset = "\033[0m" if color else ""
    print(f"{color}[{level}]{reset} {msg}", file=sys.stderr, flush=True)


def emit_progress(step, message):
    """输出结构化进度标记；plugin_runner 会剥离该行并转成 job 进度。"""
    payload = {"step": str(step), "message": str(message)}
    print(PROGRESS_PREFIX + " " + json.dumps(payload, ensure_ascii=False), flush=True)


def emit_result(payload):
    """输出结构化结果标记（每次运行最后一行）。"""
    print(RESULT_PREFIX + " " + json.dumps(payload, ensure_ascii=False), flush=True)


def project_env_disabled():
    """插件驱动运行时为 True：禁止读取项目本地明文凭据文件。"""
    return os.environ.get(PROJECT_ENV_GUARD, "").strip().lower() in ("1", "true", "yes")


def load_dotenv_file(path):
    """
    解析 KEY=VALUE 形式的 env 文件，返回 {KEY: VALUE}。
    仅在非插件模式（独立 CLI 使用）下由调用方使用。
    """
    values = {}
    try:
        text = Path(path).read_text(encoding="utf-8")
    except OSError:
        return values
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:].strip()
        if "=" not in line:
            continue
        key, _, value = line.partition("=")
        values[key.strip()] = value.strip().strip('"').strip("'")
    return values


# ============================================================
# JSON5
# ============================================================
def strip_json5(text):
    """去除 JSON5 注释与尾逗号（项目文件里常见的写法）。"""
    text = re.sub(r"/\*.*?\*/", "", text, flags=re.DOTALL)
    text = re.sub(r"//[^\n]*", "", text)
    text = re.sub(r",\s*([}\]])", r"\1", text)
    return text


def parse_json5_text(text):
    return json.loads(strip_json5(text))


def read_json5_file(path):
    return parse_json5_text(Path(path).read_text(encoding="utf-8"))


# ============================================================
# 项目结构
# ============================================================
def build_profile_path(project_root):
    return Path(project_root) / "build-profile.json5"


def app_json5_path(project_root):
    return Path(project_root) / "AppScope" / "app.json5"


def read_build_profile(project_root):
    """返回 (raw_text, parsed_data_or_None)。解析失败不抛异常，由调用方判定。"""
    path = build_profile_path(project_root)
    if not path.exists():
        return None, None
    raw = path.read_text(encoding="utf-8")
    try:
        data = parse_json5_text(raw)
    except json.JSONDecodeError as exc:
        log(f"build-profile.json5 解析失败: {exc}", "WARN")
        return raw, None
    return raw, data


def read_app_identity(project_root):
    """
    读取 bundleName / versionName / versionCode。
    优先 AppScope/app.json5，兜底 entry/src/main/module.json5。
    """
    candidates = [
        app_json5_path(project_root),
        Path(project_root) / "entry" / "src" / "main" / "module.json5",
    ]
    for candidate in candidates:
        if not candidate.exists():
            continue
        data = read_json5_file(candidate)
        app = data.get("app", data)
        return {
            "file": str(candidate),
            "bundleName": app.get("bundleName", ""),
            "versionName": str(app.get("versionName", "0.0.0")),
            "versionCode": int(app.get("versionCode", 0) or 0),
        }
    raise FileNotFoundError(
        "找不到 AppScope/app.json5；请确认这是 HarmonyOS 工程根目录"
    )


def product_entries(data):
    if not data:
        return []
    return list((data.get("app", {}) or {}).get("products", []) or [])


def module_entries(data, project_root):
    """返回 [{name, srcPath}]；解析不到时按 entry 兜底。"""
    modules = []
    for entry in (data or {}).get("modules", []) or []:
        name = entry.get("name", "")
        if name:
            modules.append({"name": name, "srcPath": entry.get("srcPath", name)})
    if not modules:
        modules = [{"name": "entry", "srcPath": "entry"}]
    return modules


def find_product(data, product_name):
    for entry in product_entries(data):
        if entry.get("name") == product_name:
            return entry
    return None


def signing_configs(data):
    configs = (data or {}).get("app", {}).get("signingConfigs", []) or []
    return {cfg.get("name", f"config-{index}"): cfg for index, cfg in enumerate(configs)}


# ============================================================
# 签名材料定位
# ============================================================
def find_asset_in_dir(directory, suffix, keywords):
    """在目录（含一层子目录）中查找文件名/子目录名含 keywords 的指定后缀文件。"""
    base = Path(directory)
    if not base.is_dir():
        return None
    try:
        entries = sorted(base.iterdir())
    except OSError:
        return None
    for entry in entries:
        if entry.is_dir() and any(kw in entry.name for kw in keywords):
            try:
                for candidate in sorted(entry.iterdir()):
                    if candidate.is_file() and candidate.suffix == suffix and not candidate.name.startswith("."):
                        return str(candidate)
            except OSError:
                continue
    for entry in entries:
        if entry.is_file() and entry.suffix == suffix and any(kw in entry.name for kw in keywords):
            return str(entry)
    return None


def resolve_release_material(env=None):
    """
    定位发布 Profile (.p7b) 与发布证书 (.cer)。
    优先级: 环境变量显式路径 > HARMONY_KEYSTORE_DIR 下按关键词扫描 > 默认 keystore 目录。
    """
    env = env or os.environ
    profile_path = env.get("HARMONY_RELEASE_PROFILE") or None
    cert_path = env.get("HARMONY_RELEASE_CERT") or None
    source = "plainEnv" if (profile_path or cert_path) else None

    keystore_dir = env.get("HARMONY_KEYSTORE_DIR") or os.path.expanduser("~/develop/keystore/harmony")
    if not profile_path:
        profile_path = find_asset_in_dir(keystore_dir, ".p7b", RELEASE_KEYWORDS)
        source = source or ("keystore-scan" if profile_path else None)
    if not cert_path:
        cert_path = find_asset_in_dir(keystore_dir, ".cer", RELEASE_KEYWORDS)
        source = source or ("keystore-scan" if cert_path else None)

    return {
        "profile": profile_path,
        "cert": cert_path,
        "source": source,
        "keystoreDir": keystore_dir,
    }


def _looks_debug(material):
    paths = " ".join(str(value) for value in material.values() if isinstance(value, str))
    return any(kw in paths for kw in DEBUG_KEYWORDS)


def _looks_release(material):
    paths = " ".join(str(value) for value in material.values() if isinstance(value, str))
    return any(kw in paths for kw in RELEASE_KEYWORDS)


def _config_kind(cfg):
    """判定单个签名配置是 debug / release / unknown（名称优先，路径兜底）。"""
    name = str((cfg or {}).get("name", ""))
    material = (cfg or {}).get("material", {}) or {}
    if any(kw in name for kw in DEBUG_KEYWORDS):
        return "debug"
    if any(kw in name for kw in RELEASE_KEYWORDS):
        return "release"
    has_debug = _looks_debug(material)
    has_release = _looks_release(material)
    if has_debug and not has_release:
        return "debug"
    if has_release and not has_debug:
        return "release"
    return "unknown"


# ============================================================
# 签名检查 / 切换
# ============================================================
def inspect_signing(project_root, product_name="default"):
    """
    只读检查当前签名配置，返回结构化结论（绝不修改文件）。
    """
    raw, data = read_build_profile(project_root)
    result = {
        "mode": "unknown",
        "product": product_name,
        "activeConfig": None,
        "activeKind": "unknown",
        "releaseConfig": None,
        "needsSwitch": False,
        "material": None,
        "issues": [],
    }
    if raw is None:
        result["issues"].append(f"找不到 build-profile.json5: {build_profile_path(project_root)}")
        return result

    release_material = resolve_release_material()

    if data is None:
        # 解析失败：退回单签名配置的路径关键词判断
        result["mode"] = "single"
        kinds = []
        for key in ("profile", "certpath", "storeFile"):
            match = re.search(r'"%s"\s*:\s*"([^"]+)"' % key, raw)
            if match:
                kinds.append(match.group(1))
        joined = " ".join(kinds)
        has_debug = any(kw in joined for kw in DEBUG_KEYWORDS)
        has_release = any(kw in joined for kw in RELEASE_KEYWORDS)
        result["activeKind"] = "debug" if has_debug and not has_release else (
            "release" if has_release and not has_debug else "unknown"
        )
        result["needsSwitch"] = result["activeKind"] == "debug"
        result["material"] = release_material
        if result["activeKind"] == "debug" and not (release_material["profile"] and release_material["cert"]):
            result["issues"].append(
                "当前为调试签名，但未找到发布 Profile/.p7b 与发布证书/.cer；"
                "请配置 plainEnv.HARMONY_RELEASE_PROFILE / HARMONY_RELEASE_CERT 或 HARMONY_KEYSTORE_DIR"
            )
        return result

    configs = signing_configs(data)
    product = find_product(data, product_name)
    if product is None:
        names = [entry.get("name") for entry in product_entries(data)]
        result["issues"].append(
            f"build-profile.json5 中找不到 product \"{product_name}\"；已配置 products: {names}"
        )
        return result

    active_name = product.get("signingConfig")
    result["mode"] = "dual" if len(configs) > 1 else "single"
    result["activeConfig"] = active_name
    result["material"] = release_material

    if active_name and active_name in configs:
        result["activeKind"] = _config_kind(configs[active_name])
        release_candidates = [
            name for name, cfg in configs.items()
            if _config_kind(cfg) == "release" and name != active_name
        ]
        if result["activeKind"] != "release":
            result["releaseConfig"] = release_candidates[0] if release_candidates else None
            result["needsSwitch"] = True
            if not release_candidates:
                result["issues"].append(
                    "当前签名配置不是发布配置，且 signingConfigs 中没有可用的发布配置"
                )
        return result

    # products 没有引用 signingConfig：按单签名配置处理
    result["mode"] = "single"
    if configs:
        first_name = next(iter(configs))
        kind = _config_kind(configs[first_name])
        result["activeConfig"] = first_name
        result["activeKind"] = kind
        if kind == "debug":
            result["needsSwitch"] = True
        elif kind == "unknown":
            result["issues"].append("无法判断当前签名配置是调试还是发布，请人工确认 build-profile.json5")
        return result

    if product and isinstance(product.get("signingConfig"), dict):
        material = product["signingConfig"].get("material", {}) or {}
        if _looks_debug(material) and not _looks_release(material):
            result["activeKind"] = "debug"
            result["needsSwitch"] = True
        elif _looks_release(material) and not _looks_debug(material):
            result["activeKind"] = "release"

    # 最终兜底：直接扫描文本里的 profile / certpath 路径关键词
    if result["activeKind"] == "unknown":
        paths = []
        for key in ("profile", "certpath", "storeFile"):
            match = re.search(r'"%s"\s*:\s*"([^"]+)"' % key, raw)
            if match:
                paths.append(match.group(1))
        joined = " ".join(paths)
        has_debug = any(kw in joined for kw in DEBUG_KEYWORDS)
        has_release = any(kw in joined for kw in RELEASE_KEYWORDS)
        if has_debug and not has_release:
            result["activeKind"] = "debug"
            result["needsSwitch"] = True
        elif has_release and not has_debug:
            result["activeKind"] = "release"

    if result["activeKind"] == "unknown":
        result["issues"].append("无法判断当前签名配置是调试还是发布，请人工确认 build-profile.json5")
    return result


def _object_spans(text, start):
    """
    从 start（应为数组 `[` 之后）开始扫描，返回该数组内每个顶层 `{...}` 的 (begin, end)。
    只做字符串感知的花括号配对，容忍注释与任意空白。
    """
    spans = []
    depth = 0
    in_string = False
    escaped = False
    begin = None
    index = start
    length = len(text)
    while index < length:
        char = text[index]
        if in_string:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == '"':
                in_string = False
        else:
            if char == '"':
                in_string = True
            elif char == "{":
                if depth == 0:
                    begin = index
                depth += 1
            elif char == "}":
                if depth > 0:
                    depth -= 1
                    if depth == 0 and begin is not None:
                        spans.append((begin, index))
                        begin = None
            elif char == "]" and depth == 0:
                break
        index += 1
    return spans


def _replace_product_signing_config(raw, product_name, new_name):
    """
    只替换 products 数组中目标 product 的 signingConfig 值，其他 product 不受影响。
    返回 (new_raw, replaced_bool)。
    """
    products_match = re.search(r'"products"\s*:\s*\[', raw)
    if not products_match:
        return raw, False
    spans = _object_spans(raw, products_match.end())
    name_pattern = re.compile(r'"name"\s*:\s*"' + re.escape(product_name) + r'"')
    config_pattern = re.compile(r'("signingConfig"\s*:\s*")([^"]*)(")')
    for begin, end in spans:
        block = raw[begin:end + 1]
        if not name_pattern.search(block):
            continue
        if not config_pattern.search(block):
            continue
        new_block = config_pattern.sub(
            lambda match: f'{match.group(1)}{new_name}{match.group(3)}', block, count=1,
        )
        return raw[:begin] + new_block + raw[end + 1:], new_block != block
    return raw, False


def ensure_release_signing(project_root, product_name="default", apply=False):
    """
    确保 products[product_name].signingConfig 指向发布配置。

    双签名配置：把目标 product 的 signingConfig 从调试配置名切换为发布配置名。
    单签名配置：把 profile / certpath 替换为发布证书路径（storeFile 不变）。
    """
    inspection = inspect_signing(project_root, product_name)
    out = {
        "ok": not inspection["issues"],
        "changed": False,
        "applied": False,
        "mode": inspection["mode"],
        "product": product_name,
        "from": inspection["activeConfig"] or inspection["activeKind"],
        "to": inspection["activeConfig"] or inspection["activeKind"],
        "notes": [],
        "issues": list(inspection["issues"]),
    }
    if inspection["issues"]:
        out["ok"] = False
        return out
    if not inspection["needsSwitch"]:
        out["notes"].append("签名配置已是发布配置，无需切换")
        return out

    raw, data = read_build_profile(project_root)
    if raw is None:
        out["ok"] = False
        out["issues"].append("找不到 build-profile.json5")
        return out

    if inspection["mode"] == "dual" and inspection["releaseConfig"]:
        old_name = inspection["activeConfig"]
        new_name = inspection["releaseConfig"]
        # 优先只改目标 product 的 signingConfig（多个 product 共用同一调试配置名也安全）
        new_raw, replaced = _replace_product_signing_config(raw, product_name, new_name)
        if not replaced:
            # 兜底：只有当旧值在整个文件中唯一时才允许全量替换
            pattern = re.compile(
                r'("signingConfig"\s*:\s*")' + re.escape(str(old_name)) + r'(")'
            )
            matches = pattern.findall(raw)
            if len(matches) == 1:
                new_raw = pattern.sub(lambda m: f'{m.group(1)}{new_name}{m.group(2)}', raw)
                replaced = True
        if not replaced:
            out["ok"] = False
            out["issues"].append(
                "无法安全定位 products 数组中目标 product 的 signingConfig 字段；"
                f'请手动把 "{product_name}" 的 signingConfig 改为 "{new_name}"'
            )
            return out
        out["to"] = new_name
        out["notes"].append(f'products["{product_name}"].signingConfig: {old_name} -> {new_name}')
    else:
        material = resolve_release_material()
        if not (material["profile"] and material["cert"]):
            out["ok"] = False
            out["issues"].append(
                "当前为调试签名，但未找到发布 Profile/.p7b 与发布证书/.cer；"
                "请配置 plainEnv.HARMONY_RELEASE_PROFILE / HARMONY_RELEASE_CERT 或 HARMONY_KEYSTORE_DIR"
            )
            return out
        new_raw = re.sub(
            r'("profile"\s*:\s*")([^"]+)(")',
            lambda m: f'{m.group(1)}{material["profile"]}{m.group(3)}',
            raw,
        )
        new_raw = re.sub(
            r'("certpath"\s*:\s*")([^"]+)(")',
            lambda m: f'{m.group(1)}{material["cert"]}{m.group(3)}',
            new_raw,
        )
        if new_raw == raw:
            out["ok"] = False
            out["issues"].append("未在 build-profile.json5 中找到 profile / certpath 字段，无法自动切换")
            return out
        out["notes"].append(f'profile -> {material["profile"]}')
        out["notes"].append(f'certpath -> {material["cert"]}')
        out["notes"].append("storeFile 未修改（调试与发布共用同一 .p12 密钥库）")

    out["changed"] = new_raw != raw
    if apply and out["changed"]:
        build_profile_path(project_root).write_text(new_raw, encoding="utf-8")
        out["applied"] = True
        log("已切换为发布签名配置（build-profile.json5 已修改）", "OK")
    elif out["changed"]:
        out["notes"].append("dry-run：未写回 build-profile.json5")
    return out


# ============================================================
# 构建产物发现
# ============================================================
def discover_app_artifacts(project_root, pattern=DEFAULT_ARTIFACT_GLOB, product_name=None):
    """
    按 glob 发现 *-signed.app，按 mtime 倒序返回。
    优先匹配包含 product 名的产物，排除 intermediates 目录。
    """
    root = Path(project_root)
    glob_pattern = pattern or DEFAULT_ARTIFACT_GLOB
    candidates = []
    try:
        for path in root.glob(glob_pattern):
            if not path.is_file():
                continue
            if "intermediates" in path.parts:
                continue
            candidates.append(path)
    except (OSError, ValueError) as exc:
        log(f"扫描构建产物失败: {exc}", "WARN")
        return []

    def sort_key(path):
        preferred = 0
        if product_name and product_name in path.name:
            preferred = 1
        try:
            mtime = path.stat().st_mtime
        except OSError:
            mtime = 0
        return (preferred, mtime)

    return [str(path) for path in sorted(candidates, key=sort_key, reverse=True)]


# ============================================================
# 子进程环境 / 工具定位
# ============================================================
def child_env_with_path(env=None, extra_dirs=None):
    """在给定环境上补齐 PATH（devecocli 需要 node，Bugly 需要 java）。"""
    merged = dict(os.environ)
    merged.update(env or {})
    dirs = []
    for value in (extra_dirs or []):
        if value:
            dirs.append(value)
    for key in ("DEVECO_HOME",):
        value = merged.get(key)
        if value:
            dirs.append(os.path.join(value, "bin"))
            dirs.append(value)
    java_home = merged.get("JAVA_HOME")
    if java_home:
        dirs.append(os.path.join(java_home, "bin"))
    cli = merged.get("DEVECO_CLI")
    if cli and os.path.isabs(cli):
        dirs.append(os.path.dirname(cli))
    dirs.extend(BASE_PATH_DIRS)
    current = merged.get("PATH", "")
    if current:
        dirs.extend(current.split(os.pathsep))
    seen = []
    for directory in dirs:
        if directory and directory not in seen:
            seen.append(directory)
    merged["PATH"] = os.pathsep.join(seen)
    return merged


def which(command, env=None):
    search_path = (env or os.environ).get("PATH")
    return shutil.which(command, path=search_path)


def resolve_devecocli(env=None):
    """
    定位 devecocli。返回 {ok, command, path, version}。
    plainEnv.DEVECO_CLI 可以是绝对路径，也可以是 PATH 上的命令名。
    """
    env = env or os.environ
    command = env.get("DEVECO_CLI") or "devecocli"
    resolved = command if os.path.isabs(command) else which(command, env)
    info = {"ok": False, "command": command, "path": resolved, "version": None}
    if not resolved or not os.path.exists(resolved):
        return info
    info["ok"] = True
    try:
        probe = subprocess.run(
            [resolved, "--version"], capture_output=True, text=True, timeout=20,
            env=child_env_with_path(env),
        )
        text = (probe.stdout or probe.stderr or "").strip()
        info["version"] = text.splitlines()[0] if text else None
    except (OSError, subprocess.SubprocessError):
        info["version"] = None
    return info


def run_command(argv, env=None, timeout=600, cwd=None):
    """运行子进程并实时把输出写到 stderr（供人工日志），返回 returncode。"""
    with subprocess.Popen(
        argv,
        cwd=cwd,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        errors="replace",
        bufsize=1,
    ) as proc:
        assert proc.stdout is not None
        for line in proc.stdout:
            print(line.rstrip("\n"), file=sys.stderr, flush=True)
        return proc.wait(timeout=timeout)


def now_ms():
    return int(time.time() * 1000)
