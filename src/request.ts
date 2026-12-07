/**
 * Shared request normalization and validation for plan / start.
 *
 * @module xrxs-dsh-harmony-publish/request
 */

import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  getProfile,
  type PublishMode,
  type ResolvedProfile,
} from './config.ts'
import { canonicalize, isInside, requireAbsolute } from './paths.ts'
import { requiredKeysFor } from './env.ts'
import { toolError, type PluginRuntime } from './runtime.ts'
import { renderNewFeaturesLines, type NewFeaturesPlan } from './newfeatures.ts'

export interface PublishRequest {
  readonly profile: ResolvedProfile
  readonly projectRoot: string
  readonly mode: PublishMode
  readonly remark: string
  readonly appPath: string | null
  readonly willBuild: boolean
  readonly willUpload: boolean
  readonly willSubmit: boolean
  readonly willUploadSymbols: boolean
  readonly needBuglyCredentials: boolean
  /** Resolved 新版本特性 payload; submit only. */
  readonly newFeatures: NewFeaturesPlan | null
}

export interface PublishRequestInput {
  profileId: string
  mode: PublishMode
  remark: string
  appPath?: string
  acknowledgeSlowOperation?: boolean
  newFeatures?: NewFeaturesPlan | null
}

const MODE_LABELS: Record<PublishMode, string> = {
  buildOnly: '仅构建 (buildOnly)',
  upload: '构建并上传 AGC (upload)',
  submit: '构建、上传并提审 (submit)',
}

/** Human label for one mode. */
export function modeLabel(mode: PublishMode): string {
  return MODE_LABELS[mode]
}

/** Create a readable plan id: hp-YYYYMMDD-HHmm-<6 hex>. */
export function newPlanId(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}`
  return `hp-${stamp}-${randomBytes(3).toString('hex')}`
}

/**
 * Validate and normalize a publish request against profile policy.
 * Throws model-facing errors; performs path canonicalization.
 */
export async function normalizeRequest(
  runtime: PluginRuntime,
  input: PublishRequestInput,
): Promise<PublishRequest> {
  const profile = getProfile(runtime.config, input.profileId)

  // Mode policy: allowlist first, then the submit switch.
  const mode = input.mode
  if (!profile.allowedModes.includes(mode)) {
    toolError(`mode "${mode}" is not allowed by profile "${profile.id}" (allowedModes: ${profile.allowedModes.join(', ')})`)
  }
  if (mode === 'submit' && !profile.allowSubmit) {
    toolError(`profile "${profile.id}" does not allow review submission (allowSubmit is false)`)
  }
  if (mode !== 'buildOnly' && process.platform !== 'darwin') {
    toolError('HarmonyOS AGC upload and submission are currently supported only on macOS')
  }

  // Remark.
  const remark = (input.remark ?? '').trim()
  if (!remark) toolError('remark must be a non-empty string')
  if (remark.length > 300) toolError(`remark must be at most 300 characters; got ${remark.length}`)

  // projectRoot: must exist, be a directory, and match the canonical profile root.
  if (!existsSync(profile.projectRoot) || !statSync(profile.projectRoot).isDirectory()) {
    toolError(`projectRoot "${profile.projectRoot}" does not exist or is not a directory`)
  }
  const projectRoot = await canonicalize(profile.projectRoot)
  for (const required of ['build-profile.json5', path.join('AppScope', 'app.json5')]) {
    if (!existsSync(path.join(projectRoot, required))) {
      toolError(`${required} not found under ${projectRoot}; this does not look like a HarmonyOS project`)
    }
  }

  // appPath: absolute, canonical, under projectRoot, must be a .app file.
  let appPath: string | null = null
  if (input.appPath) {
    requireAbsolute(input.appPath, 'appPath')
    appPath = await canonicalize(input.appPath)
    if (!isInside(projectRoot, appPath)) {
      toolError(`appPath must reside under projectRoot (${projectRoot})`)
    }
    if (!appPath.endsWith('.app')) {
      toolError(`appPath must point at a .app package; got "${path.basename(appPath)}"`)
    }
  }

  // Symbol policy.
  const willUploadSymbols = profile.symbolPolicy !== 'disabled'
  const needBuglyCredentials = profile.symbolPolicy === 'required'
  if (needBuglyCredentials) {
    for (const key of ['BUGLY_APP_ID', 'BUGLY_APP_KEY']) {
      if (!profile.credentialRefs[key]) {
        toolError(`symbolPolicy is "required" but credentialRefs has no ${key}; symbols would not upload`)
      }
    }
  }

  return {
    profile,
    projectRoot,
    mode,
    remark,
    appPath,
    willBuild: appPath === null,
    willUpload: mode !== 'buildOnly',
    willSubmit: mode === 'submit',
    willUploadSymbols,
    needBuglyCredentials,
    newFeatures: mode === 'submit' ? input.newFeatures ?? null : null,
  }
}

/** Required credential env keys for one normalized request. */
export function requiredEnvKeys(request: PublishRequest): string[] {
  return requiredKeysFor(request.mode, { needBugly: request.needBuglyCredentials })
}

/** Optional (warn-only) credential keys for one normalized request. */
export function optionalEnvKeys(request: PublishRequest): string[] {
  return requiredKeysFor(request.mode, {
    needBugly: request.willUploadSymbols && !request.needBuglyCredentials,
  })
}

/**
 * Build the build_and_submit.py child argv from policy. The model never
 * passes arbitrary skip flags; everything here is policy-derived.
 *
 * `scriptsDir` is passed absolute because the child runs with cwd=projectRoot.
 */
export function buildChildArgv(
  request: PublishRequest,
  scriptsDir?: string,
  newFeaturesPath?: string,
): string[] {
  const argv: string[] = [
    scriptsDir
      ? path.join(scriptsDir, 'build_and_submit.py')
      : 'build_and_submit.py',
    '--mode', request.mode,
    '--product', request.profile.productName,
    '--remark', request.remark,
  ]
  if (request.mode === 'submit') argv.push('--i-know-this-submits-to-production')
  if (request.appPath) argv.push('--app', request.appPath)
  if (!request.willUploadSymbols) argv.push('--skip-bugly')
  if (request.profile.symbolPolicy === 'optional') argv.push('--bugly-optional')
  if (request.mode === 'submit' && newFeaturesPath) argv.push('--new-features-json', newFeaturesPath)
  argv.push(request.projectRoot)
  return argv
}

/** Markdown rendering for the approval card and plan output. */
export function renderMarkdownPlan(
  request: PublishRequest,
  warnings: readonly string[],
  planId: string,
): string {
  const lines = [
    `# ${modeLabel(request.mode)}：${request.profile.displayName} / ${request.profile.productName}`,
    '',
    `**方案 ID**: ${planId}`,
    `**Profile**: ${request.profile.displayName} (${request.profile.id})`,
    `**项目根目录**: ${request.projectRoot}`,
    `**模式**: ${modeLabel(request.mode)}`,
    `**Product**: ${request.profile.productName}`,
    `**版本备注**: ${request.remark}`,
    `**外部 .app**: ${request.appPath ?? '无（将执行 devecocli release 构建）'}`,
    '',
    `- 切换发布签名: ${request.willBuild ? '是（必要时自动从 debug 切到 release）' : '否（复用外部 .app）'}`,
    `- devecocli 构建: ${request.willBuild ? '是' : '否'}`,
    `- Bugly 符号表: ${request.willUploadSymbols ? `是（symbolPolicy=${request.profile.symbolPolicy}）` : '否（symbolPolicy=disabled）'}`,
    `- 上传 AGC: ${request.willUpload ? '是（登记为软件包草稿）' : '否'}`,
    `- 提交审核: ${request.willSubmit ? '**是（写 AGC 线上审核流程）**' : '否'}`,
  ]
  if (request.newFeatures) {
    lines.push(
      '',
      `**新版本特性**（${request.newFeatures.mode === 'default' ? '默认文案' : '自定义文案'}，写入 AGC app-language-info）:`,
      `- 源文案 (zh-CN): ${request.newFeatures.sourceText}`,
      ...renderNewFeaturesLines(request.newFeatures),
      '- 说明: AGC 未配置的语言会被自动跳过（不阻塞提审）。',
    )
  }
  if (request.mode === 'buildOnly') {
    lines.push('', '注意: buildOnly 不校验 AGC 在架版本，也不会写 AGC/Bugly。')
  }
  if (warnings.length) {
    lines.push('', '**警告**:', ...warnings.map(w => `- ${w}`))
  }
  return lines.join('\n')
}
