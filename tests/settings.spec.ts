import { describe, expect, it } from 'vitest'
import { resolveConfig, type Config as ConfigShape } from '../src/config.ts'
import {
  applySettingsPatch,
  buildCatalog,
  createSettingsApi,
  derivedCredentialRef,
  ensureCredentialRefs,
  needsAgc,
  needsBugly,
  plainOnlyKeys,
} from '../src/settings.ts'
import type { PluginRuntime } from '../src/runtime.ts'

function baseConfig(): ConfigShape {
  return {
    pythonExecutable: 'python3',
    profiles: {
      'xrxs-harmony': {
        displayName: '薪人薪事 鸿蒙',
        projectRoot: '/tmp/mobile_harmony',
        productName: 'default',
        bundleName: 'com.client.xrxs.app',
        allowedModes: ['buildOnly', 'upload'],
        allowSubmit: false,
        symbolPolicy: 'optional',
        credentialRefs: {
          AGC_CLIENT_ID: 'HARMONY_PUBLISH_XRXS_AGC_CLIENT_ID',
        },
        plainEnv: { AGC_APP_ID: '5765880207855265013' },
      },
    },
  }
}

describe('derivedCredentialRef', () => {
  it('builds an environment-shaped ref from the profile id', () => {
    expect(derivedCredentialRef('xrxs-harmony', 'AGC_CLIENT_ID'))
      .toBe('HARMONY_PUBLISH_XRXS_HARMONY_AGC_CLIENT_ID')
    expect(derivedCredentialRef('app_2', 'BUGLY_APP_KEY'))
      .toBe('HARMONY_PUBLISH_APP_2_BUGLY_APP_KEY')
  })
})

describe('needsAgc / needsBugly', () => {
  it('treats buildOnly as needing no AGC credentials', () => {
    expect(needsAgc({ allowedModes: ['buildOnly'] })).toBe(false)
    expect(needsAgc({ allowedModes: ['buildOnly', 'upload'] })).toBe(true)
    expect(needsAgc({})).toBe(false)
  })

  it('maps symbolPolicy to Bugly usage', () => {
    expect(needsBugly({ symbolPolicy: 'disabled' })).toBe(false)
    expect(needsBugly({ symbolPolicy: 'required' })).toBe(true)
    expect(needsBugly({})).toBe(true)
  })
})

describe('ensureCredentialRefs', () => {
  it('keeps existing refs and adds one per key of the active integrations', () => {
    const refs = ensureCredentialRefs('xrxs-harmony', baseConfig().profiles!['xrxs-harmony']!)
    expect(refs['AGC_CLIENT_ID']).toBe('HARMONY_PUBLISH_XRXS_AGC_CLIENT_ID')
    expect(refs['AGC_CLIENT_SECRET']).toBe('HARMONY_PUBLISH_XRXS_HARMONY_AGC_CLIENT_SECRET')
    expect(refs['BUGLY_APP_ID']).toBe('HARMONY_PUBLISH_XRXS_HARMONY_BUGLY_APP_ID')
  })

  it('skips AGC refs for buildOnly and Bugly refs when symbols are disabled', () => {
    const profile = {
      ...baseConfig().profiles!['xrxs-harmony']!,
      allowedModes: ['buildOnly' as const],
      symbolPolicy: 'disabled' as const,
    }
    const refs = ensureCredentialRefs('app', profile)
    expect(refs['AGC_CLIENT_SECRET']).toBeUndefined()
    expect(refs['BUGLY_APP_ID']).toBeUndefined()
  })
})

describe('applySettingsPatch', () => {
  it('merges page values, normalises paths and orders modes', () => {
    const next = applySettingsPatch(baseConfig(), {
      profiles: {
        'xrxs-harmony': {
          displayName: '改名后',
          projectRoot: '/tmp/mobile_harmony/',
          bundleName: 'com.client.xrxs.app',
          allowedModes: ['submit', 'buildOnly'],
          symbolPolicy: 'required',
          plainEnv: { AGC_APP_ID: '123' },
        },
      },
    })
    const profile = next.profiles!['xrxs-harmony']!
    expect(profile.projectRoot).toBe('/tmp/mobile_harmony')
    // canonical order: increasing blast radius
    expect(profile.allowedModes).toEqual(['buildOnly', 'submit'])
    expect(profile.symbolPolicy).toBe('required')
    expect(profile.credentialRefs!['BUGLY_APP_KEY']).toBe('HARMONY_PUBLISH_XRXS_HARMONY_BUGLY_APP_KEY')
    expect(profile.plainEnv).toEqual({ AGC_APP_ID: '123' })
  })

  it('drops an emptied bundleName instead of storing an empty string', () => {
    const next = applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-harmony': { bundleName: '' } },
    })
    expect(next.profiles!['xrxs-harmony']!.bundleName).toBeUndefined()
  })

  it('rejects a relative projectRoot', () => {
    expect(() => applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-harmony': { projectRoot: 'mobile_harmony' } },
    })).toThrow(/absolute path/)
  })

  it('rejects an invalid bundleName', () => {
    expect(() => applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-harmony': { bundleName: 'not a bundle' } },
    })).toThrow(/bundleName/)
  })

  it('rejects an empty mode list', () => {
    expect(() => applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-harmony': { allowedModes: [] } },
    })).toThrow(/at least one mode/)
  })

  it('requires explicit confirmation to enable submit', () => {
    const payload = { profiles: { 'xrxs-harmony': { allowSubmit: true } } }
    expect(() => applySettingsPatch(baseConfig(), payload)).toThrow(/confirmation/)
    const next = applySettingsPatch(baseConfig(), { ...payload, confirmSubmit: true })
    expect(next.profiles!['xrxs-harmony']!.allowSubmit).toBe(true)
  })

  it('does not ask again while submit stays enabled', () => {
    const once = applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-harmony': { allowSubmit: true } },
      confirmSubmit: true,
    })
    const twice = applySettingsPatch(once, { profiles: { 'xrxs-harmony': { allowSubmit: true } } })
    expect(twice.profiles!['xrxs-harmony']!.allowSubmit).toBe(true)
  })

  it('rejects secret-shaped keys in plainEnv', () => {
    expect(() => applySettingsPatch(baseConfig(), {
      profiles: { 'xrxs-harmony': { plainEnv: { AGC_CLIENT_SECRET: 'oops' } } },
    })).toThrow(/secret-shaped/)
  })

  it('adds and removes profiles, and refuses to delete the last one', () => {
    const added = applySettingsPatch(baseConfig(), {
      profiles: {
        'app-two': {
          displayName: '第二个应用',
          projectRoot: '/tmp/two',
          allowedModes: ['buildOnly'],
        },
      },
    })
    expect(Object.keys(added.profiles!).sort()).toEqual(['app-two', 'xrxs-harmony'])
    const removed = applySettingsPatch(added, { remove: ['app-two'] })
    expect(Object.keys(removed.profiles!)).toEqual(['xrxs-harmony'])
    expect(() => applySettingsPatch(removed, { remove: ['xrxs-harmony'] })).toThrow(/at least one/)
  })

  it('rewrites global settings and drops an emptied runtimeDir', () => {
    const next = applySettingsPatch({ ...baseConfig(), runtimeDir: '/tmp/rt' }, {
      global: { pythonExecutable: '/opt/python3', runtimeDir: '', outputMaxBytes: 65536, auditEnabled: false },
    })
    expect(next.pythonExecutable).toBe('/opt/python3')
    expect(next.runtimeDir).toBeUndefined()
    expect(next.outputMaxBytes).toBe(65536)
    expect(next.auditEnabled).toBe(false)
  })
})

describe('catalog', () => {
  it('offers the three modes, three symbol policies and both secret groups', () => {
    const catalog = buildCatalog()
    expect(catalog.modes.map(mode => mode.id)).toEqual(['buildOnly', 'upload', 'submit'])
    expect(catalog.symbolPolicies.map(policy => policy.value)).toEqual(['required', 'optional', 'disabled'])
    expect(catalog.secretGroups.map(group => group.id)).toEqual(['agc', 'bugly'])
    expect(catalog.secretGroups[0]!.keys.map(key => key.envKey)).toEqual(['AGC_CLIENT_ID', 'AGC_CLIENT_SECRET'])
  })

  it('only offers plain-only keys in plainEnv groups', () => {
    const plain = plainOnlyKeys()
    expect(plain).toContain('AGC_APP_ID')
    expect(plain).not.toContain('AGC_CLIENT_SECRET')
    const offered = buildCatalog().plainGroups.flatMap(group => group.keys.map(key => key.envKey))
    for (const key of offered) expect(plain).toContain(key)
  })
})

/* ------------------------------------------------------------------ *
 * Settings API wiring (fake credentials store + fake config editor)
 * ------------------------------------------------------------------ */

function fakeRuntime(raw: ConfigShape = baseConfig()) {
  const secrets = new Map<string, string>()
  const writes: ConfigShape[] = []
  const runtime = {
    ctx: {
      fiber: { entry: { id: 'xrxs-harmony-publish' } },
      credentials: {
        describe: async (ref: string) => ({
          configured: secrets.has(ref),
          source: secrets.has(ref) ? 'file' : undefined,
          writable: true,
        }),
        set: async (ref: string, value: string) => {
          secrets.set(ref, value)
        },
        unset: async (ref: string) => {
          secrets.delete(ref)
        },
      },
      get: (service: string) =>
        service === 'configEditor'
          ? {
              edit: async (entry: unknown, change: (cur: ConfigShape | undefined) => ConfigShape) => {
                writes.push(change(raw))
              },
            }
          : undefined,
    },
    config: resolveConfig(raw),
    rawConfig: raw,
    activeRuns: new Map<string, string>(),
    defaultRuntimeDir: '/tmp/harmony-publish',
  }
  return { api: createSettingsApi(runtime as unknown as PluginRuntime), secrets, writes }
}

describe('createSettingsApi', () => {
  it('reads profiles with credential state but never a value', async () => {
    const { api, secrets } = fakeRuntime()
    secrets.set('HARMONY_PUBLISH_XRXS_AGC_CLIENT_ID', 'secret-value')
    const snapshot = await api.read()
    expect(snapshot.profiles['xrxs-harmony']!.displayName).toBe('薪人薪事 鸿蒙')
    expect(snapshot.profiles['xrxs-harmony']!.productName).toBe('default')
    expect(snapshot.credentials['xrxs-harmony']!['AGC_CLIENT_ID']).toEqual({
      ref: 'HARMONY_PUBLISH_XRXS_AGC_CLIENT_ID',
      configured: true,
      source: 'file',
      writable: true,
    })
    expect(JSON.stringify(snapshot)).not.toContain('secret-value')
    expect(snapshot.catalog.modes).toHaveLength(3)
  })

  it('stores and clears a credential for a mapped env key', async () => {
    const { api, secrets } = fakeRuntime()
    const saved = await api.saveCredential({ profileId: 'xrxs-harmony', envKey: 'AGC_CLIENT_ID', value: '  abc123  ' })
    expect(saved.configured).toBe(true)
    expect(secrets.get('HARMONY_PUBLISH_XRXS_AGC_CLIENT_ID')).toBe('abc123')
    const cleared = await api.unsetCredential({ profileId: 'xrxs-harmony', envKey: 'AGC_CLIENT_ID' })
    expect(cleared.configured).toBe(false)
    expect(secrets.size).toBe(0)
  })

  it('refuses a credential whose env key is not mapped yet', async () => {
    const { api } = fakeRuntime()
    await expect(api.saveCredential({
      profileId: 'xrxs-harmony',
      envKey: 'BUGLY_APP_ID',
      value: 'x',
    })).rejects.toThrow(/save the configuration first/)
  })

  it('writes the merged configuration through the editor', async () => {
    const { api, writes } = fakeRuntime()
    const result = await api.save({
      profiles: { 'xrxs-harmony': { displayName: '改名后', allowedModes: ['buildOnly', 'upload', 'submit'] } },
    })
    expect(result.saved).toEqual(['xrxs-harmony'])
    expect(writes).toHaveLength(1)
    const written = writes[0]!
    expect(written.profiles!['xrxs-harmony']!.displayName).toBe('改名后')
    expect(written.profiles!['xrxs-harmony']!.allowedModes).toEqual(['buildOnly', 'upload', 'submit'])
    expect(written.profiles!['xrxs-harmony']!.credentialRefs!['AGC_CLIENT_SECRET'])
      .toBe('HARMONY_PUBLISH_XRXS_HARMONY_AGC_CLIENT_SECRET')
  })
})