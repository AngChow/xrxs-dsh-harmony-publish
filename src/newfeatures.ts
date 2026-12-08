/**
 * New-version-features (`newFeatures`) resolution for AGC review submission.
 *
 * AGC rejects a version upgrade (`newFeatures is necessary!`) unless every
 * localized listing carries a non-empty `newFeatures`. This module owns the
 * built-in default text and its translations, merges profile overrides, and
 * turns model-supplied custom text into the per-language payload the Python
 * side writes through `PUT /api/publish/v3/app-language-info`.
 *
 * Translation is deliberately *not* done here: the plugin has no model access.
 * Default text ships pre-translated; custom text must arrive already translated
 * (the agent supplies `newFeaturesTranslations`), otherwise resolution returns
 * `needsTranslation` so the caller can ask for translations instead of posting
 * Chinese text to every locale.
 *
 * @module xrxs-dsh-harmony-publish/newfeatures
 */

/** Default `newFeatures` source text (zh-CN). */
export const DEFAULT_NEW_FEATURES_TEXT = '修复已知问题，提升用户体验。'

/**
 * Languages AGC currently exposes for the 薪人薪事 HarmonyOS app。
 *
 * 注意 AGC 的语言代码和工程资源目录名不一致：西语/印尼语/泰语/越南语在 AGC 上是
 * `es-419` / `id` / `th` / `vi`（不是 es-MX / id-ID / th-TH / vi-VN）。
 *
 * 这份清单只是「内置译文覆盖范围」，**不是**提审时写入的目标集合：AGC 上实际配置了哪些
 * 语言由 `app-info.languages` 决定，子进程按那份清单逐个写入；清单里多出来的语言会用
 * {@link DEFAULT_TRANSLATIONS} 兜底（仅默认文案模式），没有译文的语言直接 fail-closed，
 * 不会把中文原文塞进外语。0.2.2 曾因为这里少列 `en-GB` / `zh-HK` 导致 AGC 报
 * `newFeatures is necessary!` 而提审被拒。
 */
export const DEFAULT_LANGUAGES = [
  'zh-CN',
  'zh-TW',
  'zh-HK',
  'en-US',
  'en-GB',
  'ja-JP',
  'ru-RU',
  'es-419',
  'id',
  'th',
  'vi',
] as const

/** Built-in translations of {@link DEFAULT_NEW_FEATURES_TEXT}. */
export const DEFAULT_TRANSLATIONS: Readonly<Record<string, string>> = {
  'zh-CN': '修复已知问题，提升用户体验。',
  'zh-TW': '修復已知問題，提升使用體驗。',
  'zh-HK': '修復已知問題，提升使用體驗。',
  'en-US': 'Fixed known issues and improved the overall experience.',
  'en-GB': 'Fixed known issues and improved the overall experience.',
  'ja-JP': '既知の問題を修正し、操作性を改善しました。',
  'ru-RU': 'Исправлены известные проблемы и улучшено удобство использования.',
  'es-419': 'Se corrigieron problemas conocidos y se mejoró la experiencia de uso.',
  'id': 'Memperbaiki masalah yang diketahui dan meningkatkan pengalaman pengguna.',
  'th': 'แก้ไขปัญหาที่ทราบแล้วและปรับปรุงประสบการณ์การใช้งาน',
  'vi': 'Sửa các lỗi đã biết và cải thiện trải nghiệm sử dụng.',
}

/** AGC limit for one `newFeatures` value (v3 reference documents 500). */
export const NEW_FEATURES_MAX_CHARS = 500

/** Profile-level overrides. */
export interface NewFeaturesConfig {
  readonly languages?: readonly string[]
  readonly defaultText?: string
  readonly translations?: Readonly<Record<string, string>>
}

/** Model-facing input collected by plan/start. */
export interface NewFeaturesInput {
  readonly mode?: 'default' | 'custom'
  readonly text?: string
  /** lang -> text; required for custom text because the plugin cannot translate. */
  readonly translations?: Readonly<Record<string, string>>
}

/** Fully resolved payload handed to the child script. */
export interface NewFeaturesPlan {
  readonly mode: 'default' | 'custom'
  /** The zh-CN source text that was chosen or supplied. */
  readonly sourceText: string
  readonly languages: readonly string[]
  readonly translations: Readonly<Record<string, string>>
  /**
   * 默认文案模式专供的兜底译文表（内置默认 + profile 覆盖）。
   *
   * 子进程以 AGC 实际语言清单为准写入，清单里超出 profile `languages` 的语言
   * （例如 AGC 新加的 `en-GB`）从这里取文案，避免 profile 少列一种就提审被拒。
   * 自定义文案模式不提供该字段：没有译文的语言必须 fail-closed。
   */
  readonly fallbackTranslations?: Readonly<Record<string, string>>
}

/** Either a resolved plan or a request for translations. */
export type NewFeaturesResolution =
  | { readonly kind: 'ok'; readonly plan: NewFeaturesPlan; readonly notes: readonly string[] }
  | { readonly kind: 'needsTranslation'; readonly text: string; readonly languages: readonly string[] }

/** Thrown when supplied translations cannot be used. */
export class NewFeaturesError extends Error {}

function languageList(config: NewFeaturesConfig | undefined): string[] {
  const configured = config?.languages?.map(lang => lang.trim()).filter(Boolean) ?? []
  const list = configured.length > 0 ? configured : [...DEFAULT_LANGUAGES]
  const unique: string[] = []
  for (const lang of list) {
    if (!unique.includes(lang)) unique.push(lang)
  }
  return unique
}

/**
 * Resolve the payload for a submit run.
 *
 * - explicit translations win (custom text path; validated for completeness)
 * - otherwise custom text without translations → `needsTranslation`
 * - otherwise the built-in default text and its translations are used; an empty
 *   custom text falls back to the default (with a note, never silently)
 */
export function resolveNewFeatures(
  config: NewFeaturesConfig | undefined,
  input: NewFeaturesInput,
): NewFeaturesResolution {
  const languages = languageList(config)
  const notes: string[] = []
  const mode = input.mode ?? 'default'
  const text = (input.text ?? '').trim()

  const provided = input.translations
  if (provided && Object.keys(provided).length > 0) {
    const missing = languages.filter(lang => !(provided[lang] ?? '').trim())
    if (missing.length > 0) {
      throw new NewFeaturesError(
        `newFeaturesTranslations is missing ${missing.join(', ')}; every language in the profile needs a translation`,
      )
    }
    const translations: Record<string, string> = {}
    for (const lang of languages) {
      const value = (provided[lang] ?? '').trim()
      if (value.length > NEW_FEATURES_MAX_CHARS) {
        throw new NewFeaturesError(
          `newFeatures for ${lang} is ${String(value.length)} characters; AGC allows at most ${String(NEW_FEATURES_MAX_CHARS)}`,
        )
      }
      translations[lang] = value
    }
    return {
      kind: 'ok',
      plan: {
        mode: 'custom',
        sourceText: text || translations['zh-CN'] || '',
        languages,
        translations,
      },
      notes,
    }
  }

  if (mode === 'custom' && text) {
    return { kind: 'needsTranslation', text, languages }
  }

  if (mode === 'custom' && !text) {
    notes.push('自定义新版本特性为空，已回退到默认文案。')
  }

  const sourceText = (config?.defaultText ?? DEFAULT_NEW_FEATURES_TEXT).trim()
  const base = { ...DEFAULT_TRANSLATIONS, ...(config?.translations ?? {}) }
  const translations: Record<string, string> = {}
  const untranslated: string[] = []
  for (const lang of languages) {
    const value = (base[lang] ?? '').trim()
    // Unknown languages fall back to the source text rather than failing the
    // release: the child script will skip languages AGC does not know anyway.
    translations[lang] = value || sourceText
    if (!value) untranslated.push(lang)
  }
  if (untranslated.length > 0) {
    notes.push(`默认文案缺少内置译文，已回退中文原文: ${untranslated.join(', ')}`)
  }
  return {
    kind: 'ok',
    plan: {
      mode: 'default',
      sourceText,
      languages,
      translations,
      // base 只含「真正有译文」的语言（内置 + profile 覆盖）：子进程用它补齐
      // AGC 上配置了、但 profile languages 里没列的语言；缺译文则 fail-closed，
      // 不会把中文原文写进外语 listing。
      fallbackTranslations: base,
    },
    notes,
  }
}

/**
 * Parse the `newFeaturesTranslations` tool argument (a JSON object string).
 * Model-facing schema cannot express "map with arbitrary language keys", so the
 * payload travels as JSON and is validated here.
 */
export function parseTranslationsJson(value: string | undefined): Record<string, string> | undefined {
  const raw = (value ?? '').trim()
  if (!raw) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new NewFeaturesError('newFeaturesTranslations must be a JSON object string, e.g. {"zh-CN":"...","en-US":"..."}')
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new NewFeaturesError('newFeaturesTranslations must be a JSON object of lang -> text')
  }
  const out: Record<string, string> = {}
  for (const [lang, text] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof text !== 'string') {
      throw new NewFeaturesError(`newFeaturesTranslations["${lang}"] must be a string`)
    }
    out[lang.trim()] = text
  }
  return out
}

/** Render the per-language block used by the plan markdown and cards. */
export function renderNewFeaturesLines(plan: NewFeaturesPlan): string[] {
  return plan.languages.map(lang => `- ${lang}: ${plan.translations[lang] ?? ''}`)
}