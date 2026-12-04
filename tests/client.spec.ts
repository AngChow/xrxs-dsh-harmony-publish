import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

/**
 * The client half only runs inside the Harness browser module table. This spec
 * loads the built bundle against a stub `window.__ModuleLoader__` and a stub
 * `react`, then checks the registration surface and the card rendering paths.
 */

type Registration = {
  id: string
  factory: (require: (id: string) => unknown) => unknown
}

type VNode = { type: unknown; props: Record<string, unknown>; children: unknown[] }

const react = {
  createElement: (type: unknown, props: unknown, ...children: unknown[]): VNode => ({
    type,
    props: (props ?? {}) as Record<string, unknown>,
    children: children.flat(),
  }),
}

const TOOL_KEYS = [
  'harmony_publish_doctor',
  'harmony_publish_plan',
  'harmony_publish_preflight',
  'harmony_publish_start',
  'harmony_publish_status',
]

function loadBundle(): Registration[] {
  let source: string
  try {
    source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  } catch {
    throw new Error('lib/client.js is missing; run `pnpm build` before `pnpm test`')
  }
  const registrations: Registration[] = []
  const context = {
    window: {
      __ModuleLoader__: {
        load: (registration: Registration) => {
          registrations.push(registration)
        },
      },
    },
    console,
  }
  vm.runInNewContext(source, context, { filename: 'lib/client.js' })
  return registrations
}

function materialize(): { id: string; inject: string[]; apply: (ctx: unknown) => unknown } {
  const registrations = loadBundle()
  expect(registrations).toHaveLength(1)
  const register = registrations[0]!
  const exported = register.factory(id => {
    if (id === 'react') return react
    throw new Error(`unexpected module request: ${id}`)
  }) as { inject: string[]; apply: (ctx: unknown) => unknown } | undefined
  expect(exported).toBeDefined()
  expect(exported!.inject).toEqual(['slots', 'layout'])
  expect(typeof exported!.apply).toBe('function')
  return { id: register.id, inject: exported!.inject, apply: exported!.apply }
}

type Recorded = { name: string; key: string | undefined; component: (props: unknown) => VNode }

/** Run `apply` against a recording slot registry. */
function registrations(key?: string): Recorded[] {
  const { apply } = materialize()
  const recorded: Recorded[] = []
  const ctx = {
    get: (_name: string) => undefined,
    slots: {
      inject: (_name: string, callback: () => unknown) => callback(),
      register: (options: { name?: string; key?: string }, component: (props: unknown) => VNode) => {
        recorded.push({ name: options.name ?? '', key: options.key, component })
        return () => undefined
      },
    },
  }
  apply(ctx)
  return key === undefined ? recorded : recorded.filter(entry => entry.key === key)
}

/** Tool views only; the panel registrations use `id`/`name` instead of `key`. */
function toolViews(): Recorded[] {
  return registrations().filter(entry => entry.name === 'tool.call.toolview')
}

/** Every string rendered inside a tree. */
function text(node: unknown, out: string[] = []): string[] {
  if (typeof node === 'string') out.push(node)
  else if (Array.isArray(node)) for (const child of node) text(child, out)
  else if (node !== null && typeof node === 'object' && 'children' in node) {
    for (const child of (node as VNode).children) text(child, out)
  }
  return out
}

function renderCard(card: Record<string, unknown>, extra: Record<string, unknown> = {}): string[] {
  const entry = registrations('harmony_publish_start')[0]!
  const props = {
    toolName: 'harmony_publish_start',
    phase: 'result',
    block: { kind: 'result', meta: card, content: [{ type: 'text', text: 'raw result' }] },
    useDisclosure: () => ({ expanded: true, toggle: () => undefined }),
    ...extra,
  }
  return text(entry.component(props))
}

describe('client bundle', () => {
  it('registers under the package name the manifest declares', () => {
    expect(materialize().id).toBe('xrxs-dsh-harmony-publish')
  })

  it('registers one tool view per publish tool', () => {
    expect(toolViews().map(entry => entry.key)).toEqual(TOOL_KEYS)
  })

  it('registers the settings entry plus its main panel', () => {
    const names = registrations().map(entry => entry.name)
    expect(names).toContain('sidebar.panellist')
    expect(names).toContain('main')
  })

  it('renders a start card from presentation metadata', () => {
    const rendered = renderCard({
      v: 1,
      title: '鸿蒙 AGC 提审',
      subtitle: '薪人薪事鸿蒙版 · 提交审核',
      state: 'running',
      badge: '已启动',
      facts: [{ label: '任务 ID', value: 'job-42' }],
      steps: [
        { label: '构建', state: 'active' },
        { label: '上传 AGC', state: 'pending' },
      ],
      warnings: ['提审会写线上审核流程'],
    }).join('\n')
    expect(rendered).toContain('鸿蒙 AGC 提审')
    expect(rendered).toContain('已启动')
    expect(rendered).toContain('job-42')
    expect(rendered).toContain('上传 AGC')
    expect(rendered).toContain('提审会写线上审核流程')
  })

  it('falls back to the result text when no card was recorded', () => {
    const entry = registrations('harmony_publish_status')[0]!
    const rendered = text(entry.component({
      toolName: 'harmony_publish_status',
      phase: 'result',
      block: { kind: 'result', content: [{ type: 'text', text: 'legacy text output' }] },
      useDisclosure: () => ({ expanded: true, toggle: () => undefined }),
    })).join('\n')
    expect(rendered).toContain('legacy text output')
  })

  it('shows a failed call\'s error message instead of an empty card', () => {
    const entry = registrations('harmony_publish_status')[0]!
    const rendered = text(entry.component({
      toolName: 'harmony_publish_status',
      phase: 'result',
      block: { kind: 'result', isError: true, error: { message: 'job not found' }, content: [] },
      useDisclosure: () => ({ expanded: true, toggle: () => undefined }),
    })).join('\n')
    expect(rendered).toContain('job not found')
  })

  it('ignores an unknown card version instead of rendering garbage', () => {
    const rendered = renderCard({ v: 2, title: 'future card' }).join('\n')
    expect(rendered).not.toContain('future card')
    expect(rendered).toContain('raw result')
  })

  it('summarizes args while the call is still starting', () => {
    const entry = registrations('harmony_publish_start')[0]!
    const rendered = text(entry.component({
      toolName: 'harmony_publish_start',
      phase: 'start',
      block: { phase: 'start', args: { profileId: 'xrxs', mode: 'submit' } },
      useDisclosure: () => ({ expanded: false, toggle: () => undefined }),
    })).join('\n')
    expect(rendered).toContain('xrxs')
    expect(rendered).toContain('运行中')
  })
})