#!/usr/bin/env python3
"""
_agc_common.py - AppGallery Connect Publishing API 公共模块

集中处理:
1. 凭据读取（插件模式下**只**从子进程环境读取，绝不再读项目 .agc_env）
2. Access Token 获取
3. 通用请求头 / 403 诊断提示
4. app-info / upload-url / app-package-info / app-submit 端点封装

安全约定:
- 凭据值只存在于进程环境与本模块内存中，不写日志、不写 argv
- 插件驱动运行时（HARMONY_PUBLISH_DISABLE_PROJECT_ENV=1）禁用 .agc_env 自动加载
"""

import hashlib
import json
import os
import sys
import time
from pathlib import Path

import requests

from _harmony_common import load_dotenv_file, log, project_env_disabled

# ============================================================
# 常量
# ============================================================
API_BASE = "https://connect-api.cloud.huawei.com"
TOKEN_URL = f"{API_BASE}/api/oauth2/v1/token"

APP_INFO_URL = f"{API_BASE}/api/publish/v3/app-info"
APP_PACKAGE_INFO_URL = f"{API_BASE}/api/publish/v3/app-package-info"
APP_SUBMIT_URL = f"{API_BASE}/api/publish/v3/app-submit"
APP_LANGUAGE_INFO_URL = f"{API_BASE}/api/publish/v3/app-language-info"
UPLOAD_URL_ENDPOINT = f"{API_BASE}/api/publish/v2/upload-url/for-obs"

#: 软件包仍在编译时的业务错误码，需要轮询重试
PKG_COMPILING_CODES = {204144719}

#: 查询应用信息时「该语言未在 AGC 配置」的业务错误码
LANGUAGE_NOT_EXIST_CODE = 204144653

CREDENTIAL_KEYS = ("AGC_APP_ID", "AGC_CLIENT_ID", "AGC_CLIENT_SECRET")


class AgcError(RuntimeError):
    """AGC 调用失败（凭据缺失、HTTP 错误、业务错误码）。"""


# ============================================================
# 凭据
# ============================================================
def load_agc_env(project_root=None):
    """
    仅独立 CLI 模式：从 project_root/.agc_env 加载凭据。
    插件驱动运行时直接返回 False（凭据由 DSH 注入环境）。
    """
    if project_env_disabled():
        return False
    candidates = []
    if project_root:
        candidates.append(Path(project_root) / ".agc_env")
    else:
        cur = Path.cwd()
        candidates.extend(path / ".agc_env" for path in [cur, *cur.parents])
    for candidate in candidates:
        if candidate.exists():
            for key, value in load_dotenv_file(candidate).items():
                os.environ.setdefault(key, value)
            return True
    return False


def credentials_from_env():
    """返回 (app_id, client_id, client_secret)，缺失时抛 AgcError。"""
    values = {key: (os.environ.get(key) or "").strip() for key in CREDENTIAL_KEYS}
    missing = [key for key, value in values.items() if not value]
    if missing:
        raise AgcError(
            "缺少 AGC 凭据环境变量: " + ", ".join(missing)
            + "（插件模式下请配置 profile 的 credentialRefs / plainEnv.AGC_APP_ID）"
        )
    return values["AGC_APP_ID"], values["AGC_CLIENT_ID"], values["AGC_CLIENT_SECRET"]


def get_access_token(client_id, client_secret, timeout=30):
    log("正在获取 AGC Access Token...", "STEP")
    try:
        resp = requests.post(
            TOKEN_URL,
            json={
                "grant_type": "client_credentials",
                "client_id": client_id,
                "client_secret": client_secret,
            },
            headers={"Content-Type": "application/json"},
            timeout=timeout,
        )
    except requests.RequestException as exc:
        raise AgcError(f"获取 Access Token 失败: {exc}") from exc
    if resp.status_code != 200:
        raise AgcError(f"获取 Access Token 失败: HTTP {resp.status_code} {resp.text[:300]}")
    data = resp.json()
    token = data.get("access_token")
    if not token:
        raise AgcError("Token 响应缺少 access_token")
    log(f"Access Token 获取成功（有效期 {int(data.get('expires_in', 0)) // 3600}h）", "OK")
    return token


def auth_headers(token, client_id):
    return {
        "client_id": client_id,
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
    }


def handle_403(context):
    log(f"{context} 返回 403 Forbidden", "ERROR")
    log("最可能原因: API 客户端创建时「项目」未选择「N/A」（必须是团队级）", "ERROR")
    log("修复: AGC -> 用户与访问 -> API 密钥 -> Connect API -> 新建团队级客户端", "ERROR")
    log("然后用新的 client_id / client_secret 更新 DSH 凭据库", "ERROR")


def bootstrap(client_only=False):
    """
    一站式：读取凭据 -> 获取 Token -> 组装请求头。
    返回 (app_id, client_id, token, headers)。
    """
    app_id, client_id, client_secret = credentials_from_env()
    token = get_access_token(client_id, client_secret)
    return app_id, client_id, token, auth_headers(token, client_id)


# ============================================================
# 查询
# ============================================================
def get_app_info(app_id, headers, timeout=30):
    """GET /api/publish/v3/app-info；返回完整响应（ret + appInfo）。"""
    log("正在查询 AGC 应用信息...", "STEP")
    try:
        resp = requests.get(
            APP_INFO_URL, params={"appId": app_id}, headers=headers, timeout=timeout,
        )
    except requests.RequestException as exc:
        raise AgcError(f"查询应用信息失败: {exc}") from exc
    if resp.status_code == 403:
        handle_403("查询应用信息")
        raise AgcError("查询应用信息被拒绝 (403)")
    if resp.status_code != 200:
        raise AgcError(f"查询应用信息失败: HTTP {resp.status_code} {resp.text[:300]}")
    data = resp.json()
    ret = data.get("ret", {}) or {}
    if ret.get("code") not in (0, None):
        raise AgcError(f"查询应用信息业务错误: {json.dumps(ret, ensure_ascii=False)}")
    return data


def app_versions(app_id, headers):
    """提取版本相关字段。"""
    data = get_app_info(app_id, headers)
    info = data.get("appInfo", {}) or {}
    versions = {
        "onShelfVersionCode": int(info.get("onShelfVersionCode", 0) or 0),
        "onShelfVersionNumber": str(info.get("onShelfVersionNumber", "0.0.0")),
        "versionCode": int(info.get("versionCode", 0) or 0),
        "versionNumber": str(info.get("versionNumber", "0.0.0")),
        "releaseState": info.get("releaseState"),
        "reviewState": info.get("reviewState"),
        "bundleName": info.get("bundleName") or info.get("packageName"),
    }
    log(
        "AGC 版本: 在架 {onShelfVersionNumber}({onShelfVersionCode}) / 最新提交 "
        "{versionNumber}({versionCode})".format(**versions),
        "OK",
    )
    return versions


# ============================================================
# 上传
# ============================================================
def file_sha256(file_path):
    log(f"正在计算文件哈希: {os.path.basename(file_path)}", "STEP")
    digest = hashlib.sha256()
    with open(file_path, "rb") as handle:
        while True:
            chunk = handle.read(8 * 1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    result = digest.hexdigest()  # OBS x-amz-content-sha256 要求小写
    log(f"SHA256: {result}", "OK")
    return result


def get_upload_url(app_id, headers, file_path, sha256, file_size, timeout=30):
    log("正在获取 OBS 上传地址...", "STEP")
    params = {
        "appId": app_id,
        "fileName": os.path.basename(file_path),
        "sha256": sha256,
        "contentLength": str(file_size),
        "fileType": "APP",
    }
    try:
        resp = requests.get(UPLOAD_URL_ENDPOINT, params=params, headers=headers, timeout=timeout)
    except requests.RequestException as exc:
        raise AgcError(f"获取上传地址失败: {exc}") from exc
    if resp.status_code == 403:
        handle_403("获取上传地址")
        raise AgcError("获取上传地址被拒绝 (403)")
    if resp.status_code != 200:
        raise AgcError(f"获取上传地址失败: HTTP {resp.status_code} {resp.text[:300]}")
    log("上传地址获取成功", "OK")
    return resp.json()


def upload_to_obs(upload_info, file_path, file_size, timeout=900):
    log(f"正在上传文件到 OBS ({file_size / 1024 / 1024:.1f} MB)...", "STEP")
    url_info = upload_info.get("urlInfo") or upload_info
    obs_url = url_info.get("url") or url_info.get("uploadUrl") or ""
    method = (url_info.get("method") or "PUT").upper()
    obs_headers = dict(url_info.get("headers") or {})
    object_id = url_info.get("objectId", "")
    if not obs_url:
        raise AgcError("OBS 上传地址为空: " + json.dumps(upload_info, ensure_ascii=False)[:300])
    if not any(key.lower() == "content-type" for key in obs_headers):
        obs_headers["Content-Type"] = "application/octet-stream"
    obs_headers["Content-Length"] = str(file_size)
    try:
        with open(file_path, "rb") as handle:
            resp = requests.request(method, obs_url, data=handle, headers=obs_headers, timeout=timeout)
    except requests.RequestException as exc:
        raise AgcError(f"文件上传失败: {exc}") from exc
    if resp.status_code not in (200, 201, 204):
        raise AgcError(f"文件上传失败: HTTP {resp.status_code} {resp.text[:300]}")
    log(f"文件上传成功 (objectId: {object_id})", "OK")
    return object_id


def update_package_info(app_id, headers, file_name, object_id, timeout=30):
    """
    PUT /api/publish/v3/app-package-info：登记 .app 软件包。
    注意：app-file-info 只用于图标/截图等素材，不是 .app 包。
    """
    log("正在更新 AGC 应用软件包信息...", "STEP")
    try:
        resp = requests.put(
            APP_PACKAGE_INFO_URL,
            params={"appId": app_id},
            json={"objectId": object_id, "fileName": file_name},
            headers=headers,
            timeout=timeout,
        )
    except requests.RequestException as exc:
        raise AgcError(f"更新软件包信息失败: {exc}") from exc
    if resp.status_code == 403:
        handle_403("更新软件包信息")
        raise AgcError("更新软件包信息被拒绝 (403)")
    if resp.status_code != 200:
        raise AgcError(f"更新软件包信息失败: HTTP {resp.status_code} {resp.text[:300]}")
    data = resp.json()
    ret = data.get("ret", {}) or {}
    if ret.get("code") not in (0, None):
        raise AgcError(f"更新软件包信息业务错误: {json.dumps(ret, ensure_ascii=False)}")
    package_id = data.get("packageId", "")
    log(f"应用软件包信息更新成功 (packageId: {package_id})", "OK")
    return package_id


# ============================================================
# 提审
# ============================================================
def submit_app(app_id, headers, remark="", max_retries=10, interval=15, timeout=30):
    """
    提交审核；遇到「软件包编译中」自动轮询等待后重试。
    返回 {ok, retCode, message, attempts}。
    """
    body = {}
    if remark:
        body["remark"] = remark
    last = {"ok": False, "retCode": None, "message": "", "attempts": 0}
    for attempt in range(1, max_retries + 1):
        last["attempts"] = attempt
        log(f"正在提交审核...（第 {attempt} 次）", "STEP")
        try:
            resp = requests.post(
                APP_SUBMIT_URL, params={"appId": app_id}, json=body, headers=headers, timeout=timeout,
            )
        except requests.RequestException as exc:
            raise AgcError(f"提交审核失败: {exc}") from exc
        if resp.status_code == 403:
            handle_403("提交审核")
            raise AgcError("提交审核被拒绝 (403)")
        if resp.status_code != 200:
            last.update(ok=False, message=f"HTTP {resp.status_code}: {resp.text[:300]}")
            return last
        try:
            data = resp.json()
        except ValueError:
            last.update(ok=False, message=f"响应不是有效 JSON: {resp.text[:300]}")
            return last
        ret = data.get("ret", {}) or {}
        code = ret.get("code", -1)
        last.update(retCode=code, message=str(ret.get("msg", "")))
        if code == 0:
            last["ok"] = True
            log("提交审核成功，请到 AGC 控制台查看审核进度", "OK")
            return last
        if code in PKG_COMPILING_CODES:
            log(
                f"AGC 正在编译软件包（ret.code={code}），等待 {interval}s 后重试 "
                f"({attempt}/{max_retries})",
                "WARN",
            )
            time.sleep(interval)
            continue
        log(f"提交审核失败: ret.code={code} msg={last['message']}", "ERROR")
        return last
    last.update(ok=False, message="轮询超时：AGC 仍在编译软件包，请稍后重试或到控制台手动提交")
    return last


if __name__ == "__main__":
    # 便于人工排查：只做凭据 + token + app-info 的只读探针
    try:
        app_id, _client_id, _token, headers = bootstrap()
        print(json.dumps(get_app_info(app_id, headers), ensure_ascii=False, indent=2))
    except AgcError as exc:
        log(str(exc), "ERROR")
        sys.exit(1)


# ============================================================
# 新版本特性（app-language-info）
# ============================================================
def language_entries(app_id, headers, timeout=30):
    """
    返回 AGC 上实际配置的语言清单：[(lang, newFeatures), ...]，顺序与 AGC 返回一致。

    这是提审写入新版本特性的**唯一真相源**：profile 里的 `newFeatures.languages` 只决定
    内置译文的覆盖范围，AGC 侧语言增减（例如后来加了 en-GB / zh-HK）时若仍按 profile 写，
    `app-submit` 会报 `newFeatures is necessary!`。
    """
    data = get_app_info(app_id, headers, timeout=timeout)
    entries = []
    for item in data.get("languages") or []:
        if not isinstance(item, dict):
            continue
        lang = str(item.get("lang") or "").strip()
        if not lang:
            continue
        entries.append((lang, str(item.get("newFeatures") or "").strip()))
    return entries


def language_configured(app_id, headers, lang, timeout=30):
    """
    判断某个语言是否已在 AGC 配置。v3 没有语言列表查询接口（GET
    app-language-info 返回 404），只能用 app-info?lang= 探测：
    ret.code == 0 表示存在，204144653 表示 "The language you queried is not exist"。

    仅在 `language_entries()` 拿不到语言清单时作为兜底路径使用。
    """
    try:
        resp = requests.get(
            APP_INFO_URL,
            params={"appId": app_id, "lang": lang},
            headers=headers,
            timeout=timeout,
        )
    except requests.RequestException as exc:
        raise AgcError(f"探测语言 {lang} 失败: {exc}") from exc
    if resp.status_code == 403:
        handle_403(f"探测语言 {lang}")
        raise AgcError(f"探测语言 {lang} 被拒绝 (403)")
    if resp.status_code != 200:
        raise AgcError(f"探测语言 {lang} 失败: HTTP {resp.status_code} {resp.text[:200]}")
    ret = (resp.json() or {}).get("ret", {}) or {}
    code = ret.get("code")
    if code in (0, None):
        return True
    if code == LANGUAGE_NOT_EXIST_CODE:
        return False
    raise AgcError(f"探测语言 {lang} 返回业务错误: {json.dumps(ret, ensure_ascii=False)}")


def update_new_features(app_id, headers, lang, text, timeout=30):
    """
    PUT /api/publish/v3/app-language-info：写入某语言的 newFeatures。
    升级版本时 AGC 强制要求该字段，缺失会让提审失败 newFeatures is necessary!
    """
    try:
        resp = requests.put(
            APP_LANGUAGE_INFO_URL,
            params={"appId": app_id},
            json={"lang": lang, "newFeatures": text},
            headers=headers,
            timeout=timeout,
        )
    except requests.RequestException as exc:
        raise AgcError(f"写入 {lang} 新版本特性失败: {exc}") from exc
    if resp.status_code == 403:
        handle_403(f"写入 {lang} 新版本特性")
        raise AgcError(f"写入 {lang} 新版本特性被拒绝 (403)")
    if resp.status_code != 200:
        raise AgcError(f"写入 {lang} 新版本特性失败: HTTP {resp.status_code} {resp.text[:300]}")
    data = resp.json()
    ret = data.get("ret", {}) or {}
    if ret.get("code") not in (0, None):
        raise AgcError(
            f"写入 {lang} 新版本特性业务错误: {json.dumps(ret, ensure_ascii=False)}"
        )
    return True
