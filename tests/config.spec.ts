import { describe, expect, it } from 'vitest'
import { resolveConfig, getProfile, type Config } from '../src/config.ts'

const validProfile = {
  displayName: 'XRXS Harmony',
  projectRoot: '/tmp/hp-test-project',
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  return { profiles: { test: { ...validProfile } }, ...overrides }
}

describe('config validation', () => {
  it('applies safe defaults for a minimal profile', () => {
    const config = resolveConfig(baseConfig())
    const profile = config.profiles.test
    expect(profile?.productName).toBe('default')
    expect(profile?.allowedModes).toEqual(['buildOnly', 'upload'])
    expect(profile?.allowSubmit).toBe(false)
    expect(profile?.symbolPolicy).toBe('optional')
    expect(profile?.requireManagedCredentialSource).toBe(true)
    expect(profile?.appArtifactGlob).toBe('**/build/outputs/**/*-signed.app')
  })

  it('rejects a relative projectRoot', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, projectRoot: 'relative/path' } },
    })).toThrow(/absolute/)
  })

  it('rejects unknown modes', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, allowedModes: ['buildOnly', 'deploy' as never] } },
    })).toThrow(/unknown mode/)
  })

  it('rejects an invalid symbolPolicy', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, symbolPolicy: 'always' as never } },
    })).toThrow(/symbolPolicy/)
  })

  it('rejects a relative artifact glob', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, appArtifactGlob: '/abs/**/*.app' } },
    })).toThrow(/relative/)
  })

  it('rejects secret-shaped keys in plainEnv', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, plainEnv: { AGC_CLIENT_SECRET: 'x' } } },
    })).toThrow(/secret-shaped/)
  })

  it('rejects keys outside the plainEnv allowlist', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, plainEnv: { RANDOM_KEY: 'x' } } },
    })).toThrow(/allowlist/)
  })

  it('rejects an invalid credential reference', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, credentialRefs: { AGC_CLIENT_ID: 'not a ref' } } },
    })).toThrow(/credential reference/)
  })

  it('accepts a fully configured profile', () => {
    const config = resolveConfig({
      profiles: {
        test: {
          ...validProfile,
          bundleName: 'com.client.xrxs.app',
          allowedModes: ['buildOnly', 'upload', 'submit'],
          allowSubmit: true,
          symbolPolicy: 'required',
          credentialRefs: {
            AGC_CLIENT_ID: 'HARMONY_PUBLISH_XRXS_AGC_CLIENT_ID',
            AGC_CLIENT_SECRET: 'HARMONY_PUBLISH_XRXS_AGC_CLIENT_SECRET',
            BUGLY_APP_ID: 'HARMONY_PUBLISH_XRXS_BUGLY_APP_ID',
            BUGLY_APP_KEY: 'HARMONY_PUBLISH_XRXS_BUGLY_APP_KEY',
          },
          plainEnv: { AGC_APP_ID: '123456', DEVECO_CLI: '/opt/homebrew/bin/devecocli' },
        },
      },
    })
    expect(config.profiles.test?.allowSubmit).toBe(true)
    expect(config.profiles.test?.credentialRefs.AGC_CLIENT_SECRET).toBe('HARMONY_PUBLISH_XRXS_AGC_CLIENT_SECRET')
  })

  it('rejects a malformed bundleName', () => {
    expect(() => resolveConfig({
      profiles: { test: { ...validProfile, bundleName: 'not-a-bundle' } },
    })).toThrow(/bundleName/)
  })

  it('reports unknown profile ids with known ids', () => {
    const config = resolveConfig(baseConfig())
    expect(() => getProfile(config, 'nope')).toThrow(/known: test/)
  })
})
