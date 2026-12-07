/**
 * harmony_publish_plan: deterministic human/machine-readable release plan.
 *
 * @module xrxs-dsh-harmony-publish/tools/plan
 */

import { existsSync } from 'node:fs'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { planSteps, renderCardText, type ReleaseCard } from '../card.ts'
import { normalizeRequest, newPlanId, modeLabel } from '../request.ts'
import {
  NewFeaturesError,
  parseTranslationsJson,
  renderNewFeaturesLines,
  resolveNewFeatures,
} from '../newfeatures.ts'
import type { PluginRuntime } from '../runtime.ts'

const MODES = ['buildOnly', 'upload', 'submit'] as const

export function registerPlanTool(runtime: PluginRuntime) {
  return defineTool({
    name: 'harmony_publish_plan',
    description:
      'Build a deterministic release plan for a HarmonyOS build, AGC upload, or review submission. Validates profile policy, project layout, paths, and credential configuration. Does not execute anything.',
    parameters: {
      profileId: { type: 'string', required: true, description: 'Release profile id.' },
      mode: {
        type: 'string',
        required: true,
        enum: MODES,
        description: 'buildOnly = build + symbols; upload = build + symbols + AGC package upload; submit = upload + AGC review submission (requires policy).',
      },
      remark: { type: 'string', required: true, description: 'Release note / submit remark (1-300 chars).' },
      appPath: { type: 'string', description: 'Optional absolute path to an already-signed .app under projectRoot; skips the build.' },
      newFeaturesMode: {
        type: 'string',
        enum: ['default', 'custom'],
        description: 'submit only: default = 内置文案「修复已知问题，提升用户体验。」；custom = 使用 newFeaturesText。',
      },
      newFeaturesText: { type: 'string', description: 'submit 自定义新版本特性中文原文；需同时传 newFeaturesTranslations。' },
      newFeaturesTranslations: {
        type: 'string',
        description: 'submit 自定义文案的逐语言译文，JSON 对象字符串，形如 {"zh-CN":"...","en-US":"..."}，必须覆盖 profile 的全部语言。',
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
      title: `生成鸿蒙发布计划 (${String(args.profileId)}, ${String(args.mode)})`,
      kind: 'read' as const,
    }),
    async execute(args) {
      const mode = args.mode as never
      let newFeatures = null
      if (mode === 'submit') {
        try {
          const resolved = resolveNewFeatures(runtime.config.profiles[args.profileId]?.newFeatures, {
            mode: args.newFeaturesMode as 'default' | 'custom' | undefined,
            text: args.newFeaturesText,
            translations: parseTranslationsJson(args.newFeaturesTranslations),
          })
          if (resolved.kind === 'needsTranslation') {
            throw new Error(
              `[harmony-publish] 自定义新版本特性需要先翻译成 [${resolved.languages.join(', ')}] 并作为 newFeaturesTranslations(JSON) 传入；中文原文: ${resolved.text}`,
            )
          }
          newFeatures = resolved.plan
        } catch (error) {
          if (error instanceof NewFeaturesError) throw new Error(`[harmony-publish] ${error.message}`)
          throw error
        }
      }

      const request = await normalizeRequest(runtime, {
        profileId: args.profileId,
        mode,
        remark: args.remark,
        appPath: args.appPath,
        newFeatures,
      })

      const warnings: string[] = []
      const profile = request.profile
      if (request.mode === 'buildOnly') {
        warnings.push('buildOnly 不校验 AGC 在架版本，也不会写 AGC / Bugly。')
      }
      if (request.willBuild) {
        const cli = profile.plainEnv.DEVECO_CLI
        if (!cli) warnings.push('plainEnv.DEVECO_CLI 未配置，将依赖 PATH 上的 devecocli。')
        else if (path.isAbsolute(cli) && !existsSync(cli)) warnings.push(`DEVECO_CLI 不存在: ${cli}`)
      }
      if (profile.symbolPolicy === 'optional' && (!profile.credentialRefs.BUGLY_APP_ID || !profile.credentialRefs.BUGLY_APP_KEY)) {
        warnings.push('symbolPolicy=optional 且未配置 Bugly 凭据；符号表上传会被跳过（崩溃堆栈无法还原）。')
      }
      if (request.willSubmit) {
        warnings.push('submit 会真实提交 AGC 审核，需要审批卡片确认后才启动。')
      }

      // Credential preview: configured state only, never values.
      const { describeCredentialPreview } = await import('../env.ts')
      const preview = await describeCredentialPreview(runtime.ctx, profile)
      const configured = preview.filter(item => item.configured).length
      const planId = newPlanId()

      const card: ReleaseCard = {
        v: 1,
        title: '鸿蒙发布计划',
        subtitle: `${profile.productName} · ${modeLabel(request.mode)}`,
        state: warnings.length ? 'warn' : 'info',
        badge: '仅计划',
        facts: [
          { label: '方案 ID', value: planId },
          { label: 'Profile', value: `${profile.displayName} (${profile.id})` },
          { label: 'Product', value: profile.productName },
          { label: 'Bundle', value: profile.bundleName ?? '未配置' },
          { label: '项目根目录', value: request.projectRoot },
          { label: '版本备注', value: request.remark },
          { label: '外部 .app', value: request.appPath ?? '无（devecocli 构建）' },
          { label: '符号策略', value: profile.symbolPolicy },
          { label: '凭据', value: `${String(configured)} / ${String(preview.length)} 已配置` },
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
          '这是计划，不会执行任何操作；确认后调用 harmony_publish_start。',
          ...(request.newFeatures
            ? ['新版本特性将写入 AGC app-language-info（AGC 未配置的语言自动跳过）:', ...renderNewFeaturesLines(request.newFeatures)]
            : []),
        ],
      }

      return {
        ok: true,
        planId,
        profileId: profile.id,
        projectRoot: request.projectRoot,
        mode: request.mode,
        modeLabel: modeLabel(request.mode),
        productName: profile.productName,
        bundleName: profile.bundleName,
        remark: request.remark,
        appPath: request.appPath,
        willBuild: request.willBuild,
        willUpload: request.willUpload,
        willSubmit: request.willSubmit,
        willUploadSymbols: request.willUploadSymbols,
        symbolPolicy: profile.symbolPolicy,
        warnings,
        credentialPreview: preview,
        commands: {
          preflight: 'harmony_publish_preflight',
          start: 'harmony_publish_start',
        },
        card,
      }
    },
  })
}