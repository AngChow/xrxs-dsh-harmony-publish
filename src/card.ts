/**
 * Release card model shared by the Host tools and the Web client view.
 *
 * Tools project this value through `output.presentationMeta`, which the Host
 * persists on the `tool/result` event and the Web client receives as the
 * result block's `meta`. The client never parses model-facing text to draw a
 * card; it renders this shape, and falls back to the raw result when absent.
 *
 * @module xrxs-dsh-harmony-publish/card
 */

/** Card tone; the client maps it to a theme token. */
export type CardState = 'running' | 'ok' | 'failed' | 'warn' | 'info'

/** One pipeline step's lifecycle. */
export type CardStepState = 'done' | 'active' | 'pending' | 'failed' | 'skipped'

/**
 * The whole card. A plain object type (not an interface) so it satisfies the
 * `JsonValue` index signature `presentationMeta` returns.
 */
export type ReleaseCard = {
  /** Wire format version; the client refuses unknown versions. */
  v: 1
  title: string
  subtitle?: string
  state: CardState
  badge?: string
  facts?: { label: string; value: string }[]
  steps?: { label: string; state: CardStepState }[]
  warnings?: string[]
  notes?: string[]
  /** Bounded, already-redacted tail of the child process output. */
  outputTail?: string
}

/** Human labels for the pipeline steps the child scripts emit. */
export const STEP_LABELS: Record<string, string> = {
  precheck: '预检',
  signing: '签名',
  version: '版本号',
  build: '构建',
  bugly: 'Bugly 符号表',
  upload: '上传 AGC',
  newFeatures: '新版本特性',
  submit: '提交审核',
}

/** Canonical step order, used when the child reports no explicit list. */
export const STEP_ORDER = ['precheck', 'signing', 'version', 'build', 'bugly', 'upload', 'newFeatures', 'submit'] as const

/** Label for one step id. */
export function stepLabel(name: string): string {
  return STEP_LABELS[name] ?? name
}

const STEP_GLYPH: Record<CardStepState, string> = {
  done: '✓',
  active: '▸',
  pending: '·',
  failed: '✗',
  skipped: '–',
}

/** Model-facing text for one card; also the client's fallback body. */
export function renderCardText(card: ReleaseCard): string {
  const lines: string[] = []
  lines.push(`${card.badge ? `【${card.badge}】` : ''}${card.title}${card.subtitle ? ` — ${card.subtitle}` : ''}`)
  for (const fact of card.facts ?? []) lines.push(`${fact.label}: ${fact.value}`)
  if (card.steps?.length) {
    lines.push(`流程: ${card.steps.map(step => `${STEP_GLYPH[step.state]}${step.label}`).join(' → ')}`)
  }
  if (card.warnings?.length) {
    lines.push('警告:')
    for (const warning of card.warnings) lines.push(`- ${warning}`)
  }
  for (const note of card.notes ?? []) lines.push(note)
  if (card.outputTail?.trim()) {
    lines.push('', '输出尾部:')
    lines.push(card.outputTail.trimEnd())
  }
  return lines.join('\n')
}

/** Marker lines are meta-channel traffic; keep them out of card text. */
export function stripMarkers(text: string, prefixes: readonly string[]): string {
  return text
    .split('\n')
    .filter(line => !prefixes.some(prefix => line.startsWith(prefix)))
    .join('\n')
}

/** Last `limit` characters of a text, on a line boundary when possible. */
export function tail(text: string, limit = 2000): string {
  const trimmed = text.trimEnd()
  if (trimmed.length <= limit) return trimmed
  const sliced = trimmed.slice(trimmed.length - limit)
  const newline = sliced.indexOf('\n')
  return newline === -1 ? sliced : sliced.slice(newline + 1)
}

/** Parse the most recent `@@...RESULT@@` payload in a job output tail. */
export function parseResultMarker(
  text: string,
  prefix: string,
): Record<string, unknown> | null {
  let found: Record<string, unknown> | null = null
  for (const line of text.split('\n')) {
    if (!line.startsWith(prefix)) continue
    try {
      const parsed = JSON.parse(line.slice(prefix.length).trim()) as unknown
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        found = parsed as Record<string, unknown>
      }
    } catch {
      // Ignore a malformed or truncated marker line.
    }
  }
  return found
}

/** Parse the most recent `@@...PROGRESS@@` payload in a job output tail. */
export function parseProgressMarker(
  text: string,
  prefix: string,
): { step: string; message: string } | null {
  let found: { step: string; message: string } | null = null
  for (const line of text.split('\n')) {
    if (!line.startsWith(prefix)) continue
    try {
      const parsed = JSON.parse(line.slice(prefix.length).trim()) as {
        step?: unknown
        message?: unknown
      }
      if (typeof parsed.step === 'string' && parsed.step !== '') {
        found = { step: parsed.step, message: typeof parsed.message === 'string' ? parsed.message : '' }
      }
    } catch {
      // Ignore a malformed or truncated marker line.
    }
  }
  return found
}

/** Build the planned pipeline steps for one request. */
export function planSteps(request: {
  willBuild: boolean
  willUploadSymbols: boolean
  willUpload: boolean
  willSubmit: boolean
}): { label: string; state: CardStepState }[] {
  return [
    { label: stepLabel('precheck'), state: 'pending' },
    { label: stepLabel('signing'), state: 'pending' },
    { label: stepLabel('version'), state: request.willBuild ? 'pending' : 'skipped' },
    { label: stepLabel('build'), state: request.willBuild ? 'pending' : 'skipped' },
    { label: stepLabel('bugly'), state: request.willUploadSymbols ? 'pending' : 'skipped' },
    { label: stepLabel('upload'), state: request.willUpload ? 'pending' : 'skipped' },
    { label: stepLabel('newFeatures'), state: request.willSubmit ? 'pending' : 'skipped' },
    { label: stepLabel('submit'), state: request.willSubmit ? 'pending' : 'skipped' },
  ]
}

/**
 * Steps reported by the child's structured result, or derived from the last
 * progress marker while the job is still running.
 */
export function stepsFromResult(
  entries: unknown,
  currentStep: string | null,
): { label: string; state: CardStepState }[] {
  if (Array.isArray(entries) && entries.length > 0) {
    const steps: { label: string; state: CardStepState }[] = []
    for (const entry of entries) {
      if (entry === null || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const name = typeof record['name'] === 'string' ? record['name'] : null
      if (name === null) continue
      const state: CardStepState = record['skipped'] === true
        ? 'skipped'
        : record['ok'] === true ? 'done' : 'failed'
      steps.push({ label: stepLabel(name), state })
    }
    if (steps.length > 0) return steps
  }

  const index = currentStep === null ? -1 : STEP_ORDER.indexOf(currentStep as never)
  return STEP_ORDER.map((name, position) => ({
    label: stepLabel(name),
    state: position < index ? 'done' : position === index ? 'active' : 'pending',
  }))
}