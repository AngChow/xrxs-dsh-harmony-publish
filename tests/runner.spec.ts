import { describe, expect, it } from 'vitest'
import { buildRunnerArgv, extractResult, stripProtocol } from '../src/runner.ts'
import { createRedactor, nullRedactor } from '../src/redact.ts'

describe('runner protocol parsing', () => {
  it('extracts the structured result and removes protocol lines', () => {
    const text = [
      '[INFO] building',
      '@@HARMONY_PUBLISH_PROGRESS@@ {"step":"build","message":"1/4"}',
      '@@HARMONY_PUBLISH_RESULT@@ {"ok":true,"exitCode":0}',
      'done',
    ].join('\n')
    const parsed = extractResult(text)
    expect(parsed.result).toEqual({ ok: true, exitCode: 0 })
    expect(parsed.withoutMarkers).toContain('[INFO] building')
    expect(parsed.withoutMarkers).toContain('done')
    expect(parsed.withoutMarkers).not.toContain('@@HARMONY_PUBLISH')
  })

  it('tolerates malformed result markers', () => {
    expect(extractResult('@@HARMONY_PUBLISH_RESULT@@ {oops').result).toBeNull()
  })

  it('strips protocol lines from live output', () => {
    const text = 'a\n@@HARMONY_PUBLISH_PROGRESS@@ {"step":"x"}\nb'
    expect(stripProtocol(text)).toBe('a\nb')
  })

  it('builds a runner argv with the interpreter prefix after --', () => {
    const argv = buildRunnerArgv({
      pythonExecutable: 'python3',
      logDir: '/tmp/logs',
      label: 'plan',
      redactKeys: [],
      childArgv: ['build_and_submit.py', '--mode', 'upload', '/p'],
    })
    expect(argv[0]).toBe('python3')
    expect(argv).toContain('--log-dir')
    expect(argv.indexOf('--')).toBeGreaterThan(0)
    expect(argv.slice(argv.indexOf('--') + 1)[0]).toBe('python3')
  })
})

describe('redactor', () => {
  it('replaces exact secret substrings only', () => {
    const redactor = createRedactor(['super-secret-value', 'abc'])
    expect(redactor.redact('token=super-secret-value')).toBe('token=[redacted]')
    expect(redactor.redact('nothing here')).toBe('nothing here')
    // values shorter than 4 characters are ignored to avoid destroying output
    expect(redactor.redact('abc')).toBe('abc')
  })

  it('walks nested structures', () => {
    const redactor = createRedactor(['secret-value'])
    expect(redactor.redactKnown({ a: ['secret-value'], b: { c: 'x' } }))
      .toEqual({ a: ['[redacted]'], b: { c: 'x' } })
    expect(nullRedactor.redactKnown({ a: 'secret-value' })).toEqual({ a: 'secret-value' })
  })
})
