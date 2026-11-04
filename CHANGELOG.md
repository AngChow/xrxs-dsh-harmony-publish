# Changelog

## 0.1.0

首个版本，把 Codex skill `harmony-agc-publish` 移植为 DSH 插件。

- 5 个模型工具：`harmony_publish_doctor` / `_plan` / `_preflight` / `_start` / `_status`
- 三种发布模式：`buildOnly` / `upload` / `submit`（后两者需审批）
- 脚本：`pre_check.py`（只读预检）、`check_signing.py`、`check_version.py`、`query_app_info.py`、
  `upload_app.py`、`upload_bugly_symbol.py`、`submit_review.py`、`build_and_submit.py`
- 凭据只从 DSH 凭据库解析；插件模式下 `HARMONY_PUBLISH_DISABLE_PROJECT_ENV=1` 禁用项目 `.agc_env` / `.bugly_env`
- 脱敏：`plugin_runner.py` 按环境变量名精确子串替换，模型输出与日志同源
- 签名切换 fail-closed：只在可精确定位目标 product 时改写 `build-profile.json5`，`storeFile` 不变
- 审计：`<runtimeDir>/audit.ndjson`
- Bugly jar 多级查找：`BUGLY_JAR_PATH` → 包内 `resources/tools` → `~/.dsh/harmony-publish/tools` →
  `BUGLY_JAR_SEARCH_DIRS` → 下载（`BUGLY_JAR_URL` 可覆盖，官方旧链接已失效）
- `symbolPolicy: required` 时无符号表可上传即失败；`optional` 只警告
