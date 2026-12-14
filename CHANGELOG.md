# Changelog

## 0.2.5

兼容 DSH `0.3.0-rc.1`：运行时升到 0.3 后，本插件被宿主判为 `incompatible-version`（整包跳过、行不注册），
根因是 `engines.dsh` 的上界把 `0.3.x` 挡在门外。本版只改版本声明，无功能变更：

- `engines.dsh` 由 `>=0.2.0-rc.1 <0.3.0-0` 放宽为 `>=0.2.0-rc.1 <0.4.0-0`：继续覆盖整条 `0.2.x` 线，
  同时接受 `0.3.x`（含 `0.3.0-rc.1` 等预发布）。上界仍带 `-0` 后缀——宿主用
  `semver.satisfies(version, range, { includePrerelease: true })` 判定，写 `<0.4.0` 会把
  `0.4.0-alpha.1` 一类版本也放进来。
- `peerDependencies` 里的 `@deepseek-ai/dsh-*` 同步放宽到 `>=0.2.0-rc.1 <0.4.0-0`。兼容判定只读
  `engines.dsh`，这里只是让清单与实际支持范围一致。
- 0.3.0-rc.1 兼容核对（按宿主实际安装的包逐个确认，源码未改）：`defineTool`、`ctx.tools.register(tool)`、
  `ctx.jobs.attachController/readAt`、`ctx.credentials.describe/resolve/set/unset`、
  `ctx.subprocess.spawn/resolveExecutable`、`ctx.systemPrompt.section`、`ctx.userQuestions.ask`、
  `output.presentationMeta`，以及客户端 `tool.call.toolview` / `sidebar.panellist` / `main` 槽位均保留；
  客户端未使用 React 19 移除的 API（0.3 起 Web 端由 React 18 升到 React 19）。
- `devDependencies` 仍停在最低支持版本（`0.2.0-rc.1`），CI 类型检查即下界回归。

## 0.2.4

无运行时逻辑改动，只固化 0.2.3 之后在 profile 侧踩出来的配置口径：

- profile 的 `newFeatures.languages` 补齐到 AGC 实际配置的 11 种（新增 `zh-HK` / `en-GB`），
  并给出这两种语言的显式 `translations` 覆盖；这样即使装着内置表只含 9 种的旧版插件，
  也不会把中文原文回退进外语 listing。
- README 配置示例补 `newFeatures` 整段（11 种语言 + 覆盖示例），并新增
  「新版本特性（提审必填）」章节，说明写入准绳是 AGC 的 `app-info.languages`、
  自定义文案必须给全量译文、缺译文 fail-closed、写后复验。

升级到 0.2.4 不会改变已有 profile 的配置；若你的 profile 显式写了 9 种 `languages`，
按上面的示例补 `zh-HK` / `en-GB` 即可（不补也不会提审失败，插件会走 0.2.3 起的兜底）。

## 0.2.3

修复 0.2.2 提审链路上的两个真实故障（2026-12-08 提审鸿蒙 3.0.1 时暴露，两次都把提审卡死）。

### 1. 「新版本特性」这一步根本没执行（NameError）

`build_and_submit.py` 里 `apply_new_features()` 的定义被追加到了
`if __name__ == "__main__": main()` **之后**，运行时直接
`NameError: name 'apply_new_features' is not defined`：

- 表现：上传 AGC 成功后进程崩溃，或在跳过该步骤时由 AGC 报
  `[[AppGalleryConnectAppMetaInfoService]newFeatures is necessary!]`，看起来像"AGC 要求填文案"，
  实际是插件从未写入；
- 修复：入口调用移到文件末尾，保证所有函数定义先于 `main()` 生效。

### 2. 语言清单拿 profile 当准绳，漏写 AGC 多出来的语言

profile 的 `newFeatures.languages` 只列了 9 种，而 AGC 该应用实际配置 **11 种**
（多出 `en-GB`、`zh-HK`）。9 种写入成功后 `app-submit` 仍被拒，且报错信息与「完全没写」相同，
排查成本很高。

- **以 AGC 为准**：子进程改用 `app-info.languages` 作为写入目标集合
  （`_agc_common.language_entries()`），profile 的 `languages` 只决定内置译文的覆盖范围；
  `app-info` 拿不到清单时才退回逐个 `?lang=` 探测的旧路径。
- **兜底译文**：默认文案模式的 payload 新增 `fallbackTranslations`（内置默认 + profile 覆盖），
  AGC 有、profile 没列的语言自动补齐（`en-GB` / `zh-HK` 现已内置）；自定义文案模式不提供，
  必须由调用方给全量译文。
- **fail-closed**：两个来源都缺译文时不再回退中文原文，而是列出缺译文的语言并阻断提审。
- **写后复验**：写完重新读 AGC 语言清单，仍有空 `newFeatures` 即视为失败。
- 内置译文补 `en-GB` / `zh-HK`，`DEFAULT_LANGUAGES` 11 种；README 步骤说明同步。

测试 78 个（新增 2 个：内置语言覆盖 en-GB / zh-HK、`fallbackTranslations` 只在默认模式出现）。

## 0.2.2

本版包含「新版本特性」提审支持，以及原 0.3.0（未发布）的设置页等改动已并入本版。

### 新版本特性（提审必填）

提审前补齐 AGC 强制字段「新版本特性」（`newFeatures`），否则 `app-submit` 会报
`[[AppGalleryConnectAppMetaInfoService]newFeatures is necessary!]`。

- **新流程步骤**：submit 在「上传 AGC」与「提交审核」之间新增 `newFeatures` 步骤，
  逐语言 `PUT /api/publish/v3/app-language-info`（body `{"lang","newFeatures"}`）。
- **语言探测**：AGC 没有语言列表接口（GET `app-language-info` 返回 404），改用
  `GET /api/publish/v3/app-info?lang=` 判定（`ret.code=204144653` = 该语言未配置）；
  未配置的语言自动跳过并告警，不会因为 AGC 侧语言增减而卡住提审。
- **默认文案** `修复已知问题，提升用户体验。` 内置 9 种语言译文：
  zh-CN / zh-TW / en-US / ja-JP / ru-RU / es-419 / id / th / vi。注意 AGC 语言代码与工程
  资源目录名不同（西语/印尼语/泰语/越南语是 `es-419` / `id` / `th` / `vi`，不是
  es-MX / id-ID / th-TH / vi-VN）；profile 可用 `newFeatures.languages` /
  `defaultText` / `translations` 覆盖。
- **自定义文案**：工具新增 `newFeaturesMode` / `newFeaturesText` / `newFeaturesTranslations`
  参数。插件不含翻译能力，自定义文案必须由 agent 译好并以 JSON 传入；只给中文原文会直接报错
  并列出目标语言。`start` 未收到任何选择时会弹卡片询问「默认 / 自定义」，留空自定义回退默认
  （并在结果里注明），不会静默使用空值。
- 卡片与计划文本增加「新版本特性」步骤与逐语言文案预览；`build_and_submit.py` 新增
  `--new-features-json`，写入失败视为提审失败（fail-closed）。
- 测试 76 个（新增 `tests/newfeatures.spec.ts`，`tests/card.spec.ts` 适配八步流程）。

### 设置页等（原 0.3.0，未发布）

与 `xrxs-dsh-testpack` / `xrxs-dsh-android-publish` 对齐：新增 Web 设置页，配置不必再手改 YAML。

- **设置页**（左侧栏「鸿蒙发布」→ `main` 面板，`id = xrxs-dsh-harmony-publish`）：
  profile 切换/新建/删除、工程信息（projectRoot / productName / bundleName / 产物 glob / 允许的模式）、
  发布策略（symbolPolicy、托管凭据来源、allowSubmit）、AGC / Bugly 凭据录入、构建与签名环境路径、一键体检。
  表单实现在 `src/client/settings.ts`，发布卡片保持不变。
- **Host RPC** `POST /api/xrxs-harmony-publish`（`src/settings.ts`）：`settings.get` / `settings.save` /
  `credential.save` / `credential.unset` / `doctor`。非敏感配置经 `configEditor` 写回 profile 行；
  密钥经 `ctx.credentials.set/unset` 只进凭据库，读取侧只回 `configured / source / writable`。
- **凭据 ref 自动补齐**：按 allowedModes（含 upload/submit）与 symbolPolicy（非 disabled）为缺失的密钥补
  `HARMONY_PUBLISH_<PROFILE>_<ENV_KEY>`；已有 ref 不改名。doctor 补上「必需凭据未映射任何 ref」的显式报错。
- **提交审核开关二段确认**：页面把 `allowSubmit` 从 false 改 true 需勾选确认，宿主侧校验
  `confirmSubmit`；落盘后 `harmony_publish_start` 仍走审批卡片。
- **`src/doctor.ts`**：体检逻辑从工具里抽出，工具与设置页共用；`harmony_publish_doctor` 卡片文本不变。
- `runtime` 增加 `rawConfig`；测试 68 个（新增 `tests/settings.spec.ts`，`tests/client.spec.ts` 覆盖面板注册）。

## 0.2.1

放宽 DSH 版本下界（无需任何新版本特性，纯声明与一处类型补全）：

- `engines.dsh` 由 `>=0.2.1-rc.5 <0.3.0` 改为 `>=0.2.0-rc.1 <0.3.0-0`，覆盖整个 `0.2.x` 线。
  宿主用 `semver.satisfies(version, range, { includePrerelease: true })` 判定（见
  `@deepseek-ai/dsh-app-boot` 的 `evaluatePluginCompatibility`），因此旧的 `>=0.2.1-rc.5`
  会把 `0.2.1-rc.1`～`0.2.1-rc.4`、`0.2.0-rc.1`/`rc.2` 这些已发布版本一律判为不兼容。
- 上界改为 `<0.3.0-0`：`includePrerelease` 下 `<0.3.0` 会放行 `0.3.0-rc.1`，与「未验证 0.3」矛盾。
- `peerDependencies` 同步放宽到 `>=0.2.0-rc.1 <0.3.0-0`，`@deepseek-ai/cordis` 降到 `>=4.0.4`
  （`0.2.0-rc.1`/`rc.2` 配套 4.0.4，`0.2.1-rc.x` 配套 4.0.5），`@deepseek-ai/schemastery` 降到 `>=3.18.4`。
- `src/index.ts` 补 `import '@deepseek-ai/dsh-system-prompt'`：`ctx.systemPrompt` 的 Context 声明来自
  该包的模块增强，旧版 `dsh-tools` 不再间接引入它，缺这行时 `0.2.0-rc.1`/`rc.2` 下 `tsc` 报
  `Property 'systemPrompt' does not exist on type 'Context'`。
- `devDependencies` 下移到最低支持版本，CI 的类型检查即等价于下界回归。
- 无行为变更：`defineTool`（`presentCall` / `output.presentationMeta` / `exec.signal`）、
  `ctx.jobs`、`ctx.credentials`、`ctx.userQuestions.ask` 的 `plan-review` 意图、`ctx.subprocess.spawn`、
  `tool.call.toolview` 槽位与 `block.meta` 在 `0.2.0-rc.1` 都已存在，接口形状一致。

## 0.2.0

发布卡片与审批体验升级（Host 半身重做 + 新增 Web 客户端半身）：

- 新增客户端半身：`package.json` 声明 `dsh.client`（`platform: web`）与 `./client` 导出；
  `lib/client.js` 由 `scripts/build-client.mjs`（esbuild）生成，为 5 个工具各注册一个
  `tool.call.toolview` 视图。
- 卡片数据改走 `output.presentationMeta` 的结构化 meta 通道（客户端读 `block.meta`）；
  模型可见文本由 `renderCardText()` 生成，不再回显整段 JSON。
- 修复审批卡片与审计/任务使用不同 planId 的问题：`planId` 只生成一次，贯穿审批卡片、
  `approval_denied`、`start` 审计与任务标签。
- 修复在审批卡片上取消/关闭时抛 `ASK_CANCELLED` 的问题：现在返回
  `{ ok: true, approved: false, reason: 'user_cancelled' }` 并写 `approval_denied` 审计，
  不启动任何构建/上传/提审。
- 审批卡片标题改为人类可读（`# 提交审核：<应用> / <产品>`），不再以「方案 ID: hp-…」开头。
- `harmony_publish_status` 解析 `@@HARMONY_PUBLISH_PROGRESS/RESULT@@` 标记，卡片展示当前步骤、
  七步流程状态（含 skipped）、Bundle/版本与输出尾部；后台任务标签包含模式与产品。
- 新增测试：客户端 bundle 加载与 5 个视图注册、步骤投影、卡片文本、标记解析、工具契约。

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
