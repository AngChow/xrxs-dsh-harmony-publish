/**
 * harmony_publish_doctor: diagnose runtime, project, signing and credential
 * configuration.
 *
 * The diagnosis itself lives in `../doctor.ts` so the settings page can run
 * the same checks; this module only wraps it in the release card shape.
 *
 * @module xrxs-dsh-harmony-publish/tools/doctor
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { renderCardText, type ReleaseCard } from '../card.ts'
import { getProfile } from '../config.ts'
import { collectDoctorReport, reportState, type DoctorReport } from '../doctor.ts'
import type { PluginRuntime } from '../runtime.ts'

/** Build the release card the Web client renders for a doctor report. */
export function doctorCard(report: DoctorReport, displayName: string, productName: string): ReleaseCard {
  return {
    v: 1,
    title: '鸿蒙发布环境体检',
    subtitle: `${displayName} · ${productName}`,
    state: reportState(report),
    badge: report.ok ? '通过' : `${String(report.issues.length)} 项待修复`,
    facts: [
      { label: 'Profile', value: `${displayName} (${report.profileId})` },
      { label: '平台', value: report.platform },
      { label: 'Python', value: report.python.version || '未知' },
      { label: '符号策略', value: report.symbolPolicy },
      { label: '项目根目录', value: report.projectRoot },
      ...(report.preflight === null
        ? []
        : [{ label: '网络预检', value: `exit ${String(report.preflight['exitCode'])}` }]),
    ],
    steps: report.steps,
    warnings: [...report.warnings, ...report.issues],
    ...(report.ok ? {} : { notes: ['修复后重新运行 harmony_publish_doctor。'] }),
  }
}

export function registerDoctorTool(runtime: PluginRuntime) {
  return defineTool({
    name: 'harmony_publish_doctor',
    description:
      'Check Python, Python dependencies, Java, devecocli, HarmonyOS project structure, release signing material, Bugly jar availability, and configured credential references for a HarmonyOS publish profile. Returns configuration state only; never credential values.',
    parameters: {
      profileId: { type: 'string', required: true, description: 'Release profile id.' },
      networkProbe: {
        type: 'boolean',
        description: 'Run pre_check.py against the AGC API. Defaults to false; consumes API quota.',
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
      title: `检查鸿蒙发布环境 (${String(args.profileId)})`,
      kind: 'read' as const,
    }),
    async execute(args, exec) {
      const profile = getProfile(runtime.config, args.profileId)
      const report = await collectDoctorReport(runtime, {
        profileId: args.profileId,
        networkProbe: args.networkProbe,
        signal: exec.signal,
      })
      return {
        ...report,
        card: doctorCard(report, profile.displayName, profile.productName),
      }
    },
  })
}