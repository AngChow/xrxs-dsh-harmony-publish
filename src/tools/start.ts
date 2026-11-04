/**
 * harmony_publish_start: approval-gated background release execution.
 *
 * @module xrxs-dsh-harmony-publish/tools/start
 */

import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import '@deepseek-ai/dsh-user-questions'
import { appendAudit } from '../audit.ts'
import { missingPlainEnv, resolveEnv, secretEnvKeys } from '../env.ts'
import { createRedactor } from '../redact.ts'
import { runThroughRunner, scriptsDir, startRunnerJob } from '../runner.ts'
import {
  buildChildArgv,
  normalizeRequest,
  optionalEnvKeys,
  renderMarkdownPlan,
  requiredEnvKeys,
  newPlanId,
  modeLabel,
} from '../request.ts'
import { runtimeDirFor, toolError, type PluginRuntime } from '../runtime.ts'

const MODES = ['buildOnly', 'upload', 'submit'] as const
const APPROVE_SUBMIT_LABEL = '确认提审'
const APPROVE_UPLOAD_LABEL = '确认上传 AGC'
const APPROVE_BUILD_LABEL = '确认构建'
const REJECT_LABEL = '取消'

export function registerStartTool(runtime: PluginRuntime) {
  return defineTool({
    name: 'harmony_publish_start',
    description:
      'Start a HarmonyOS build / AGC upload / AGC review submission as a background job. Review submission and AGC upload require a successful preflight and explicit human approval; on refusal nothing starts.',
    parameters: {
      profileId: { type: 'string', required: true, description: 'Release profile id.' },
      mode: {
        type: 'string',
        required: true,
        enum: MODES,
        description: 'buildOnly = build + symbols; upload = build + symbols + AGC upload; submit = upload + review submission.',
      },
      remark: { type: 'string', required: true, description: 'Release note / submit remark (1-300 chars).' },
      appPath: { type: 'string', description: 'Optional absolute path to an already-signed .app under projectRoot; skips the build.' },
      acknowledgeSlowOperation: { type: 'boolean', description: 'Advisory acknowledgement of a slow operation; never bypasses approval.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{
        type: 'text',
        text: JSON.stringify(value, null, 2),
      }],
    },
    presentCall: args => ({
      card: 'generic' as const,
      title: `启动鸿蒙发布任务 (${String(args.profileId)}, ${String(args.mode)})`,
      kind: 'other' as const,
    }),
    async execute(args, exec) {
      const { ctx, config } = runtime
      const request = await normalizeRequest(runtime, {
        profileId: args.profileId,
        mode: args.mode as never,
        remark: args.remark,
        appPath: args.appPath,
      })
      const profile = request.profile
      const auditDir = runtimeDirFor(runtime, profile)
      const planId = newPlanId()

      // Active-run lock keyed by canonical projectRoot.
      if (runtime.activeRuns.has(request.projectRoot)) {
        toolError(`a release run is already active for ${request.projectRoot} (job ${runtime.activeRuns.get(request.projectRoot)})`)
      }

      // Non-secret required configuration.
      const missingPlain = missingPlainEnv(profile, request.mode)
      if (missingPlain.length) {
        toolError(`cannot start: ${missingPlain.map(k => `${k} is not configured in plainEnv`).join('; ')}`)
      }

      // Resolve credentials fresh for this operation.
      const required = requiredEnvKeys(request)
      const optional = optionalEnvKeys(request)
      const resolution = await resolveEnv(ctx, profile, [...required, ...optional], {
        enforceManagedSource: request.willSubmit && profile.requireManagedCredentialSource,
      })
      const blocking = resolution.issues.filter(issue => {
        return !optional.some(key => issue.startsWith(key)) && !/optional credential/.test(issue)
      })
      if (blocking.length) {
        toolError(`cannot start: ${blocking.join('; ')}`)
      }

      const redactor = createRedactor(resolution.secretValues)
      const warnings = [...resolution.warnings]
      if (request.mode === 'buildOnly' && profile.symbolPolicy === 'optional' && !profile.credentialRefs.BUGLY_APP_ID) {
        warnings.push('Bugly 凭据未配置；符号表上传会被跳过。')
      }

      // Preflight always runs before approval.
      const preflight = await runThroughRunner(ctx, {
        childArgv: [path.join(scriptsDir, 'pre_check.py'), '--mode', request.mode, request.projectRoot],
        pythonExecutable: config.pythonExecutable,
        label: `preflight-${planId}`,
        logDir: path.join(auditDir, 'logs'),
        cwd: request.projectRoot,
        env: resolution.env,
        redactKeys: secretEnvKeys(resolution),
        maxBytes: config.outputMaxBytes,
        timeoutMs: config.processTimeoutMs,
        signal: exec.signal,
      }, redactor)
      if (runtime.config.auditEnabled) {
        void appendAudit(auditDir, {
          event: 'preflight',
          sessionId: exec.agent?.id,
          callId: exec.callId,
          profileId: profile.id,
          projectRoot: request.projectRoot,
          mode: request.mode,
          exitCode: preflight.exitCode,
        })
      }
      if (preflight.exitCode !== 0) {
        toolError(`preflight failed (exit ${preflight.exitCode}); no approval will be requested`)
      }

      // Human approval.
      const approveLabel = request.willSubmit
        ? APPROVE_SUBMIT_LABEL
        : request.willUpload ? APPROVE_UPLOAD_LABEL : APPROVE_BUILD_LABEL
      if (!exec.agent) toolError('no agent context available to ask the user for approval')
      const answer = await ctx.userQuestions.ask({
        agent: exec.agent,
        signal: exec.signal,
        questions: [{
          id: 'harmony-release',
          header: request.willSubmit ? 'AGC 提审确认' : request.willUpload ? 'AGC 上传确认' : '鸿蒙构建确认',
          question: request.willSubmit
            ? '确认把当前 .app 上传到 AGC 并提交审核吗？'
            : request.willUpload
              ? '确认把当前 .app 上传到 AGC 软件包草稿吗？（不会提交审核）'
              : '确认开始鸿蒙 Release 构建并上传 Bugly 符号表吗？',
          detail: renderMarkdownPlan(request, warnings),
          options: [{ label: approveLabel }, { label: REJECT_LABEL }],
          // `plan-review` is the only intent kind understood by both 0.2.1-rc.5 and
          // 0.2.2-alpha.2 (`approval` was introduced in 0.2.2). The verdict stays
          // fail-closed either way: only the approve label grants, everything else
          // (including no selection) is treated as a refusal.
          intent: request.willSubmit
            ? { kind: 'plan-review', approve: approveLabel }
            : undefined,
        }],
      })
      const approved = answer.answers[0]?.selected.includes(approveLabel) === true
      if (!approved) {
        if (config.auditEnabled) {
          void appendAudit(auditDir, {
            event: 'approval_denied',
            sessionId: exec.agent?.id,
            callId: exec.callId,
            profileId: profile.id,
            projectRoot: request.projectRoot,
            mode: request.mode,
            approval: 'denied',
          })
        }
        return {
          ok: true,
          approved: false,
          jobId: null,
          planId,
          profileId: profile.id,
          mode: request.mode,
          status: null,
          reason: 'user_rejected',
          modeLabel: modeLabel(request.mode),
          willSubmit: request.willSubmit,
          warnings,
        }
      }

      // Build job spawn options; policy flags are derived, never model-supplied.
      const childArgv = buildChildArgv(request, scriptsDir)
      const childEnv: Record<string, string> = { ...resolution.env }
      if (request.willSubmit) childEnv.HARMONY_CONFIRM_SUBMIT = 'YES'
      const jobId = startRunnerJob({
        ctx,
        owner: exec.agent?.id,
        label: `Harmony ${request.mode}: ${profile.id} (${profile.productName})`,
        redactor,
        spawn: {
          childArgv,
          pythonExecutable: config.pythonExecutable,
          label: planId,
          logDir: path.join(auditDir, 'logs'),
          cwd: request.projectRoot,
          env: childEnv,
          redactKeys: secretEnvKeys(resolution),
          maxBytes: config.outputMaxBytes,
          timeoutMs: config.processTimeoutMs,
          signal: exec.signal,
        },
        onSettled: outcome => {
          runtime.activeRuns.delete(request.projectRoot)
          if (config.auditEnabled) {
            void appendAudit(auditDir, {
              event: outcome.status === 'completed' ? 'complete' : outcome.status === 'killed' ? 'cancelled' : 'failed',
              sessionId: exec.agent?.id,
              callId: exec.callId,
              profileId: profile.id,
              projectRoot: request.projectRoot,
              mode: request.mode,
              approval: 'granted',
              jobId,
              detail: outcome.detail,
            })
          }
        },
      })
      runtime.activeRuns.set(request.projectRoot, jobId)

      if (config.auditEnabled) {
        void appendAudit(auditDir, {
          event: 'start',
          sessionId: exec.agent?.id,
          callId: exec.callId,
          profileId: profile.id,
          projectRoot: request.projectRoot,
          mode: request.mode,
          approval: 'granted',
          jobId,
        })
      }

      return {
        ok: true,
        approved: true,
        jobId,
        planId,
        profileId: profile.id,
        mode: request.mode,
        modeLabel: modeLabel(request.mode),
        status: 'running',
        reason: null,
        willSubmit: request.willSubmit,
        warnings,
      }
    },
  })
}
