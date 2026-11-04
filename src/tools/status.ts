/**
 * harmony_publish_status: non-consuming status for a plugin-owned job.
 *
 * @module xrxs-dsh-harmony-publish/tools/status
 */

import { JobId } from '@deepseek-ai/dsh-jobs'
import { defineTool } from '@deepseek-ai/dsh-tools'
import {
  parseProgressMarker,
  parseResultMarker,
  renderCardText,
  stepsFromResult,
  stripMarkers,
  tail,
  type CardState,
  type ReleaseCard,
} from '../card.ts'
import { PROGRESS_PREFIX, RESULT_PREFIX } from '../runner.ts'
import { toolError, type PluginRuntime } from '../runtime.ts'

/** Job lifecycle to card tone. */
function cardState(status: string): CardState {
  if (status === 'completed') return 'ok'
  if (status === 'failed') return 'failed'
  if (status === 'killed') return 'warn'
  return 'running'
}

/** Job lifecycle to a short badge. */
function badgeOf(status: string): string {
  if (status === 'completed') return '已完成'
  if (status === 'failed') return '失败'
  if (status === 'killed') return '已取消'
  if (status === 'stopping') return '取消中'
  return '运行中'
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false })
}

/** Identity facts carried by the child's structured result. */
function identityFacts(result: Record<string, unknown> | null): { label: string; value: string }[] {
  if (result === null) return []
  const identity = result['identity']
  if (identity === null || typeof identity !== 'object') return []
  const record = identity as Record<string, unknown>
  const facts: { label: string; value: string }[] = []
  if (typeof record['bundleName'] === 'string') facts.push({ label: 'Bundle', value: record['bundleName'] })
  if (typeof record['versionName'] === 'string') {
    const code = typeof record['versionCode'] === 'number' || typeof record['versionCode'] === 'string'
      ? ` (${String(record['versionCode'])})`
      : ''
    facts.push({ label: '版本', value: `${record['versionName']}${code}` })
  }
  return facts
}

function issueList(result: Record<string, unknown> | null): string[] {
  if (result === null) return []
  const issues = result['issues']
  return Array.isArray(issues) ? issues.map(String) : []
}

export function registerStatusTool(runtime: PluginRuntime) {
  return defineTool({
    name: 'harmony_publish_status',
    description:
      'Read non-consuming status and redacted output for a HarmonyOS publish background job. Safe to call repeatedly.',
    parameters: {
      jobId: { type: 'string', required: true, description: 'Job id returned by harmony_publish_start.' },
      fromByte: { type: 'integer', description: 'Output stream offset to resume from; defaults to 0.' },
      maxBytes: { type: 'integer', description: 'Maximum output bytes to return; bounded by plugin outputMaxBytes.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{
        type: 'text',
        text: renderCardText((value as unknown as { card: ReleaseCard }).card),
      }],
      presentationMeta: (_args, value) => (value as unknown as { card: ReleaseCard }).card,
    },
    presentCall: args => ({
      card: 'generic' as const,
      title: `查询鸿蒙发布任务状态 (${String(args.jobId)})`,
      kind: 'read' as const,
    }),
    async execute(args, exec) {
      const { ctx, config } = runtime
      const sessionId = exec.agent?.id
      const view = ctx.jobs.get(JobId(args.jobId), sessionId)
      if (!view) toolError(`job "${args.jobId}" not found or not visible to this session`)

      const from = args.fromByte ?? 0
      const read = ctx.jobs.readAt(JobId(args.jobId), from, sessionId)
      const redactor = (await import('../redact.ts')).nullRedactor
      const budget = Math.min(args.maxBytes ?? config.outputMaxBytes, config.outputMaxBytes)
      let text = read.chunks.map(chunk => chunk.text).join('')
      if (text.length > budget) text = text.slice(-budget)

      const output = redactor.redact(text)
      const result = parseResultMarker(output, RESULT_PREFIX)
      const progress = parseProgressMarker(output, PROGRESS_PREFIX)
      const duration = view.finishedAt === undefined ? null : view.finishedAt - view.startedAt
      const issues = issueList(result)
      const notes: string[] = []
      if (read.lossy) notes.push('日志头部已被环形缓冲丢弃；用 fromByte 从更早偏移读取。')
      if (issues.length > 0) notes.push('问题详情见输出尾部。')

      const facts = [
        { label: '任务 ID', value: view.id },
        { label: '状态', value: view.status },
        ...(progress === null ? [] : [{ label: '当前步骤', value: progress.message || progress.step }]),
        ...identityFacts(result),
        { label: '开始时间', value: formatTime(view.startedAt) },
        ...(duration === null ? [] : [{ label: '耗时', value: `${String(Math.round(duration / 1000))} 秒` }]),
        { label: '日志字节', value: `${String(read.next)} / ${String(view.output.total)}` },
      ]

      const card: ReleaseCard = {
        v: 1,
        title: '鸿蒙发布状态',
        subtitle: view.label,
        state: cardState(view.status),
        badge: badgeOf(view.status),
        facts,
        steps: stepsFromResult(result?.['steps'], progress?.step ?? null),
        warnings: issues,
        outputTail: tail(stripMarkers(output, [RESULT_PREFIX, PROGRESS_PREFIX]), 1500),
        ...(notes.length === 0 ? {} : { notes }),
      }

      return {
        jobId: view.id,
        kind: view.kind,
        label: view.label,
        status: view.status,
        progress: view.progress ?? null,
        detail: view.detail ?? null,
        startedAt: view.startedAt,
        finishedAt: view.finishedAt ?? null,
        nextByte: read.next,
        lossy: read.lossy,
        steps: card.steps ?? [],
        issues,
        output,
        card,
      }
    },
  })
}