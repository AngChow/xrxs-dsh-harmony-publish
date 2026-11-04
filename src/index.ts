/**
 * xrxs-harmony-publish: safe HarmonyOS build, AGC upload and review submission
 * for DSH.
 *
 * @module xrxs-dsh-harmony-publish
 */

import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-subprocess'
import '@deepseek-ai/dsh-system-prompt'
import { Config, resolveConfig, type Config as ConfigShape } from './config.ts'
import { createRuntime } from './runtime.ts'
import { registerDoctorTool } from './tools/doctor.ts'
import { registerPlanTool } from './tools/plan.ts'
import { registerPreflightTool } from './tools/preflight.ts'
import { registerStartTool } from './tools/start.ts'
import { registerStatusTool } from './tools/status.ts'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'xrxs-harmony-publish'

/** Capability services required by this plugin. */
export const inject = [
  'credentials',
  'jobs',
  'subprocess',
  'systemPrompt',
  'tools',
  'userQuestions',
] as const

/** Schemastery config for Loader defaults and generated configuration docs. */
export { Config }

/** Register tools, prompt guidance, and the job controller. */
export function apply(ctx: Context, rawConfig: ConfigShape): void {
  const config = resolveConfig(rawConfig)
  const runtime = createRuntime(ctx, config)

  ctx.jobs.attachController(name)

  ctx.systemPrompt.section({
    name: 'tool:xrxs-harmony-publish',
    order: 131,
    text: [
      'For HarmonyOS (鸿蒙) packaging, AppGallery Connect upload, or 提审, use xrxs Harmony publish tools.',
      'Never ask the user to paste AGC client secrets or Bugly keys into chat; they resolve from the DSH credential store.',
      'Run harmony_publish_doctor or harmony_publish_preflight before harmony_publish_start.',
      'Review submission always shows a full plan and requires explicit human approval through the plugin.',
    ].join(' '),
  })

  ctx.tools.register(registerDoctorTool(runtime))
  ctx.tools.register(registerPlanTool(runtime))
  ctx.tools.register(registerPreflightTool(runtime))
  ctx.tools.register(registerStartTool(runtime))
  ctx.tools.register(registerStatusTool(runtime))
}
