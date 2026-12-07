/**
 * Configuration schema, allowlists, and load-time validation.
 *
 * @module xrxs-dsh-harmony-publish/config
 */

import z from '@deepseek-ai/schemastery'
import { DEFAULT_LANGUAGES, DEFAULT_NEW_FEATURES_TEXT } from './newfeatures.ts'

/** Release modes supported by this plugin, ordered by increasing blast radius. */
export const MODES = ['buildOnly', 'upload', 'submit'] as const

export type PublishMode = (typeof MODES)[number]

/** How Bugly symbol upload participates in a release. */
export type SymbolPolicy = 'required' | 'optional' | 'disabled'

/** Credential reference grammar shared with DSH credentials-local. */
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Every environment key this plugin may inject into a child process. */
export const SECRET_ENV_KEYS = new Set<string>([
  'AGC_CLIENT_ID',
  'AGC_CLIENT_SECRET',
  'BUGLY_APP_ID',
  'BUGLY_APP_KEY',
])

/** Non-secret environment keys allowed in `plainEnv`. */
export const PLAIN_ENV_KEYS = new Set<string>([
  'AGC_APP_ID',
  'DEVECO_CLI',
  'DEVECO_HOME',
  'HARMONY_KEYSTORE_DIR',
  'HARMONY_RELEASE_PROFILE',
  'HARMONY_RELEASE_CERT',
  'BUGLY_JAR_PATH',
  'BUGLY_JAR_SEARCH_DIRS',
  'BUGLY_JAR_URL',
  'JAVA_HOME',
])

/** Required credential env keys per integration. */
export const REQUIRED_CREDENTIALS: Record<string, string[]> = {
  agc: ['AGC_CLIENT_ID', 'AGC_CLIENT_SECRET'],
  bugly: ['BUGLY_APP_ID', 'BUGLY_APP_KEY'],
}

/** Required non-secret env keys per integration. */
export const REQUIRED_PLAIN_ENV: Record<string, string[]> = {
  agc: ['AGC_APP_ID'],
}

/** Paths referenced from plainEnv that must exist and be canonicalized. */
export const PATH_LIKE_ENV_KEYS = new Set<string>([
  'DEVECO_CLI',
  'DEVECO_HOME',
  'HARMONY_KEYSTORE_DIR',
  'HARMONY_RELEASE_PROFILE',
  'HARMONY_RELEASE_CERT',
  'BUGLY_JAR_PATH',
  'BUGLY_JAR_SEARCH_DIRS',
  'JAVA_HOME',
])

/** Default artifact discovery glob, relative to projectRoot. */
export const DEFAULT_ARTIFACT_GLOB = '**/build/outputs/**/*-signed.app'

/** HarmonyOS bundleName shape. */
const BUNDLE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/

/** Deployment-owned release profile. */
export interface ProfileConfig {
  displayName: string
  projectRoot: string
  productName?: string
  bundleName?: string
  allowedModes?: PublishMode[]
  allowSubmit?: boolean
  symbolPolicy?: SymbolPolicy
  requireManagedCredentialSource?: boolean
  appArtifactGlob?: string
  /** Script env key -> DSH credential reference name (references, never values). */
  credentialRefs?: Record<string, string>
  /** Non-secret environment values. */
  plainEnv?: Record<string, string>
  /** AGC 新版本特性默认文案与语言列表（提交审核前写入 app-language-info）。 */
  newFeatures?: {
    languages?: string[]
    defaultText?: string
    translations?: Record<string, string>
  }
}

/** Plugin-level configuration. */
export interface Config {
  profiles?: Record<string, ProfileConfig>
  pythonExecutable?: string
  runtimeDir?: string
  outputMaxBytes?: number
  processTimeoutMs?: number
  auditEnabled?: boolean
}

/** Resolved defaults for one profile. */
export interface ResolvedProfile {
  readonly id: string
  readonly displayName: string
  readonly projectRoot: string
  readonly productName: string
  readonly bundleName: string | null
  readonly allowedModes: readonly PublishMode[]
  readonly allowSubmit: boolean
  readonly symbolPolicy: SymbolPolicy
  readonly requireManagedCredentialSource: boolean
  readonly appArtifactGlob: string
  readonly credentialRefs: Readonly<Record<string, string>>
  readonly plainEnv: Readonly<Record<string, string>>
  readonly newFeatures: ResolvedNewFeatures
}

/** Resolved 新版本特性 settings for one profile. */
export interface ResolvedNewFeatures {
  readonly languages: readonly string[]
  readonly defaultText: string
  readonly translations: Readonly<Record<string, string>>
}

/** Fully resolved plugin configuration. */
export interface ResolvedConfig {
  readonly profiles: Readonly<Record<string, ResolvedProfile>>
  readonly pythonExecutable: string
  readonly runtimeDir?: string
  readonly outputMaxBytes: number
  readonly processTimeoutMs: number
  readonly auditEnabled: boolean
}

/** Schemastery schema consumed by the cordis Loader. */
export const Config: z<Config> = z.object({
  profiles: z.dict(z.object({
    displayName: z.string().required(),
    projectRoot: z.string().required(),
    productName: z.string(),
    bundleName: z.string(),
    allowedModes: z.array(z.string()),
    allowSubmit: z.boolean(),
    symbolPolicy: z.string(),
    requireManagedCredentialSource: z.boolean(),
    appArtifactGlob: z.string(),
    credentialRefs: z.dict(z.string()),
    plainEnv: z.dict(z.string()),
    newFeatures: z.object({
      languages: z.array(z.string()),
      defaultText: z.string(),
      translations: z.dict(z.string()),
    }),
  })),
  pythonExecutable: z.string().default('python3'),
  runtimeDir: z.string(),
  outputMaxBytes: z.number().step(1).min(16384).max(1048576).default(262144),
  processTimeoutMs: z.number().step(1).min(60000).max(14400000).default(3600000),
  auditEnabled: z.boolean().default(true),
}) as z<Config>

/** AGC language tags: zh-CN, en-US, es-419, id, ... — anything else is a config error. */
const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/

function resolveNewFeaturesConfig(
  id: string,
  raw: ProfileConfig['newFeatures'],
): ResolvedNewFeatures {
  const fail = (message: string): never => {
    throw new Error(`[xrxs-harmony-publish] profile "${id}": ${message}`)
  }
  const languages = (raw?.languages ?? [...DEFAULT_LANGUAGES]).map(lang => lang.trim()).filter(Boolean)
  if (languages.length === 0) fail('newFeatures.languages must contain at least one language')
  for (const lang of languages) {
    if (!LANGUAGE_PATTERN.test(lang)) fail(`newFeatures.languages entry "${lang}" is not a lang-REGION tag`)
  }
  const defaultText = (raw?.defaultText ?? DEFAULT_NEW_FEATURES_TEXT).trim()
  if (!defaultText) fail('newFeatures.defaultText must not be empty')
  const translations: Record<string, string> = {}
  for (const [lang, value] of Object.entries(raw?.translations ?? {})) {
    if (!LANGUAGE_PATTERN.test(lang)) fail(`newFeatures.translations key "${lang}" is not an AGC language tag`)
    const text = value.trim()
    if (!text) fail(`newFeatures.translations["${lang}"] must not be empty`)
    translations[lang] = text
  }
  return { languages, defaultText, translations }
}

function isPublishMode(value: string): value is PublishMode {
  return (MODES as readonly string[]).includes(value)
}

function validateProfile(id: string, raw: ProfileConfig): ResolvedProfile {
  const fail = (message: string): never => {
    throw new Error(`[xrxs-harmony-publish] profile "${id}": ${message}`)
  }

  if (!raw.displayName?.trim()) fail('displayName is required')
  if (!raw.projectRoot || !raw.projectRoot.startsWith('/')) {
    fail('projectRoot must be an absolute path')
  }
  if (raw.bundleName !== undefined && !BUNDLE_NAME_PATTERN.test(raw.bundleName)) {
    fail(`bundleName "${raw.bundleName}" does not look like a HarmonyOS bundleName`)
  }

  const productName = raw.productName?.trim() || 'default'

  const allowedModes = [...new Set(raw.allowedModes ?? (['buildOnly', 'upload'] as PublishMode[]))]
  if (allowedModes.length < 1) fail('allowedModes must contain at least one mode')
  for (const mode of allowedModes) {
    if (!isPublishMode(mode)) fail(`unknown mode "${mode}" in allowedModes`)
  }

  const symbolPolicy = raw.symbolPolicy ?? 'optional'
  if (!['required', 'optional', 'disabled'].includes(symbolPolicy)) {
    fail(`symbolPolicy "${symbolPolicy}" must be required|optional|disabled`)
  }

  const appArtifactGlob = (raw.appArtifactGlob ?? DEFAULT_ARTIFACT_GLOB).trim()
  if (!appArtifactGlob) fail('appArtifactGlob must be a non-empty glob')
  if (appArtifactGlob.startsWith('/')) fail('appArtifactGlob must be relative to projectRoot')

  const credentialRefs: Record<string, string> = {}
  for (const [envKey, ref] of Object.entries(raw.credentialRefs ?? {})) {
    if (!SECRET_ENV_KEYS.has(envKey) && !PLAIN_ENV_KEYS.has(envKey)) {
      fail(`credentialRefs key "${envKey}" is not in the environment allowlist`)
    }
    if (!CREDENTIAL_REF_PATTERN.test(ref)) {
      fail(`credentialRefs["${envKey}"] value "${ref}" is not a valid credential reference`)
    }
    credentialRefs[envKey] = ref
  }

  const plainEnv: Record<string, string> = {}
  for (const [envKey, value] of Object.entries(raw.plainEnv ?? {})) {
    if (SECRET_ENV_KEYS.has(envKey)) {
      fail(`plainEnv key "${envKey}" is secret-shaped; use credentialRefs instead`)
    }
    if (!PLAIN_ENV_KEYS.has(envKey)) {
      fail(`plainEnv key "${envKey}" is not in the plain environment allowlist`)
    }
    if (typeof value !== 'string' || value.trim() === '') {
      fail(`plainEnv["${envKey}"] must be a non-empty string`)
    }
    plainEnv[envKey] = value
  }

  return {
    id,
    displayName: raw.displayName,
    projectRoot: raw.projectRoot.replace(/\/+$/, '') || '/',
    productName,
    bundleName: raw.bundleName ?? null,
    allowedModes,
    allowSubmit: raw.allowSubmit ?? false,
    symbolPolicy,
    requireManagedCredentialSource: raw.requireManagedCredentialSource ?? true,
    appArtifactGlob,
    credentialRefs,
    plainEnv,
    newFeatures: resolveNewFeaturesConfig(id, raw.newFeatures),
  }
}

/** Validate and freeze configuration at plugin load; throw loudly on any violation. */
export function resolveConfig(raw: Config): ResolvedConfig {
  const profiles: Record<string, ResolvedProfile> = {}
  for (const [id, profile] of Object.entries(raw.profiles ?? {})) {
    profiles[id] = validateProfile(id, profile)
  }
  return {
    profiles,
    pythonExecutable: raw.pythonExecutable?.trim() || 'python3',
    runtimeDir: raw.runtimeDir,
    outputMaxBytes: raw.outputMaxBytes ?? 262144,
    processTimeoutMs: raw.processTimeoutMs ?? 3600000,
    auditEnabled: raw.auditEnabled ?? true,
  }
}

/** Look up one profile or throw a model-facing error. */
export function getProfile(config: ResolvedConfig, profileId: string): ResolvedProfile {
  const profile = config.profiles[profileId]
  if (!profile) {
    const known = Object.keys(config.profiles)
    throw new Error(
      `unknown profileId "${profileId}"` + (known.length ? `; known: ${known.join(', ')}` : '; no profiles configured'),
    )
  }
  return profile
}
