import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  parseProgressMarker,
  parseResultMarker,
  planSteps,
  renderCardText,
  stepsFromResult,
  tail,
  type ReleaseCard,
} from '../src/card.ts'
import { resolveConfig } from '../src/config.ts'
import { createRuntime } from '../src/runtime.ts'
import { registerPlanTool } from '../src/tools/plan.ts'
import { registerDoctorTool } from '../src/tools/doctor.ts'

const fixtureRoot = mkdtempSync(path.join(os.tmpdir(), 'hp-card-project-'))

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
})

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

function runtime() {
  const config = resolveConfig({
    profiles: {
      test: {
        displayName: '测试应用',
        projectRoot: fixtureRoot,
      },
    },
  })
  const ctx = {
    credentials: {
      describe: async () => ({ configured: true, source: 'env', writable: false }),
    },
  }
  // @ts-expect-error the plan tool only touches credentials.describe here
  return createRuntime(ctx, config)
}

describe('card text', () => {
  const card: ReleaseCard = {
    v: 1,
    title: '鸿蒙 AGC 提审',
    subtitle: '测试应用 · 提交审核',
    state: 'ok',
    badge: '已完成',
    facts: [{ label: '任务 ID', value: 'job-1' }],
    steps: [
      { label: '构建', state: 'done' },
      { label: '提交审核', state: 'failed' },
    ],
    warnings: ['提审会写线上审核流程'],
    notes: ['用 status 读结果'],
    outputTail: 'tail line',
  }

  it('keeps every section in the model-facing text', () => {
    const rendered = renderCardText(card)
    expect(rendered).toContain('【已完成】鸿蒙 AGC 提审 — 测试应用 · 提交审核')
    expect(rendered).toContain('任务 ID: job-1')
    expect(rendered).toContain('流程: ✓构建 → ✗提交审核')
    expect(rendered).toContain('- 提审会写线上审核流程')
    expect(rendered).toContain('用 status 读结果')
    expect(rendered).toContain('tail line')
  })
})

describe('step projection', () => {
  it('maps the child result entries to done/failed/skipped', () => {
    expect(stepsFromResult([
      { name: 'precheck', ok: true, skipped: false },
      { name: 'signing', ok: true, skipped: true },
      { name: 'build', ok: false, skipped: false },
    ], null)).toEqual([
      { label: '预检', state: 'done' },
      { label: '签名', state: 'skipped' },
      { label: '构建', state: 'failed' },
    ])
  })

  it('derives a running pipeline from the progress marker', () => {
    expect(stepsFromResult(undefined, 'version').map(step => step.state)).toEqual([
      'done',
      'done',
      'active',
      'pending',
      'pending',
      'pending',
      'pending',
      'pending',
    ])
  })

  it('skips steps the request will not run', () => {
    const steps = planSteps({ willBuild: false, willUploadSymbols: false, willUpload: true, willSubmit: false })
    expect(steps.map(step => step.state)).toEqual([
      'pending',
      'pending',
      'skipped',
      'skipped',
      'skipped',
      'pending',
      'skipped',
      'skipped',
    ])
  })
})

describe('job output markers', () => {
  it('takes the last well-formed result payload', () => {
    const output = [
      '@@HARMONY_PUBLISH_RESULT@@ {"ok":false,"steps":[]}',
      '@@HARMONY_PUBLISH_RESULT@@ {"ok":true,"steps":[{"name":"precheck","ok":true}]}',
      '@@HARMONY_PUBLISH_RESULT@@ {broken',
    ].join('\n')
    expect(parseResultMarker(output, '@@HARMONY_PUBLISH_RESULT@@')).toEqual({
      ok: true,
      steps: [{ name: 'precheck', ok: true }],
    })
  })

  it('reads the running step from the progress marker', () => {
    const output = [
      '@@HARMONY_PUBLISH_PROGRESS@@ {"step":"build","message":"[4/7] Release 构建"}',
      '@@HARMONY_PUBLISH_PROGRESS@@ {"step":"upload","message":"[6/7] 上传 AGC"}',
    ].join('\n')
    expect(parseProgressMarker(output, '@@HARMONY_PUBLISH_PROGRESS@@')).toEqual({
      step: 'upload',
      message: '[6/7] 上传 AGC',
    })
  })

  it('tails on a line boundary without exceeding the limit', () => {
    const text = Array.from({ length: 50 }, (_, index) => `line-${String(index)}`).join('\n')
    const sliced = tail(text, 40)
    expect(sliced.length).toBeLessThanOrEqual(40)
    expect(text.endsWith(sliced)).toBe(true)
    expect(sliced.startsWith('line-')).toBe(true)
  })
})

describe('tool contracts', () => {
  it('publishes a card through presentationMeta and text through render', async () => {
    const tool = registerPlanTool(runtime())
    const value = await tool.execute({
      profileId: 'test',
      mode: 'buildOnly',
      remark: '修复登录问题',
    })
    expect(typeof tool.output.render).toBe('function')
    expect(typeof tool.output.presentationMeta).toBe('function')

    const card = (value as unknown as { card: ReleaseCard }).card
    expect(tool.output.presentationMeta!({}, value as never)).toEqual(card)
    const rendered = (tool.output.render!({}, value as never) as { text: string }[]).map(block => block.text).join('\n')
    expect(rendered).toBe(renderCardText(card))
    expect(rendered).toContain('鸿蒙发布计划')
    expect(rendered).toContain('修复登录问题')
  })

  it('keeps presentCall for terminal UIs even though the web card ignores it', () => {
    const tool = registerDoctorTool(runtime())
    expect(typeof tool.presentCall).toBe('function')
    expect(typeof tool.output.presentationMeta).toBe('function')
    expect(tool.name).toBe('harmony_publish_doctor')
  })
})