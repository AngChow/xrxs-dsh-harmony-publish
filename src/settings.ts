/**
 * Settings page backend: read the effective configuration plus credential
 * state, write non-secret settings back through the Host config editor, and
 * store secrets only in the DSH credential store.
 *
 * Wire shape (all methods POST to {@link SETTINGS_ROUTE}):
 *   `settings.get`      -> { global, profiles, credentials, catalog }
 *   `settings.save`     -> { profiles: { [id]: ProfileConfig }, remove?: [id], global?, confirmSubmit? }
 *   `credential.save`   -> { profileId, envKey, value }
 *   `credential.unset`  -> { profileId, envKey }
 *   `doctor`            -> { profileId, networkProbe? }
 *
 * Nothing here ever returns a credential value.
 *
 * @module xrxs-dsh-harmony-publish/settings
 */

import { existsSync } from 'node:fs'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import {
  CREDENTIAL_REF_PATTERN,
  DEFAULT_ARTIFACT_GLOB,
  MODES,
  PLAIN_ENV_KEYS,
  SECRET_ENV_KEYS,
  resolveConfig,
  type Config as ConfigShape,
  type ProfileConfig,
  type PublishMode,
} from './config.ts'
import { collectDoctorReport, type DoctorReport } from './doctor.ts'
import type { PluginRuntime } from './runtime.ts'

/** HTTP route the Web client half posts RPC calls to. */
export const SETTINGS_ROUTE = '/api/xrxs-harmony-publish'

/** Credential ref prefix for profiles created from this page. */
const REF_PREFIX = 'HARMONY_PUBLISH'

/** Profile ids become part of credential ref names. */
const PROFILE_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/* ------------------------------------------------------------------ *
 * Catalog
 * ------------------------------------------------------------------ */

/** One secret-shaped env key offered on the page. */
export interface SecretKeyMeta {
  envKey: string
  label: string
  hint?: string
  optional?: boolean
}

/** One integration group of secret keys. */
export interface SecretGroupMeta {
  id: string
  label: string
  note?: string
  /** Which profile switch turns this group on. */
  enabledBy: 'agc' | 'bugly'
  keys: SecretKeyMeta[]
}

const SECRET_GROUPS: readonly SecretGroupMeta[] = [
  {
    id: 'agc',
    label: 'AppGallery Connect',
    note: 'allowedModes 含 upload / submit 时必需。',
    enabledBy: 'agc',
    keys: [
      { envKey: 'AGC_CLIENT_ID', label: 'Client ID', hint: 'AGC → 项目设置 → API 客户端' },
      { envKey: 'AGC_CLIENT_SECRET', label: 'Client Secret', hint: '同一 API 客户端密钥；创建时只显示一次' },
    ],
  },
  {
    id: 'bugly',
    label: 'Bugly 符号表',
    note: 'symbolPolicy=disabled 时不使用。',
    enabledBy: 'bugly',
    keys: [
      { envKey: 'BUGLY_APP_ID', label: 'App ID' },
      { envKey: 'BUGLY_APP_KEY', label: 'App Key' },
    ],
  },
]

/** One non-secret env key offered on the page. */
export interface PlainKeyMeta {
  envKey: string
  label: string
  hint?: string
}

/** One group of non-secret env keys. */
export interface PlainGroupMeta {
  id: string
  label: string
  keys: PlainKeyMeta[]
}

const PLAIN_GROUPS: readonly PlainGroupMeta[] = [
  {
    id: 'agc',
    label: 'AGC 应用标识',
    keys: [
      { envKey: 'AGC_APP_ID', label: 'AGC App ID', hint: 'AGC「我的应用」里那串数字 ID，上传/提审必需（非密钥）' },
    ],
  },
  {
    id: 'paths',
    label: '构建与签名路径',
    keys: [
      { envKey: 'DEVECO_CLI', label: 'devecocli 路径', hint: '留空则用 PATH 里的 devecocli' },
      { envKey: 'DEVECO_HOME', label: 'DevEco Studio 目录' },
      { envKey: 'HARMONY_KEYSTORE_DIR', label: '签名材料目录', hint: '留空时会扫描这里的 发布/Release 子目录找 .p7b 与 .cer' },
      { envKey: 'HARMONY_RELEASE_PROFILE', label: '发布 Profile (.p7b)', hint: '留空则从上面目录自动找' },
      { envKey: 'HARMONY_RELEASE_CERT', label: '发布证书 (.cer)', hint: '留空则从上面目录自动找' },
      { envKey: 'JAVA_HOME', label: 'JAVA_HOME' },
    ],
  },
  {
    id: 'bugly',
    label: 'Bugly 工具',
    keys: [
      { envKey: 'BUGLY_JAR_PATH', label: '符号表 jar 路径', hint: '本地已有 buglyqq-upload-symbol.jar 时填这里，跳过下载' },
      { envKey: 'BUGLY_JAR_URL', label: 'jar 下载地址' },
      { envKey: 'BUGLY_JAR_SEARCH_DIRS', label: 'jar 搜索目录' },
    ],
  },
]

/** Mode labels, ordered by increasing blast radius. */
const MODE_LABELS: Record<PublishMode, string> = {
  buildOnly: '仅打包（构建 + 符号表）',
  upload: '打包 + 上传 AGC',
  submit: '打包 + 上传 + 提交审核',
}

/** Keys allowed in `plainEnv`: plain-only keys (secret-shaped ones are rejected by config). */
export function plainOnlyKeys(): string[] {
  return [...PLAIN_ENV_KEYS].filter(key => !SECRET_ENV_KEYS.has(key)).sort()
}

/** The page's catalog, filtered against the plugin's own allowlists. */
export function buildCatalog() {
  const plainKeys = new Set(plainOnlyKeys())
  return {
    modes: MODES.map(id => ({ id, label: MODE_LABELS[id] })),
    symbolPolicies: [
      { value: 'required', label: '必须上传（缺凭据即失败）' },
      { value: 'optional', label: '有凭据才上传' },
      { value: 'disabled', label: '不上传' },
    ],
    secretGroups: SECRET_GROUPS.map(group => ({
      ...group,
      keys: group.keys.filter(key => SECRET_ENV_KEYS.has(key.envKey)),
    })),
    plainGroups: PLAIN_GROUPS.map(group => ({
      ...group,
      keys: group.keys.filter(key => plainKeys.has(key.envKey)),
    })),
    defaultArtifactGlob: DEFAULT_ARTIFACT_GLOB,
  }
}

/* ------------------------------------------------------------------ *
 * Credential refs
 * ------------------------------------------------------------------ */

/** Deterministic ref name for a profile / env key pair. */
export function derivedCredentialRef(profileId: string, envKey: string): string {
  const id = profileId.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `${REF_PREFIX}_${id}_${envKey}`
}

/** Whether the profile's modes need AGC credentials. */
export function needsAgc(profile: Partial<ProfileConfig>): boolean {
  const modes = profile.allowedModes ?? []
  return modes.some(mode => mode !== 'buildOnly')
}

/** Whether the profile uploads Bugly symbols. */
export function needsBugly(profile: Partial<ProfileConfig>): boolean {
  return (profile.symbolPolicy ?? 'optional') !== 'disabled'
}

/**
 * Add a ref for every secret key of the integrations this profile uses.
 * Existing refs are never renamed, so a profile configured by hand keeps its
 * own naming.
 */
export function ensureCredentialRefs(
  profileId: string,
  profile: ProfileConfig,
): Record<string, string> {
  const refs: Record<string, string> = { ...(profile.credentialRefs ?? {}) }
  const agc = needsAgc(profile)
  const bugly = needsBugly(profile)
  for (const group of SECRET_GROUPS) {
    const active = group.enabledBy === 'agc' ? agc : bugly
    if (!active) continue
    for (const key of group.keys) {
      if (!refs[key.envKey]) refs[key.envKey] = derivedCredentialRef(profileId, key.envKey)
    }
  }
  return refs
}

/* ------------------------------------------------------------------ *
 * Payload validation and merging (pure; unit-tested)
 * ------------------------------------------------------------------ */

export interface GlobalSettingsPayload {
  pythonExecutable?: string
  runtimeDir?: string
  outputMaxBytes?: number
  processTimeoutMs?: number
  auditEnabled?: boolean
}

export interface SettingsSavePayload {
  global?: GlobalSettingsPayload
  profiles?: Record<string, Partial<ProfileConfig>>
  remove?: string[]
  /** Explicit confirmation that a profile may submit to AGC review. */
  confirmSubmit?: boolean
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be a string`)
  return value
}

function requireNumber(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${label} must be a number`)
  return value
}

function requireBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean`)
  return value
}

function stringDict(value: unknown, label: string): Record<string, string> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label} must be a key/value object`)
  const out: Record<string, string> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === undefined || raw === null) continue
    if (typeof raw !== 'string') throw new Error(`${label}.${key} must be a string`)
    out[key] = raw.trim()
  }
  return out
}

/** Coerce one profile's submitted values onto the previous row. */
function sanitizeProfile(id: string, values: Partial<ProfileConfig>, prev: ProfileConfig): ProfileConfig {
  const next: ProfileConfig = { ...prev }
  if (values.displayName !== undefined) next.displayName = requireString(values.displayName, 'displayName').trim()
  if (values.projectRoot !== undefined) {
    const value = requireString(values.projectRoot, 'projectRoot').trim().replace(/\/+$/, '')
    next.projectRoot = value === '' ? '' : value
  }
  if (values.productName !== undefined) {
    next.productName = requireString(values.productName, 'productName').trim() || 'default'
  }
  if (values.bundleName !== undefined) {
    const value = requireString(values.bundleName, 'bundleName').trim()
    if (value === '') delete next.bundleName
    else next.bundleName = value
  }
  if (values.allowedModes !== undefined) {
    if (!Array.isArray(values.allowedModes)) throw new Error('allowedModes must be an array')
    const picked = new Set<PublishMode>()
    for (const raw of values.allowedModes) {
      const mode = String(raw)
      if (!(MODES as readonly string[]).includes(mode)) throw new Error(`unknown mode "${mode}"`)
      picked.add(mode as PublishMode)
    }
    // Keep the canonical order (increasing blast radius).
    next.allowedModes = MODES.filter(mode => picked.has(mode))
  }
  if (values.allowSubmit !== undefined) next.allowSubmit = requireBoolean(values.allowSubmit, 'allowSubmit')
  if (values.requireManagedCredentialSource !== undefined) {
    next.requireManagedCredentialSource = requireBoolean(
      values.requireManagedCredentialSource,
      'requireManagedCredentialSource',
    )
  }
  if (values.symbolPolicy !== undefined) {
    const policy = requireString(values.symbolPolicy, 'symbolPolicy')
    if (!['required', 'optional', 'disabled'].includes(policy)) {
      throw new Error(`symbolPolicy "${policy}" must be required / optional / disabled`)
    }
    next.symbolPolicy = policy as ProfileConfig['symbolPolicy']
  }
  if (values.appArtifactGlob !== undefined) {
    const glob = requireString(values.appArtifactGlob, 'appArtifactGlob').trim()
    if (glob === '') delete next.appArtifactGlob
    else next.appArtifactGlob = glob
  }
  if (values.credentialRefs !== undefined) {
    const dict = stringDict(values.credentialRefs, 'credentialRefs')
    for (const [envKey, refName] of Object.entries(dict)) {
      if (!SECRET_ENV_KEYS.has(envKey) && !PLAIN_ENV_KEYS.has(envKey)) {
        throw new Error(`credentialRefs.${envKey}: not in the environment allowlist`)
      }
      if (!CREDENTIAL_REF_PATTERN.test(refName)) {
        throw new Error(`credentialRefs.${envKey}: ref "${refName}" is not a valid credential reference`)
      }
    }
    next.credentialRefs = dict
  }
  if (values.plainEnv !== undefined) {
    const dict = stringDict(values.plainEnv, 'plainEnv')
    const kept: Record<string, string> = {}
    for (const [envKey, value] of Object.entries(dict)) {
      if (value === '') continue
      if (SECRET_ENV_KEYS.has(envKey)) throw new Error(`plainEnv.${envKey}: secret-shaped keys must go to the credential store`)
      if (!PLAIN_ENV_KEYS.has(envKey)) throw new Error(`plainEnv.${envKey}: not in the plain environment allowlist`)
      kept[envKey] = value
    }
    next.plainEnv = kept
  }
  if (!next.displayName) next.displayName = id
  return next
}

/**
 * Merge a page payload into the row's configuration and validate the result.
 * Throws with a user-facing message; never writes anything.
 */
export function applySettingsPatch(cur: ConfigShape, payload: SettingsSavePayload): ConfigShape {
  const next: ConfigShape = { ...cur }

  const global = payload.global
  if (global !== undefined) {
    if (global.pythonExecutable !== undefined) {
      const value = requireString(global.pythonExecutable, 'pythonExecutable').trim()
      if (value === '') throw new Error('pythonExecutable must not be empty')
      next.pythonExecutable = value
    }
    if (global.runtimeDir !== undefined) {
      const value = requireString(global.runtimeDir, 'runtimeDir').trim()
      if (value === '') delete next.runtimeDir
      else next.runtimeDir = value
    }
    if (global.outputMaxBytes !== undefined) next.outputMaxBytes = requireNumber(global.outputMaxBytes, 'outputMaxBytes')
    if (global.processTimeoutMs !== undefined) {
      next.processTimeoutMs = requireNumber(global.processTimeoutMs, 'processTimeoutMs')
    }
    if (global.auditEnabled !== undefined) next.auditEnabled = requireBoolean(global.auditEnabled, 'auditEnabled')
  }

  const profiles: Record<string, ProfileConfig> = { ...(cur.profiles ?? {}) }
  for (const [id, values] of Object.entries(payload.profiles ?? {})) {
    if (!PROFILE_ID_PATTERN.test(id)) {
      throw new Error(`profile id "${id}" may only contain a-z, 0-9 and dashes, starting with a letter`)
    }
    const prev: ProfileConfig = profiles[id] ?? {
      displayName: id,
      projectRoot: '',
      allowedModes: ['buildOnly', 'upload'],
    }
    const beforeSubmit = prev.allowSubmit === true
    const profile = sanitizeProfile(id, values ?? {}, prev)
    if (profile.allowSubmit && !beforeSubmit && payload.confirmSubmit !== true) {
      throw new Error(`enabling submit for profile "${id}" needs an explicit confirmation on the settings page`)
    }
    profile.credentialRefs = ensureCredentialRefs(id, profile)
    profiles[id] = profile
  }

  for (const id of payload.remove ?? []) delete profiles[id]
  if (Object.keys(profiles).length === 0) throw new Error('at least one profile must remain')

  next.profiles = profiles
  // Semantic validation (absolute projectRoot, bundleName shape, allowlists).
  resolveConfig(next)
  return next
}

/* ------------------------------------------------------------------ *
 * Read side and RPC surface
 * ------------------------------------------------------------------ */

export interface CredentialView {
  ref: string
  configured: boolean
  source: string | null
  writable?: boolean
}

export interface ProfileView extends ProfileConfig {
  projectRootExists: boolean
}

export interface SettingsSnapshot {
  global: {
    pythonExecutable: string
    runtimeDir: string | null
    outputMaxBytes: number
    processTimeoutMs: number
    auditEnabled: boolean
  }
  profiles: Record<string, ProfileView>
  credentials: Record<string, Record<string, CredentialView>>
  catalog: ReturnType<typeof buildCatalog>
}

export interface SettingsApi {
  read(): Promise<SettingsSnapshot>
  save(payload: SettingsSavePayload): Promise<{ saved: string[] }>
  saveCredential(payload: { profileId?: string; envKey?: string; value?: string }): Promise<CredentialView & { envKey: string }>
  unsetCredential(payload: { profileId?: string; envKey?: string }): Promise<CredentialView & { envKey: string }>
  doctor(payload: { profileId?: string; networkProbe?: boolean }): Promise<DoctorReport & { displayName: string; productName: string }>
}

/** Build the settings-page operations on top of the live plugin runtime. */
export function createSettingsApi(runtime: PluginRuntime): SettingsApi {
  const { ctx, config } = runtime
  const entry = (ctx.fiber as unknown as { entry?: unknown } | undefined)?.entry

  async function read(): Promise<SettingsSnapshot> {
    const profiles: Record<string, ProfileView> = {}
    const credentials: Record<string, Record<string, CredentialView>> = {}
    for (const [id, profile] of Object.entries(config.profiles)) {
      profiles[id] = {
        displayName: profile.displayName,
        projectRoot: profile.projectRoot,
        productName: profile.productName,
        // Always a string so the form input stays controlled; '' means "read it from the project".
        bundleName: profile.bundleName ?? '',
        allowedModes: [...profile.allowedModes],
        allowSubmit: profile.allowSubmit,
        symbolPolicy: profile.symbolPolicy,
        requireManagedCredentialSource: profile.requireManagedCredentialSource,
        appArtifactGlob: profile.appArtifactGlob,
        credentialRefs: { ...profile.credentialRefs },
        plainEnv: { ...profile.plainEnv },
        projectRootExists: existsSync(profile.projectRoot),
      }
      const statuses: Record<string, CredentialView> = {}
      for (const [envKey, refName] of Object.entries(profile.credentialRefs)) {
        const info = await ctx.credentials.describe(credentialRef(refName))
        const view: CredentialView = {
          ref: refName,
          configured: info.configured,
          source: info.source ?? null,
        }
        if (info.writable !== undefined) view.writable = info.writable
        statuses[envKey] = view
      }
      credentials[id] = statuses
    }
    return {
      global: {
        pythonExecutable: config.pythonExecutable,
        runtimeDir: config.runtimeDir ?? null,
        outputMaxBytes: config.outputMaxBytes,
        processTimeoutMs: config.processTimeoutMs,
        auditEnabled: config.auditEnabled,
      },
      profiles,
      credentials,
      catalog: buildCatalog(),
    }
  }

  async function save(payload: SettingsSavePayload): Promise<{ saved: string[] }> {
    if (entry === undefined) throw new Error('this profile has no writable configuration entry')
    const editor = ctx.get('configEditor') as
      | { edit(entry: unknown, change: (cur: ConfigShape | undefined) => ConfigShape): Promise<unknown> }
      | undefined
    if (!editor) throw new Error('configuration editor is unavailable; settings cannot be saved')
    await editor.edit(entry, cur => applySettingsPatch(cur ?? {}, payload))
    return { saved: Object.keys(payload.profiles ?? {}) }
  }

  function credentialTarget(payload: { profileId?: string; envKey?: string }): {
    refName: string
    envKey: string
  } {
    const profileId = requireString(payload.profileId, 'profileId')
    const envKey = requireString(payload.envKey, 'envKey')
    const profile = config.profiles[profileId]
    if (!profile) throw new Error(`unknown profileId "${profileId}"`)
    const refName = profile.credentialRefs[envKey]
    if (!refName) {
      throw new Error(`env key ${envKey} is not mapped to a credential ref yet: save the configuration first`)
    }
    return { refName, envKey }
  }

  async function saveCredential(
    payload: { profileId?: string; envKey?: string; value?: string },
  ): Promise<CredentialView & { envKey: string }> {
    const { refName, envKey } = credentialTarget(payload)
    const value = requireString(payload.value, 'value').trim()
    if (value === '') throw new Error('credential value must not be empty')
    if (value.length > 8192) throw new Error('credential value is too long (over 8192 characters)')
    await ctx.credentials.set(credentialRef(refName), value)
    return describeOne(refName, envKey)
  }

  async function unsetCredential(
    payload: { profileId?: string; envKey?: string },
  ): Promise<CredentialView & { envKey: string }> {
    const { refName, envKey } = credentialTarget(payload)
    await ctx.credentials.unset(credentialRef(refName))
    return describeOne(refName, envKey)
  }

  async function describeOne(refName: string, envKey: string): Promise<CredentialView & { envKey: string }> {
    const info = await ctx.credentials.describe(credentialRef(refName))
    const view: CredentialView & { envKey: string } = {
      envKey,
      ref: refName,
      configured: info.configured,
      source: info.source ?? null,
    }
    if (info.writable !== undefined) view.writable = info.writable
    return view
  }

  async function doctor(
    payload: { profileId?: string; networkProbe?: boolean },
  ): Promise<DoctorReport & { displayName: string; productName: string }> {
    const profileId = requireString(payload.profileId, 'profileId')
    const profile = config.profiles[profileId]
    if (!profile) throw new Error(`unknown profileId "${profileId}"`)
    const report = await collectDoctorReport(runtime, {
      profileId,
      networkProbe: payload.networkProbe === true,
    })
    return { ...report, displayName: profile.displayName, productName: profile.productName }
  }

  return { read, save, saveCredential, unsetCredential, doctor }
}

const rpcFail = (message: string, code = 'error', status = 400): Response =>
  Response.json({ ok: false, error: { code, message } }, { status })

/** `POST /api/xrxs-harmony-publish` handler used by the Web client half. */
export function createRpcHandler(runtime: PluginRuntime): (request: Request) => Promise<Response> {
  const api = createSettingsApi(runtime)
  return async function handleRpc(request: Request): Promise<Response> {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return rpcFail('body is not JSON', 'bad-request')
    }
    const record = (body ?? {}) as { method?: unknown; payload?: unknown }
    const method = typeof record.method === 'string' ? record.method : ''
    const payload = (record.payload ?? {}) as Record<string, unknown>
    try {
      switch (method) {
        case 'settings.get':
          return Response.json({ ok: true, value: await api.read() })
        case 'settings.save':
          return Response.json({
            ok: true,
            value: await api.save(payload as unknown as SettingsSavePayload),
          })
        case 'credential.save':
          return Response.json({
            ok: true,
            value: await api.saveCredential(payload as { profileId?: string; envKey?: string; value?: string }),
          })
        case 'credential.unset':
          return Response.json({
            ok: true,
            value: await api.unsetCredential(payload as { profileId?: string; envKey?: string }),
          })
        case 'doctor':
          return Response.json({
            ok: true,
            value: await api.doctor(payload as { profileId?: string; networkProbe?: boolean }),
          })
        default:
          return rpcFail(`unknown method ${method || '(empty)'}`, 'method-not-found', 404)
      }
    } catch (error) {
      return rpcFail(String((error as Error | undefined)?.message ?? error), 'handler-failed', 500)
    }
  }
}

/** Type-only re-export so callers can describe the payload shape. */
export type { ConfigShape }