/**
 * harmony_publish_preflight: run pre_check.py with resolved credentials.
 *
 * @module xrxs-dsh-harmony-publish/tools/preflight
 */

import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { renderCardText, tail, type ReleaseCard } from '../card.ts'
import { getProfile } from '../config.ts'
import { missingPlainEnv, requiredKeysFor, resolveEnv, secretEnvKeys } from '../env.ts'
import { createRedactor } from '../redact.ts'
import { runThroughRunner, scriptsDir } from '../runner.ts'
import { modeLabel } from '../request.ts'
import { canonicalize } from '../paths.ts'
import { appendAudit } from '../audit.ts'
import { runtimeDirFor, toolError, type PluginRuntime } from '../runtime.ts'
import type { PublishMode } from '../config.ts'

const MODES = ['buildOnly', 'upload', 'submit'] as const

export function registerPreflightTool(runtime: PluginRuntime) {
  return defineTool({
    name: 'harmony_publish_preflight',
    description:
      'Run HarmonyOS signing and version preflight checks (pre_check.py): signing configuration, local vs AGC on-shelf version, project layout. Never builds, uploads, or submits. Output is redacted and bounded.',
    parameters: {
      profileId: { type: 'string', required: true, description: 'Release profile id.' },
      mode: {
        type: 'string',
        enum: MODES,
        description: 'Preflight depth; buildOnly skips the AGC version query. Defaults to upload.',
      },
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
      title: `鸿蒙发布预检查 (${String(args.profileId)})`,
      kind: 'read' as const,
    }),
    async execute(args, exec) {
      const profile = getProfile(runtime.config, args.profileId)
      const mode = (args.mode ?? 'upload') as PublishMode
      const projectRoot = await canonicalize(profile.projectRoot)

      if (mode !== 'buildOnly') {
        const missingPlain = missingPlainEnv(profile, mode)
        if (missingPlain.length) {
          toolError(`preflight cannot run: ${missingPlain.map(k => `${k} is not configured in plainEnv`).join('; ')}`)
        }
      }

      const required = requiredKeysFor(mode, { needBugly: profile.symbolPolicy === 'required' })
      const resolution = await resolveEnv(runtime.ctx, profile, required, {
        enforceManagedSource: false,
      })
      const blocking = resolution.issues.filter(issue => mode !== 'buildOnly' || !issue.includes('AGC_'))
      if (blocking.length) toolError(`preflight cannot run: ${blocking.join('; ')}`)

      const redactor = createRedactor(resolution.secretValues)
      const childArgv = [path.join(scriptsDir, 'pre_check.py'), '--mode', mode, projectRoot]
      const result = await runThroughRunner(runtime.ctx, {
        childArgv,
        pythonExecutable: runtime.config.pythonExecutable,
        label: 'preflight',
        logDir: path.join(runtimeDirFor(runtime, profile), 'logs'),
        cwd: projectRoot,
        env: resolution.env,
        redactKeys: secretEnvKeys(resolution),
        maxBytes: runtime.config.outputMaxBytes,
        timeoutMs: runtime.config.processTimeoutMs,
        signal: exec.signal,
      }, redactor)

      if (runtime.config.auditEnabled) {
        void appendAudit(runtimeDirFor(runtime, profile), {
          event: 'preflight',
          sessionId: exec.agent?.id,
          callId: exec.callId,
          profileId: profile.id,
          projectRoot,
          mode: `preflight:${mode}`,
          exitCode: result.exitCode,
        })
      }

      const ok = result.exitCode === 0
      const parsed = result.result ? redactor.redactKnown(result.result) : null
      const parsedIssues = Array.isArray((parsed as Record<string, unknown> | null)?.['issues'])
        ? ((parsed as Record<string, unknown>)['issues'] as unknown[]).map(String)
        : []

      const card: ReleaseCard = {
        v: 1,
        title: '鸿蒙发布预检',
        subtitle: `${profile.displayName} · ${modeLabel(mode)}`,
        state: ok ? 'ok' : 'failed',
        badge: ok ? '预检通过' : `失败 (exit ${String(result.exitCode)})`,
        facts: [
          { label: 'Profile', value: profile.displayName },
          { label: 'Product', value: profile.productName },
          { label: 'Bundle', value: profile.bundleName ?? '未配置' },
          { label: '模式', value: modeLabel(mode) },
          { label: 'Exit code', value: String(result.exitCode) },
          { label: '耗时', value: `${(result.durationMs / 1000).toFixed(1)} 秒` },
          { label: '项目根目录', value: projectRoot },
        ],
        warnings: [...resolution.warnings, ...parsedIssues],
        ...(result.outputTail.trim() ? { outputTail: tail(result.outputTail, 2500) } : {}),
        ...(ok ? {} : { notes: ['预检未通过时不会请求审批，也不会启动构建或上传。'] }),
      }

      return {
        ok,
        exitCode: result.exitCode,
        mode,
        durationMs: result.durationMs,
        checks: parsed as unknown as Record<string, never> | null,
        outputTail: result.outputTail,
        issues: ok ? parsedIssues : [`preflight exited with code ${String(result.exitCode)}`, ...parsedIssues],
        warnings: resolution.warnings,
        card,
      }
    },
  })
}