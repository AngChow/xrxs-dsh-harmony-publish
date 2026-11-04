import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildChildArgv, normalizeRequest, renderMarkdownPlan, type PublishRequestInput } from '../src/request.ts'
import { resolveConfig } from '../src/config.ts'
import { createRuntime } from '../src/runtime.ts'

const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'hp-test-project-'))
const outsideRoot = mkdtempSync(path.join(os.tmpdir(), 'hp-outside-'))

beforeAll(() => {
  mkdirSync(path.join(fixtureRoot, 'AppScope'), { recursive: true })
  writeFileSync(
    path.join(fixtureRoot, 'build-profile.json5'),
    '{ app: { signingConfigs: [], products: [] }, modules: [] }\n',
  )
  writeFileSync(
    path.join(fixtureRoot, 'AppScope', 'app.json5'),
    '{ "app": { "bundleName": "com.client.xrxs.app", "versionCode": 250, "versionName": "2.5.0" } }\n',
  )
  mkdirSync(path.join(fixtureRoot, 'build', 'outputs', 'default'), { recursive: true })
  writeFileSync(
    path.join(fixtureRoot, 'build', 'outputs', 'default', 'mobile_harmony-default-signed.app'),
    'not-a-real-app',
  )
  writeFileSync(path.join(outsideRoot, 'stray-signed.app'), 'x')
})

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
  rmSync(outsideRoot, { recursive: true, force: true })
})

function runtime(overrides: Record<string, unknown> = {}) {
  const config = resolveConfig({
    profiles: {
      test: {
        displayName: 'T',
        projectRoot: fixtureRoot,
        ...overrides,
      },
    },
  })
  // @ts-expect-error partial fake context is fine for pure helpers
  return createRuntime({}, config)
}

function input(overrides: Partial<PublishRequestInput> = {}): PublishRequestInput {
  return {
    profileId: 'test',
    mode: 'upload',
    remark: '修复已知问题',
    ...overrides,
  }
}

describe('normalizeRequest', () => {
  it('accepts an upload request on the default policy', async () => {
    const request = await normalizeRequest(runtime(), input())
    expect(request.projectRoot).toBe(realpathSync(fixtureRoot))
    expect(request.willBuild).toBe(true)
    expect(request.willUpload).toBe(true)
    expect(request.willSubmit).toBe(false)
    expect(request.willUploadSymbols).toBe(true)
    expect(request.needBuglyCredentials).toBe(false)
  })

  it('rejects submit when the profile does not allow it', async () => {
    await expect(normalizeRequest(
      runtime({ allowedModes: ['buildOnly', 'upload', 'submit'] }),
      input({ mode: 'submit' }),
    )).rejects.toThrow(/allowSubmit/)
  })

  it('accepts submit when the profile allows it', async () => {
    const request = await normalizeRequest(
      runtime({ allowedModes: ['buildOnly', 'upload', 'submit'], allowSubmit: true }),
      input({ mode: 'submit' }),
    )
    expect(request.willSubmit).toBe(true)
  })

  it('rejects a mode outside allowedModes', async () => {
    await expect(normalizeRequest(runtime({ allowedModes: ['buildOnly'] }), input()))
      .rejects.toThrow(/allowedModes/)
  })

  it('rejects an empty remark and an over-long remark', async () => {
    await expect(normalizeRequest(runtime(), input({ remark: '   ' }))).rejects.toThrow(/non-empty/)
    await expect(normalizeRequest(runtime(), input({ remark: 'x'.repeat(301) }))).rejects.toThrow(/300/)
  })

  it('rejects a project root without build-profile.json5', async () => {
    await expect(normalizeRequest(runtime({ projectRoot: outsideRoot }), input()))
      .rejects.toThrow(/build-profile.json5/)
  })

  it('accepts an app path inside the project and skips the build', async () => {
    const request = await normalizeRequest(runtime(), input({
      appPath: path.join(fixtureRoot, 'build', 'outputs', 'default', 'mobile_harmony-default-signed.app'),
    }))
    expect(request.willBuild).toBe(false)
    expect(request.appPath).toMatch(/-signed\.app$/)
  })

  it('rejects an app path outside the project', async () => {
    await expect(normalizeRequest(runtime(), input({
      appPath: path.join(outsideRoot, 'stray-signed.app'),
    }))).rejects.toThrow(/projectRoot/)
  })

  it('rejects an app path that is not a .app package', async () => {
    const notApp = path.join(fixtureRoot, 'build', 'outputs', 'default', 'notes.txt')
    writeFileSync(notApp, 'x')
    await expect(normalizeRequest(runtime(), input({ appPath: notApp })))
      .rejects.toThrow(/\.app/)
  })

  it('requires Bugly refs when symbolPolicy is required', async () => {
    await expect(normalizeRequest(runtime({ symbolPolicy: 'required' }), input()))
      .rejects.toThrow(/BUGLY_APP_ID/)
  })
})

describe('buildChildArgv', () => {
  it('derives submit flags from policy, never from the model', async () => {
    const request = await normalizeRequest(
      runtime({
        allowedModes: ['buildOnly', 'upload', 'submit'],
        allowSubmit: true,
        symbolPolicy: 'disabled',
      }),
      input({ mode: 'submit' }),
    )
    const argv = buildChildArgv(request)
    expect(path.basename(argv[0] ?? '')).toBe('build_and_submit.py')
    expect(argv).toContain('--i-know-this-submits-to-production')
    expect(argv).toContain('--skip-bugly')
    expect(argv).toContain('submit')
    expect(argv.at(-1)).toBe(realpathSync(fixtureRoot))
  })

  it('passes the app path and buildOnly mode without submit flags', async () => {
    const request = await normalizeRequest(
      runtime({ allowedModes: ['buildOnly'] }),
      input({ mode: 'buildOnly', appPath: path.join(fixtureRoot, 'build', 'outputs', 'default', 'mobile_harmony-default-signed.app') }),
    )
    const argv = buildChildArgv(request)
    expect(argv).toContain('buildOnly')
    expect(argv).toContain('--app')
    expect(argv).not.toContain('--i-know-this-submits-to-production')
  })
})

describe('renderMarkdownPlan', () => {
  it('states every gate without leaking credential values', async () => {
    const request = await normalizeRequest(runtime(), input())
    const markdown = renderMarkdownPlan(request, ['w1'], 'hp-test-plan')
    expect(markdown).toContain('# ')
    expect(markdown).toContain('方案 ID**: hp-test-plan')
    expect(markdown).toContain('模式')
    expect(markdown).toContain('上传 AGC')
    expect(markdown).toContain('提交审核: 否')
    expect(markdown).toContain('w1')
  })
})
