import { describe, expect, it } from 'vitest'
import {
  DEFAULT_LANGUAGES,
  DEFAULT_NEW_FEATURES_TEXT,
  NewFeaturesError,
  parseTranslationsJson,
  resolveNewFeatures,
} from '../src/newfeatures.ts'

describe('resolveNewFeatures', () => {
  it('defaults to the built-in text with translations for every language', () => {
    const resolved = resolveNewFeatures(undefined, {})
    expect(resolved.kind).toBe('ok')
    if (resolved.kind !== 'ok') return
    expect(resolved.plan.mode).toBe('default')
    expect(resolved.plan.sourceText).toBe(DEFAULT_NEW_FEATURES_TEXT)
    expect(resolved.plan.languages).toEqual([...DEFAULT_LANGUAGES])
    for (const lang of DEFAULT_LANGUAGES) {
      expect(resolved.plan.translations[lang]?.trim()).not.toBe('')
    }
  })

  it('falls back to the default when custom text is empty', () => {
    const resolved = resolveNewFeatures(undefined, { mode: 'custom', text: '   ' })
    expect(resolved.kind).toBe('ok')
    if (resolved.kind !== 'ok') return
    expect(resolved.plan.mode).toBe('default')
    expect(resolved.notes.join()).toContain('回退')
  })

  it('asks for translations when custom text has none', () => {
    const resolved = resolveNewFeatures(undefined, { mode: 'custom', text: '新增折叠屏适配' })
    expect(resolved.kind).toBe('needsTranslation')
    if (resolved.kind !== 'needsTranslation') return
    expect(resolved.languages).toEqual([...DEFAULT_LANGUAGES])
    expect(resolved.text).toBe('新增折叠屏适配')
  })

  it('accepts complete translations and rejects incomplete ones', () => {
    const translations = Object.fromEntries(DEFAULT_LANGUAGES.map(lang => [lang, `${lang} text`]))
    const ok = resolveNewFeatures(undefined, { text: '自定义', translations })
    expect(ok.kind).toBe('ok')
    if (ok.kind !== 'ok') return
    expect(ok.plan.mode).toBe('custom')
    expect(ok.plan.translations['en-US']).toBe('en-US text')

    expect(() => resolveNewFeatures(undefined, {
      text: '自定义',
      translations: { 'zh-CN': '仅中文' },
    })).toThrow(NewFeaturesError)
  })

  it('honors profile language overrides', () => {
    const resolved = resolveNewFeatures(
      { languages: ['zh-CN', 'en-US'], defaultText: '修 bug' },
      {},
    )
    if (resolved.kind !== 'ok') throw new Error('expected ok')
    expect(resolved.plan.languages).toEqual(['zh-CN', 'en-US'])
    expect(resolved.plan.sourceText).toBe('修 bug')
  })

  it('ships en-GB and zh-HK built in so AGC language additions never fail submit', () => {
    // 0.2.2 事故：profile 只列了 9 种，AGC 实配 11 种，少了 en-GB / zh-HK →
    // app-submit 报 newFeatures is necessary!
    expect(DEFAULT_LANGUAGES).toContain('en-GB')
    expect(DEFAULT_LANGUAGES).toContain('zh-HK')
    const resolved = resolveNewFeatures(undefined, {})
    if (resolved.kind !== 'ok') throw new Error('expected ok')
    for (const lang of DEFAULT_LANGUAGES) {
      expect(resolved.plan.translations[lang]?.trim()).not.toBe('')
    }
  })

  it('exposes fallback translations in default mode only', () => {
    const byDefault = resolveNewFeatures(undefined, {})
    if (byDefault.kind !== 'ok') throw new Error('expected ok')
    expect(byDefault.plan.fallbackTranslations?.['en-GB']?.trim()).not.toBe('')
    expect(byDefault.plan.fallbackTranslations?.['zh-HK']?.trim()).not.toBe('')

    const custom = resolveNewFeatures(undefined, {
      text: '自定义',
      translations: Object.fromEntries(DEFAULT_LANGUAGES.map(lang => [lang, `${lang} text`])),
    })
    if (custom.kind !== 'ok') throw new Error('expected ok')
    expect(custom.plan.mode).toBe('custom')
    expect(custom.plan.fallbackTranslations).toBeUndefined()
  })
})

describe('parseTranslationsJson', () => {
  it('parses a JSON object string', () => {
    expect(parseTranslationsJson('{"zh-CN":"a","en-US":"b"}')).toEqual({ 'zh-CN': 'a', 'en-US': 'b' })
  })

  it('returns undefined for empty input', () => {
    expect(parseTranslationsJson(undefined)).toBeUndefined()
    expect(parseTranslationsJson('  ')).toBeUndefined()
  })

  it('rejects malformed payloads', () => {
    expect(() => parseTranslationsJson('[1,2]')).toThrow(NewFeaturesError)
    expect(() => parseTranslationsJson('{"zh-CN":1}')).toThrow(NewFeaturesError)
    expect(() => parseTranslationsJson('not json')).toThrow(NewFeaturesError)
  })
})
