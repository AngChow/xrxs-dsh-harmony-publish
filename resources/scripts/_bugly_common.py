#!/usr/bin/env python3
"""
_bugly_common.py - Bugly 符号表上传公共模块

集中处理:
1. 凭据读取（插件模式下只从子进程环境读取，禁读项目 .bugly_env）
2. Java 环境检查（优先 JAVA_HOME/bin/java）
3. Bugly jar 工具定位 / 自动下载（缓存到插件运行时目录）

安全约定:
- BUGLY_APP_KEY 只出现在子进程环境与 jar 参数中，不写日志
"""

import os
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path

import requests

from _harmony_common import child_env_with_path, load_dotenv_file, log, project_env_disabled

# ============================================================
# 常量
# ============================================================
BUGLY_JAR_VERSION = "v3.4.23"
BUGLY_JAR_DOWNLOAD_URL = (
    "https://bugly.tds.qq.com/docs/assets/files/"
    "buglyqq-upload-symbol-v3.4.23-b6beab55ae31e4b012d4cfe4bc113ba8.zip"
)
BUGLY_JAR_NAME = "buglyqq-upload-symbol.jar"

SCRIPT_DIR = Path(__file__).resolve().parent
RESOURCE_DIR = SCRIPT_DIR.parent
BUNDLED_JAR_PATH = RESOURCE_DIR / "tools" / BUGLY_JAR_NAME

CREDENTIAL_KEYS = ("BUGLY_APP_ID", "BUGLY_APP_KEY")


class BuglyError(RuntimeError):
    """Bugly 凭据、Java 或工具缺失。"""


# ============================================================
# 凭据
# ============================================================
def load_bugly_env(project_root=None):
    """仅独立 CLI 模式：从 project_root/.bugly_env 加载凭据。"""
    if project_env_disabled():
        return False
    candidates = []
    if project_root:
        candidates.append(Path(project_root) / ".bugly_env")
    else:
        cur = Path.cwd()
        candidates.extend(path / ".bugly_env" for path in [cur, *cur.parents])
    for candidate in candidates:
        if candidate.exists():
            for key, value in load_dotenv_file(candidate).items():
                os.environ.setdefault(key, value)
            return True
    return False


def credentials_from_env():
    """返回 (app_id, app_key)；缺失时抛 BuglyError（消息中只有变量名）。"""
    app_id = (os.environ.get("BUGLY_APP_ID") or "").strip()
    app_key = (os.environ.get("BUGLY_APP_KEY") or "").strip()
    missing = [key for key, value in {"BUGLY_APP_ID": app_id, "BUGLY_APP_KEY": app_key}.items() if not value]
    if missing:
        raise BuglyError("缺少 Bugly 凭据环境变量: " + ", ".join(missing))
    return app_id, app_key


# ============================================================
# Java
# ============================================================
def java_executable(env=None):
    """优先 JAVA_HOME/bin/java，其次 PATH 上的 java。返回绝对路径或 None。"""
    merged = env or os.environ
    java_home = merged.get("JAVA_HOME")
    if java_home:
        candidate = Path(java_home) / "bin" / "java"
        if candidate.exists():
            return str(candidate)
    found = shutil.which("java", path=merged.get("PATH"))
    return found


def check_java(env=None):
    """检查 Java 可用，返回版本行；不可用时抛 BuglyError。"""
    env = env if env is not None else os.environ
    java = java_executable(env)
    if not java:
        raise BuglyError("未找到 java 命令，请安装 Java 8+ 运行环境或配置 plainEnv.JAVA_HOME")
    try:
        probe = subprocess.run(
            [java, "-version"], capture_output=True, text=True, timeout=15,
            env=child_env_with_path(env),
        )
    except (OSError, subprocess.SubprocessError) as exc:
        raise BuglyError(f"Java 环境检查失败: {exc}") from exc
    if probe.returncode != 0:
        raise BuglyError("java -version 返回非零退出码")
    version_output = probe.stderr or probe.stdout
    for line in version_output.splitlines():
        if "version" in line:
            log(f"Java 环境: {line.strip()}", "OK")
            return java
    return java


# ============================================================
# jar 工具
# ============================================================
def cache_dir():
    return Path(
        os.environ.get("BUGLY_JAR_CACHE_DIR")
        or (Path.home() / ".dsh" / "harmony-publish" / "tools")
    )


def get_jar_path(allow_download=True):
    """
    定位 Bugly jar，按以下顺序：
      1. BUGLY_JAR_PATH 显式路径
      2. 插件自带 resources/tools/buglyqq-upload-symbol.jar
      3. 缓存目录 ~/.dsh/harmony-publish/tools（或 BUGLY_JAR_CACHE_DIR）
      4. BUGLY_JAR_SEARCH_DIRS 中列出的目录（冒号分隔，例如 Codex skill 的 tools 目录）
      5. 下载（BUGLY_JAR_URL 可覆盖）
    """
    explicit = os.environ.get("BUGLY_JAR_PATH")
    if explicit and Path(explicit).exists():
        log(f"使用 BUGLY_JAR_PATH 指定的 jar: {explicit}", "OK")
        return str(explicit)
    if BUNDLED_JAR_PATH.exists():
        log(f"使用插件自带 jar: {BUNDLED_JAR_PATH}", "OK")
        return str(BUNDLED_JAR_PATH)
    cached = cache_dir() / BUGLY_JAR_NAME
    if cached.exists():
        log(f"使用缓存的 jar: {cached}", "OK")
        return str(cached)
    for search_dir in (os.environ.get("BUGLY_JAR_SEARCH_DIRS") or "").split(os.pathsep):
        search_dir = search_dir.strip()
        if not search_dir:
            continue
        candidate = Path(search_dir) / BUGLY_JAR_NAME
        if candidate.exists():
            log(f"在 BUGLY_JAR_SEARCH_DIRS 中找到 jar: {candidate}", "OK")
            return str(candidate)
    if not allow_download:
        return None
    return download_jar(cached)


def download_jar(target):
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_dir = Path(tempfile.mkdtemp(prefix="bugly-tool-"))
    zip_path = tmp_dir / "bugly-symbol-tool.zip"
    try:
        url = os.environ.get("BUGLY_JAR_URL") or BUGLY_JAR_DOWNLOAD_URL
        log(f"未找到 jar 工具，正在下载 {BUGLY_JAR_VERSION}: {url}", "STEP")
        resp = requests.get(url, timeout=120, stream=True)
        resp.raise_for_status()
        with open(zip_path, "wb") as handle:
            for chunk in resp.iter_content(chunk_size=8 * 1024 * 1024):
                handle.write(chunk)
        log("下载完成，正在解压...", "STEP")
        with zipfile.ZipFile(zip_path, "r") as archive:
            archive.extractall(tmp_dir)
        jars = list(tmp_dir.rglob("*.jar"))
        if not jars:
            raise BuglyError("解压后未找到 jar 文件")
        shutil.copy2(jars[0], target)
        log(f"jar 工具已安装到: {target}", "OK")
        return str(target)
    except (requests.RequestException, zipfile.BadZipFile, OSError) as exc:
        raise BuglyError(
            f"下载 jar 工具失败: {exc}；"
            "可把 buglyqq-upload-symbol.jar 放到 ~/.dsh/harmony-publish/tools/，"
            "或用 plainEnv.BUGLY_JAR_PATH 指定本地 jar"
        ) from exc
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)
