/**
 * harmony_publish_doctor: diagnose runtime, project, signing and credential
 * configuration.
 *
 * @module xrxs-dsh-harmony-publish/tools/doctor
 */

import { existsSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { renderCardText, type CardState, type CardStepState, type ReleaseCard } from '../card.ts'
import {
  getProfile,
  PATH_LIKE_ENV_KEYS,
  REQUIRED_CREDENTIALS,
  type ResolvedProfile,
} from '../config.ts'
import { profileCredentialKeys } from '../env.ts'
import { runQuick } from '../runner.ts'
import { canonicalize } from '../paths.ts'
import { toolError, type PluginRuntime } from '../runtime.ts'

const RELEASE_KEYWORDS = ['发布', 'Release', 'release']
const DEBUG_KEYWORDS = ['调试', 'Debug', 'debug']

/** Scan a keystore directory for a release-signed file of one suffix. */
function findReleaseAsset(dir: string, suffix: string): string | null {
  if (!existsSync(dir)) return null
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return null
  }
  for (const entry of entries.sort()) {
    const full = path.join(dir, entry)
    let isDir = false
    try {
      isDir = statSync(full).isDirectory()
    } catch {
      isDir = false
    }
    if (isDir && RELEASE_KEYWORDS.some(kw => entry.includes(kw))) {
      try {
        for (const file of readdirSync(full).sort()) {
          if (file.endsWith(suffix) && !file.startsWith('.')) return path.join(full, file)
        }
      } catch {
        // unreadable subdirectory: ignore
      }
    }
  }
  for (const file of entries.sort()) {
    if (file.endsWith(suffix) && RELEASE_KEYWORDS.some(kw => file.includes(kw))) {
      return path.join(dir, file)
    }
  }
  return null
}

/** Resolve the release signing material the build will use, without reading secrets. */
function describeReleaseMaterial(profile: ResolvedProfile): {
  profilePath: string | null
  certPath: string | null
  issue?: string
} {
  const explicitProfile = profile.plainEnv.HARMONY_RELEASE_PROFILE
  const explicitCert = profile.plainEnv.HARMONY_RELEASE_CERT
  const keystoreDir = profile.plainEnv.HARMONY_KEYSTORE_DIR

  const profilePath = explicitProfile ?? (keystoreDir ? findReleaseAsset(keystoreDir, '.p7b') : null)
  const certPath = explicitCert ?? (keystoreDir ? findReleaseAsset(keystoreDir, '.cer') : null)

  if (!profilePath || !certPath) {
    return {
      profilePath,
      certPath,
      issue: 'release signing material not found; set plainEnv.HARMONY_RELEASE_PROFILE / HARMONY_RELEASE_CERT or HARMONY_KEYSTORE_DIR',
    }
  }
  if (!existsSync(profilePath)) {
    return { profilePath, certPath, issue: `release Profile does not exist: ${profilePath}` }
  }
  if (!existsSync(certPath)) {
    return { profilePath, certPath, issue: `release certificate does not exist: ${certPath}` }
  }
  const looksDebug = DEBUG_KEYWORDS.some(kw => profilePath.includes(kw) || certPath.includes(kw))
  if (looksDebug) {
    return {
      profilePath,
      certPath,
      issue: 'resolved release signing material looks like a debug Profile/certificate (path contains 调试/Debug)',
    }
  }
  return { profilePath, certPath }
}

function check(ok: boolean): CardStepState {
  return ok ? 'done' : 'failed'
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
      if (!existsSync(profile.projectRoot)) {
        toolError(`projectRoot "${profile.projectRoot}" does not exist`)
      }
      const projectRoot = await canonicalize(profile.projectRoot)
      const issues: string[] = []
      const warnings: string[] = []
      const { ctx } = runtime
      const spawnOpts = { timeoutMs: 30_000, env: {} as Record<string, string> }

      // Project structure.
      const buildProfile = path.join(projectRoot, 'build-profile.json5')
      const appJson5 = path.join(projectRoot, 'AppScope', 'app.json5')
      if (!existsSync(buildProfile)) issues.push(`build-profile.json5 not found under ${projectRoot}`)
      if (!existsSync(appJson5)) issues.push(`AppScope/app.json5 not found under ${projectRoot}`)
      const projectOk = existsSync(buildProfile) && existsSync(appJson5)

      // Python.
      const py = await runQuick(ctx, [runtime.config.pythonExecutable, '--version'], spawnOpts)
      const pythonVersion = py.stdout.trim() || py.stderr.trim()
      const deps = await runQuick(ctx, [runtime.config.pythonExecutable, '-c',
        'import requests; print("python-deps-ok")'], spawnOpts)
      const depsOk = deps.exitCode === 0 && deps.stdout.includes('python-deps-ok')
      if (py.exitCode !== 0) issues.push(`python3 not runnable: ${pythonVersion}`)
      if (!depsOk) issues.push('python dependency "requests" is missing (see resources/requirements.txt)')

      // Java (Bugly symbol tool).
      const java = await runQuick(ctx, ['java', '-version'], spawnOpts)
      const javaOk = java.exitCode === 0
      if (!javaOk) {
        if (profile.symbolPolicy === 'required') {
          issues.push('java not found on PATH; symbolPolicy=required needs Java 8+ for the Bugly symbol tool')
        } else {
          warnings.push('java not found on PATH; Bugly symbol upload will be skipped')
        }
      }

      // devecocli.
      const cli = profile.plainEnv.DEVECO_CLI ?? 'devecocli'
      let cliOk = false
      if (path.isAbsolute(cli)) {
        cliOk = existsSync(cli)
        if (!cliOk) issues.push(`DEVECO_CLI does not exist: ${cli}`)
      } else {
        const probe = await runQuick(ctx, [cli, '--version'], { timeoutMs: 20_000, env: {} })
        cliOk = probe.exitCode === 0
        if (!cliOk) {
          issues.push(`devecocli not runnable ("${cli} --version" failed); set plainEnv.DEVECO_CLI to its absolute path`)
        }
      }

      // Release signing material.
      const material = describeReleaseMaterial(profile)
      if (material.issue) issues.push(material.issue)

      // Bugly jar.
      const jarPath = profile.plainEnv.BUGLY_JAR_PATH
      const jarState: CardStepState = jarPath === undefined
        ? 'skipped'
        : existsSync(jarPath) ? 'done' : 'failed'
      if (jarPath && !existsSync(jarPath)) {
        warnings.push(`BUGLY_JAR_PATH does not exist: ${jarPath}; the tool will download it at release time`)
      }

      // Credential state (describe only; never resolve for doctor).
      const requiredKeys = new Set<string>()
      if (profile.allowedModes.some(mode => mode !== 'buildOnly')) {
        for (const key of REQUIRED_CREDENTIALS.agc ?? []) requiredKeys.add(key)
      }
      if (profile.symbolPolicy === 'required') {
        for (const key of REQUIRED_CREDENTIALS.bugly ?? []) requiredKeys.add(key)
      }
      const credentials = []
      for (const envKey of profileCredentialKeys(profile)) {
        const refName = profile.credentialRefs[envKey] ?? ''
        const info = await ctx.credentials.describe(credentialRef(refName))
        credentials.push({
          envKey,
          credentialRef: refName ?? '',
          configured: info.configured,
          source: info.source ?? null,
          writable: info.writable,
          requiredForSelection: requiredKeys.has(envKey),
        })
        if (requiredKeys.has(envKey) && !info.configured) {
          issues.push(`required credential ${envKey} (ref ${refName ?? '?'}) is not configured`)
        }
      }

      // AGC_APP_ID is a non-secret identifier carried in plainEnv.
      if (profile.allowedModes.some(mode => mode !== 'buildOnly') && !profile.plainEnv.AGC_APP_ID) {
        issues.push('plainEnv.AGC_APP_ID is not configured; AGC upload/submit cannot address an app')
      }

      // Path checks for path-like plainEnv values.
      for (const [key, value] of Object.entries(profile.plainEnv)) {
        if (!PATH_LIKE_ENV_KEYS.has(key)) continue
        if (!existsSync(value)) warnings.push(`${key} path does not exist: ${value}`)
      }

      // Optional network probe: real pre_check.py through the runner.
      let preflight: Record<string, string | number | boolean | null> | null = null
      if (args.networkProbe) {
        const { runThroughRunner } = await import('../runner.ts')
        const { resolveEnv, secretEnvKeys } = await import('../env.ts')
        const { createRedactor } = await import('../redact.ts')
        const resolution = await resolveEnv(ctx, profile, [...requiredKeys], { enforceManagedSource: false })
        issues.push(...resolution.issues)
        warnings.push(...resolution.warnings)
        const redactor = createRedactor(resolution.secretValues)
        const result = await runThroughRunner(runtime.ctx, {
          childArgv: [path.join((await import('../runner.ts')).scriptsDir, 'pre_check.py'), projectRoot],
          pythonExecutable: runtime.config.pythonExecutable,
          label: 'doctor-precheck',
          logDir: path.join(runtime.defaultRuntimeDir, profile.id, 'logs'),
          cwd: projectRoot,
          env: resolution.env,
          redactKeys: secretEnvKeys(resolution),
          maxBytes: runtime.config.outputMaxBytes,
          timeoutMs: 120_000,
          signal: exec.signal,
        }, redactor)
        preflight = { exitCode: result.exitCode, parsed: result.result ? 'yes' : 'no' }
        if (result.exitCode !== 0) warnings.push('network preflight reported problems; see its output')
      }

      const ok = issues.length === 0
      const state: CardState = ok ? 'ok' : 'failed'
      const card: ReleaseCard = {
        v: 1,
        title: '鸿蒙发布环境体检',
        subtitle: `${profile.displayName} · ${profile.productName}`,
        state,
        badge: ok ? '通过' : `${String(issues.length)} 项待修复`,
        facts: [
          { label: 'Profile', value: `${profile.displayName} (${profile.id})` },
          { label: 'Bundle', value: profile.bundleName ?? '未配置' },
          { label: '平台', value: process.platform },
          { label: 'Python', value: pythonVersion || '未知' },
          { label: '符号策略', value: profile.symbolPolicy },
          { label: '项目根目录', value: projectRoot },
          ...(preflight === null
            ? []
            : [{ label: '网络预检', value: `exit ${String(preflight['exitCode'])}` }]),
        ],
        steps: [
          { label: 'Python 运行时', state: check(py.exitCode === 0) },
          { label: 'Python 依赖', state: check(depsOk) },
          { label: 'Java', state: check(javaOk) },
          { label: 'devecocli', state: check(cliOk) },
          { label: '工程结构', state: check(projectOk) },
          { label: '发布签名材料', state: check(material.issue === undefined) },
          { label: 'Bugly jar', state: jarState },
        ],
        warnings: [...warnings, ...issues],
        ...(ok ? {} : { notes: ['修复后重新运行 harmony_publish_doctor。'] }),
      }

      return {
        ok,
        profileId: profile.id,
        platform: process.platform,
        python: { ok: py.exitCode === 0, version: pythonVersion, dependencies: depsOk },
        java: { ok: javaOk },
        devecocli: { ok: cliOk, command: cli },
        project: {
          ok: projectOk,
          buildProfile: buildProfile,
          appJson5: appJson5,
        },
        signingMaterial: {
          ok: material.issue === undefined,
          profile: material.profilePath,
          certificate: material.certPath,
        },
        symbolPolicy: profile.symbolPolicy,
        credentials,
        preflight,
        issues,
        warnings,
        card,
      }
    },
  })
}