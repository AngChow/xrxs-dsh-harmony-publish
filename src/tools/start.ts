/**
 * harmony_publish_start: approval-gated background release execution.
 *
 * @module xrxs-dsh-harmony-publish/tools/start
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import '@deepseek-ai/dsh-user-questions'
import { appendAudit } from '../audit.ts'
import { planSteps, renderCardText, type ReleaseCard } from '../card.ts'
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
import {
  NewFeaturesError,
  parseTranslationsJson,
  renderNewFeaturesLines,
  resolveNewFeatures,
  type NewFeaturesPlan,
} from '../newfeatures.ts'
import { getProfile } from '../config.ts'

const MODES = ['buildOnly', 'upload', 'submit'] as const
const APPROVE_SUBMIT_LABEL = '确认提审'
const APPROVE_UPLOAD_LABEL = '确认上传 AGC'
const APPROVE_BUILD_LABEL = '确认构建'
const REJECT_LABEL = '取消'

/** Question rejections that mean the human declined, not a broken tool. */
const DECLINED_CODES = new Set(['ASK_CANCELLED', 'ASK_ABORTED', 'ASK_TIMED_OUT'])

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
      newFeaturesMode: {
        type: 'string',
        enum: ['default', 'custom'],
        description: 'submit only: default = 内置文案「修复已知问题，提升用户体验。」；custom = 使用 newFeaturesText。不传时提审前会询问用户。',
      },
      newFeaturesText: { type: 'string', description: 'submit 自定义新版本特性中文原文；需同时传 newFeaturesTranslations。' },
      newFeaturesTranslations: {
        type: 'string',
        description: 'submit 自定义文案的逐语言译文，JSON 对象字符串，必须覆盖 profile 的全部语言。',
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
      title: `启动鸿蒙发布任务 (${String(args.profileId)}, ${String(args.mode)})`,
      kind: 'other' as const,
    }),
    async execute(args, exec) {
      const { ctx, config } = runtime
      const profileConfig = getProfile(runtime.config, args.profileId)

      let newFeatures: NewFeaturesPlan | null = null
      if ((args.mode as string) === 'submit') {
        newFeatures = await resolveNewFeaturesForRun(ctx, exec, profileConfig.newFeatures, args)
      }

      const request = await normalizeRequest(runtime, {
        profileId: args.profileId,
        mode: args.mode as never,
        remark: args.remark,
        appPath: args.appPath,
        newFeatures,
      })
      const profile = request.profile
      const auditDir = runtimeDirFor(runtime, profile)
      const planId = newPlanId()
      const mode = modeLabel(request.mode)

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

      let declinedReason: string | null = null
      try {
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
            detail: renderMarkdownPlan(request, warnings, planId),
            options: [{ label: approveLabel }, { label: REJECT_LABEL }],
            // `plan-review` is the only intent kind understood by both 0.2.1-rc.5 and
            // 0.2.2-alpha.2 (`approval` was introduced in 0.2.2). The verdict stays
            // fail-closed either way: only the approve label grants, everything else
            // (including no selection) is treated as a refusal.
            intent: request.willSubmit
              ? { kind: 'plan-review' as const, approve: approveLabel }
              : undefined,
          }],
        })
        const approved = answer.answers[0]?.selected.includes(approveLabel) === true
        if (!approved) declinedReason = 'user_rejected'
      } catch (error) {
        const code = (error as { code?: unknown }).code
        if (typeof code !== 'string' || !DECLINED_CODES.has(code)) throw error
        declinedReason = 'user_cancelled'
      }

      if (declinedReason !== null) {
        if (config.auditEnabled) {
          void appendAudit(auditDir, {
            event: 'approval_denied',
            sessionId: exec.agent?.id,
            callId: exec.callId,
            profileId: profile.id,
            projectRoot: request.projectRoot,
            mode: request.mode,
            approval: 'denied',
            detail: declinedReason,
          })
        }
        const card: ReleaseCard = {
          v: 1,
          title: declinedReason === 'user_cancelled' ? '鸿蒙发布已取消' : '鸿蒙发布未执行',
          subtitle: `${profile.displayName} · ${mode}`,
          state: 'warn',
          badge: declinedReason === 'user_cancelled' ? '已取消' : '被拒绝',
          facts: [
            { label: 'Profile', value: profile.displayName },
            { label: 'Product', value: profile.productName },
            { label: '模式', value: mode },
            { label: '方案 ID', value: planId },
            { label: '原因', value: declinedReason === 'user_cancelled' ? '审批卡片被关闭或取消' : '用户选择了取消' },
          ],
          notes: ['没有启动任何构建、上传或提审动作。'],
        }
        return {
          ok: true,
          approved: false,
          jobId: null,
          planId,
          profileId: profile.id,
          mode: request.mode,
          status: null,
          reason: declinedReason,
          modeLabel: mode,
          willSubmit: request.willSubmit,
          warnings,
          card,
        }
      }

      // Persist the resolved 新版本特性 payload for the child script. It is
      // non-secret, but keeping it in the runtime dir keeps argv readable and
      // gives the audit trail the exact text that was submitted.
      let newFeaturesPath: string | undefined
      if (request.newFeatures) {
        mkdirSync(auditDir, { recursive: true })
        newFeaturesPath = path.join(auditDir, `newfeatures-${planId}.json`)
        writeFileSync(newFeaturesPath, JSON.stringify(request.newFeatures, null, 2))
      }

      // Build job spawn options; policy flags are derived, never model-supplied.
      const childArgv = buildChildArgv(request, scriptsDir, newFeaturesPath)
      const childEnv: Record<string, string> = { ...resolution.env }
      if (request.willSubmit) childEnv.HARMONY_CONFIRM_SUBMIT = 'YES'
      const jobId = startRunnerJob({
        ctx,
        owner: exec.agent?.id,
        label: `Harmony ${mode} · ${profile.productName} (${profile.id})`,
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

      const card: ReleaseCard = {
        v: 1,
        title: request.willSubmit
          ? '鸿蒙 AGC 提审'
          : request.willUpload ? '鸿蒙上传 AGC' : '鸿蒙 Release 构建',
        subtitle: `${profile.productName} · ${mode}`,
        state: 'running',
        badge: '已启动',
        facts: [
          { label: 'Profile', value: `${profile.displayName} (${profile.id})` },
          { label: 'Product', value: profile.productName },
          { label: '模式', value: mode },
          { label: '方案 ID', value: planId },
          { label: '任务 ID', value: jobId },
          { label: '版本备注', value: request.remark },
          { label: '外部 .app', value: request.appPath ?? '无（devecocli 构建）' },
          ...(request.newFeatures
            ? [{
                label: '新版本特性',
                value: `${request.newFeatures.mode === 'default' ? '默认' : '自定义'} · ${request.newFeatures.languages.length} 种语言`,
              }]
            : []),
        ],
        steps: planSteps(request),
        warnings,
        notes: [
          '实时日志在会话头部的「后台任务」面板；结果用 harmony_publish_status 读取。',
          ...(request.newFeatures
            ? ['新版本特性（AGC 未配置的语言自动跳过）:', ...renderNewFeaturesLines(request.newFeatures)]
            : []),
        ],
      }

      return {
        ok: true,
        approved: true,
        jobId,
        planId,
        profileId: profile.id,
        mode: request.mode,
        modeLabel: mode,
        status: 'running',
        reason: null,
        willSubmit: request.willSubmit,
        warnings,
        card,
      }
    },
  })
}

/**
 * Resolve the 新版本特性 payload, asking the user first when the caller did not
 * choose. AGC rejects upgrades without `newFeatures`, so submit never proceeds
 * on an empty value: an empty custom answer falls back to the built-in text,
 * and custom text without translations is rejected with an actionable error.
 */
async function resolveNewFeaturesForRun(
  ctx: PluginRuntime['ctx'],
  exec: { agent?: { id: string } | undefined; signal: AbortSignal },
  config: ReturnType<typeof getProfile>['newFeatures'],
  args: { newFeaturesMode?: unknown; newFeaturesText?: unknown; newFeaturesTranslations?: unknown },
): Promise<NewFeaturesPlan> {
  let mode: 'default' | 'custom' | undefined = args.newFeaturesMode === 'custom' || args.newFeaturesMode === 'default'
    ? args.newFeaturesMode
    : undefined
  let text = typeof args.newFeaturesText === 'string' ? args.newFeaturesText : ''
  let translations: Record<string, string> | undefined
  try {
    translations = parseTranslationsJson(
      typeof args.newFeaturesTranslations === 'string' ? args.newFeaturesTranslations : undefined,
    )
  } catch (error) {
    if (error instanceof NewFeaturesError) toolError(error.message)
    throw error
  }

  if (!mode && !translations) {
    if (!exec.agent) toolError('no agent context available to ask for 新版本特性')
    try {
      const answer = await ctx.userQuestions.ask({
        agent: exec.agent as never,
        signal: exec.signal,
        questions: [{
          id: 'harmony-new-features',
          header: '新版本特性',
          question: '本次提审的「新版本特性」用默认文案，还是自定义？',
          detail: [
            '默认文案：修复已知问题，提升用户体验。（已内置多语言译文）',
            '自定义：选第二项并在补充输入框填中文文案；插件会要求先翻译成各语言，再进入提审审批。',
            '留空自定义 = 回退默认文案。',
          ].join('\n'),
          options: [{ label: '使用默认文案' }, { label: '自定义（在输入框填写中文文案）' }],
        }],
      })
      const item = answer.answers[0]
      const custom = typeof item?.custom === 'string' ? item.custom.trim() : ''
      const pickedCustom = item?.selected.includes('自定义（在输入框填写中文文案）') === true
      mode = pickedCustom || custom ? 'custom' : 'default'
      text = custom
    } catch (error) {
      const code = (error as { code?: unknown }).code
      if (typeof code !== 'string' || !DECLINED_CODES.has(code)) throw error
      // Closing the choice card means "use the default", not "cancel the run":
      // the approval card is the consent gate and it comes next.
      mode = 'default'
      text = ''
    }
  }

  try {
    const resolved = resolveNewFeatures(config, {
      mode,
      text,
      translations,
    })
    if (resolved.kind === 'needsTranslation') {
      toolError(
        `自定义新版本特性必须先翻译成 ${resolved.languages.join(', ')} 再重试；`
        + `请把中文原文「${resolved.text}」翻译后通过 newFeaturesTranslations(JSON) 传入，不要直接提交中文。`,
      )
    }
    return resolved.plan
  } catch (error) {
    if (error instanceof NewFeaturesError) toolError(error.message)
    throw error
  }
}
