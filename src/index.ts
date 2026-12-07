/**
 * xrxs-harmony-publish: safe HarmonyOS build, AGC upload and review submission
 * for DSH.
 *
 * Besides the five model-facing tools this package serves one Web route,
 * `POST /api/xrxs-harmony-publish`, which backs the settings page (工程路径、
 * 模式开关、签名材料、AGC / Bugly 凭据录入). Secrets go to the DSH credential
 * store through that route and never into configuration or tool output.
 *
 * @module xrxs-dsh-harmony-publish
 */

import type { Context } from '@deepseek-ai/cordis'
import '@deepseek-ai/dsh-subprocess'
import '@deepseek-ai/dsh-system-prompt'
import { Config, resolveConfig, type Config as ConfigShape } from './config.ts'
import { createRuntime } from './runtime.ts'
import { createRpcHandler, SETTINGS_ROUTE } from './settings.ts'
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

/** Minimal shape of the `connection` service used for the settings route. */
type ConnectionLike = {
  connection: {
    fetch: {
      register(spec: {
        path: string
        methods: string[]
        requestBody: string
        fetch: (request: Request) => Promise<Response>
      }): Promise<() => void>
    }
  }
  effect(setup: () => () => void, label?: string): void
}

/** Register tools, prompt guidance, the job controller, and the settings route. */
export function apply(ctx: Context, rawConfig: ConfigShape): void {
  const config = resolveConfig(rawConfig)
  const runtime = createRuntime(ctx, config, rawConfig)

  ctx.jobs.attachController(name)

  ctx.systemPrompt.section({
    name: 'tool:xrxs-harmony-publish',
    order: 131,
    text: [
      'For HarmonyOS (鸿蒙) packaging, AppGallery Connect upload, or 提审, use xrxs Harmony publish tools.',
      'Never ask the user to paste AGC client secrets or Bugly keys into chat; they resolve from the DSH credential store.',
      'Run harmony_publish_doctor or harmony_publish_preflight before harmony_publish_start.',
      'Review submission always shows a full plan and requires explicit human approval through the plugin.',
      'AGC requires newFeatures on every language before a version can be submitted: submit resolves the default text (内置多语言译文) or custom text, and custom text must be translated first (pass newFeaturesTranslations as JSON).',
      '工程路径、模式开关、签名材料与 AGC / Bugly 凭据可以在左侧栏「鸿蒙发布」设置页录入；凭据值只进 DSH 凭据库。',
    ].join(' '),
  })

  ctx.tools.register(registerDoctorTool(runtime))
  ctx.tools.register(registerPlanTool(runtime))
  ctx.tools.register(registerPreflightTool(runtime))
  ctx.tools.register(registerStartTool(runtime))
  ctx.tools.register(registerStatusTool(runtime))

  registerSettingsRoute(ctx, runtime)
}

/**
 * Serve the settings page's RPC methods. `connection` is optional: a profile
 * without a Web connection keeps the tools and simply has no settings route.
 */
function registerSettingsRoute(ctx: Context, runtime: ReturnType<typeof createRuntime>): void {
  const handler = createRpcHandler(runtime)
  const injectConnection = (ctx as unknown as {
    inject?: (names: string[], callback: (c: ConnectionLike) => void) => unknown
  }).inject
  if (typeof injectConnection !== 'function') return

  try {
    injectConnection.call(ctx, ['connection'], cctx => {
      cctx.effect(() => {
        let dispose: (() => void) | null = null
        void cctx.connection.fetch
          .register({
            path: SETTINGS_ROUTE,
            methods: ['POST'],
            requestBody: 'buffered',
            fetch: handler,
          })
          .then(disposed => {
            dispose = disposed
          })
          .catch((error: unknown) => {
            console.log('[xrxs-harmony-publish] settings route register failed:', (error as Error)?.message ?? error)
          })
        return () => {
          if (dispose) void Promise.resolve(dispose()).catch(() => undefined)
        }
      }, 'xrxs-harmony-publish: settings route')
    })
  } catch (error) {
    console.log('[xrxs-harmony-publish] settings route unavailable:', (error as Error)?.message ?? error)
  }
}
