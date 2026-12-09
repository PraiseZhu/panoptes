import { readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { CODE_DIR, SECRETS_FILE } from './paths.mjs'
import { DIMENSION_KEYS } from './matrix.mjs'

const REGISTRY_PATH = process.env.ARGUS_REGISTRY ?? join(CODE_DIR, 'config/registry.json')
const PROFILES_DIR = process.env.ARGUS_PROFILES_DIR ?? join(CODE_DIR, 'config/profiles')

const STEP_KINDS = new Set(['setup', 'product', 'quality'])

// 目标分支匹配这些 glob（* 可跨 /）的 PR 不测，只写 skipped（reason non-main-base）报告；registry.skipBaseBranches 可覆盖；设成 [] 就关闭跳过（所有目标分支都测）
export const DEFAULT_SKIP_BASE_BRANCHES = ['probe-*']
export function matchesSkipBase(baseRef, patterns = DEFAULT_SKIP_BASE_BRANCHES) {
  if (typeof baseRef !== 'string' || !baseRef) return false
  return patterns.some((g) => new RegExp('^' + g.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$').test(baseRef))
}

// 11-03 integration-branch QA: one rule for catch-up / mergewatch / watchdog / nightly — test every base except skipBaseBranches.
// Rollback: PANOPTES_MAIN_ONLY=1 or the flag file $PI_STATE/panoptes-main-only (same file pi/bin/basegate.py reads, re-read each call)
// → only base main is tested. Contract with Python: tests/fixtures/skip-base-cases.json.
export function mainOnlyFlagFile(env = process.env) { return join(env.PI_STATE || '/workspace/mivo-qa/pi', 'panoptes-main-only') }
export function mainOnly(env = process.env) { return env.PANOPTES_MAIN_ONLY === '1' || existsSync(mainOnlyFlagFile(env)) }
export function shouldTestBase(baseRef, patterns = DEFAULT_SKIP_BASE_BRANCHES, { mainOnly: mo = mainOnly() } = {}) {
  if (baseRef == null) return true   // field missing counts as main: never drop a test on missing data
  if (mo) return baseRef === 'main'
  return !matchesSkipBase(baseRef, patterns)
}

export function loadRegistry() {
  const reg = JSON.parse(readFileSync(REGISTRY_PATH, 'utf8'))
  if (!reg.owner?.login || !Number.isInteger(reg.owner?.id)) throw new Error(`registry.owner 需要 login 和数字 id，实际 ${JSON.stringify(reg.owner)}`)
  if (!reg.issueRepo) throw new Error('registry.issueRepo 缺失')
  if (Number.isNaN(Date.parse(reg.enabledSince))) throw new Error(`registry.enabledSince 不是合法时间：${reg.enabledSince}`)
  reg.skipBaseBranches ??= DEFAULT_SKIP_BASE_BRANCHES
  if (!Array.isArray(reg.skipBaseBranches) || reg.skipBaseBranches.some((g) => typeof g !== 'string' || !g)) throw new Error(`registry.skipBaseBranches 需要非空字符串的 glob 列表，实际 ${JSON.stringify(reg.skipBaseBranches)}`)
  for (const p of reg.projects ?? []) {
    p.skipBaseBranches = reg.skipBaseBranches
    if (!/^[\w.-]+\/[\w.-]+$/.test(p.repo)) throw new Error(`项目 repo 格式错误：${p.repo}`)
    if (p.profile) p.profileData = loadProfile(p.profile)
  }
  return reg
}

export function loadProfile(name) {
  const path = join(PROFILES_DIR, `${name}.json`)
  const prof = applyPlatformOverrides(JSON.parse(readFileSync(path, 'utf8')))
  if (!Array.isArray(prof.steps) || prof.steps.length === 0) throw new Error(`profile ${name} 没有 steps`)
  for (const s of prof.steps) {
    validateTestReport(s.testReport)
    // 探针步骤的命令固定：跑测试目录里的探针脚本
    if (s.probe) {
      if (s.cmd) throw new Error(`profile ${name} 的探针步骤 ${s.id} 不能再写 cmd`)
      s.cmd = ['node', '${RUN}/tools/probe-run.mjs', `\${RUN}/probe-${s.id}.json`]
    }
    if (!s.id || !s.nameZh || !STEP_KINDS.has(s.kind) || !Array.isArray(s.cmd) || s.cmd.length === 0) {
      throw new Error(`profile ${name} 的 step 字段不完整：${JSON.stringify(s)}`)
    }
    validateChangeScope(name, s)
  }
  if (!prof.steps.some((s) => s.kind === 'setup')) throw new Error(`profile ${name} 缺少 setup 步骤`)
  validateDimensions(name, prof)
  return prof
}

// profile.platforms.<process.platform>：按平台覆盖。env / sandboxReadOnly 合并，steps 按 id 浅合并（值为 null 则删掉该步）。
// 例如 Linux 上把 Mac mini 的 Ego Lite 换成 /usr/bin/google-chrome。
export function applyPlatformOverrides(prof, platform = process.platform) {
  const o = prof.platforms?.[platform]
  if (!o) return prof
  const out = { ...prof, env: { ...(prof.env ?? {}), ...(o.env ?? {}) } }
  if (o.checkoutMode) out.checkoutMode = o.checkoutMode
  if (o.sandboxReadOnly) out.sandboxReadOnly = [...(prof.sandboxReadOnly ?? []), ...o.sandboxReadOnly]
  if (o.steps) {
    out.steps = prof.steps.flatMap((s) => {
      if (!(s.id in o.steps)) return [s]
      const patch = o.steps[s.id]
      if (patch === null) return []
      return [{ ...s, ...patch, env: patch.env === undefined ? s.env : { ...(s.env ?? {}), ...patch.env } }]
    })
    for (const extra of o.extraSteps ?? []) out.steps.push(extra)
  } else if (o.extraSteps) out.steps = [...prof.steps, ...o.extraSteps]
  return out
}

export function validateTestReport(report) {
  if (report === undefined) return
  if (!report || !['vitest-json', 'node-events', 'junit-xml'].includes(report.format)
    || typeof report.path !== 'string' || !report.path.startsWith('${RUN}/')
    || report.path.includes('\\') || report.path.slice(7).includes('${')
    || report.path.split('/').some((part) => ['.', '..', ''].includes(part))) {
    throw new Error('testReport 必须指定受支持的格式和本轮 ${RUN}/ 下的文件路径')
  }
}

// covers / notApplicable / pathHints 里的维度必须属于 ming-qa 的 29 项；同一维度不能既声明不适用又被某步覆盖
// skipWhenOnlyChanged（nightly applyChangeScope）：{ paths: 非空的 glob 列表, reasonZh: 中文理由 }；安装步骤不能跳
export function validateChangeScope(name, s) {
  const scope = s.skipWhenOnlyChanged
  if (scope == null) return
  const ok = typeof scope === 'object' && Array.isArray(scope.paths) && scope.paths.length > 0
    && scope.paths.every((p) => typeof p === 'string' && p.trim() !== '') && typeof scope.reasonZh === 'string' && scope.reasonZh.trim() !== ''
  if (!ok) throw new Error(`profile ${name} 的步骤 ${s.id} skipWhenOnlyChanged 要写成 { paths: [glob…], reasonZh: "…" }`)
  if (s.kind === 'setup') throw new Error(`profile ${name} 的安装步骤 ${s.id} 不能按改动范围跳过`)
}
export function validateDimensions(name, prof) {
  const bad = (k) => !DIMENSION_KEYS.has(k)
  const na = Object.keys(prof.notApplicable ?? {})
  for (const k of na) if (bad(k)) throw new Error(`profile ${name} 的 notApplicable 有不认识的维度：${k}`)
  for (const [glob, keys] of Object.entries(prof.pathHints ?? {})) {
    for (const k of keys) if (bad(k)) throw new Error(`profile ${name} 的 pathHints「${glob}」有不认识的维度：${k}`)
  }
  for (const s of prof.steps) {
    for (const k of s.covers ?? []) {
      if (bad(k)) throw new Error(`profile ${name} 的步骤 ${s.id} covers 有不认识的维度：${k}`)
      if (na.includes(k)) throw new Error(`profile ${name} 的维度 ${k} 既声明不适用，又被步骤 ${s.id} 覆盖`)
    }
    if (s.optional && !(s.covers ?? []).length) throw new Error(`profile ${name} 的可选步骤 ${s.id} 必须写 covers，否则分诊没法决定跑不跑`)
  }
}

// secrets.env（可选）：KEY=VALUE，每行一个；存在时文件权限必须是 0600。
// CindyCloud 上不落地 secrets.env，由 agent-secret run 把密钥直接注入进程环境变量；环境变量优先于文件。
const ENV_SECRET_KEYS = [
  'ARGUS_LLM_BASE_URL', 'ARGUS_LLM_API_KEY',
  'QA_LLM_BASE_URL', 'QA_LLM_API_KEY', 'LITELLM_CINDY_BASE_URL',
  'ARGUS_GH_APP_ID', 'ARGUS_GH_APP_INSTALLATION_ID', 'ARGUS_GH_APP_SLUG',
  'ARGUS_GH_APP_KEY', 'ARGUS_GH_APP_KEY_FILE',
  'PRAISE_QA_APP_ID', 'PRAISE_QA_APP_INSTALLATION_ID', 'PRAISE_QA_APP_SLUG',
  'PRAISE_QA_APP_KEY', 'PRAISE_QA_KEY',
  'GITHUB_PRAISE_QA_APP_ID', 'GITHUB_PRAISE_QA_APP_KEY',
  'ARGUS_TYPESAFE_API_KEY',
  'ARGUS_FEISHU_APP_ID', 'ARGUS_FEISHU_APP_SECRET', 'ARGUS_FEISHU_OPEN_ID',
  'MIVO_FEISHU_APP_ID', 'MIVO_FEISHU_APP_SECRET',
  'GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_PACKAGES_READ_TOKEN',
  'MIVO_QA_TEST_TOKEN', 'MIVO_QA_TEST_USER', 'MIVO_QA_TEST_PASSWORD',
  'MIVO_QA_TEST_TOKEN_URL', 'MIVO_QA_TEST_CLIENT_ID', 'MIVO_QA_TEST_SCOPE',
]

export function normalizePem(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return (trimmed.includes('\n') ? trimmed : trimmed.replace(/\\n/g, '\n')).trim()
}

export function loadSecrets(path = SECRETS_FILE, env = process.env) {
  const out = {}
  if (path && existsSync(path)) {
    const mode = statSync(path).mode & 0o777
    if (mode & 0o077) throw new Error(`secrets 文件权限过宽：${mode.toString(8)}，期望 600`)
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)
      if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '')
    }
  }
  if (env && typeof env === 'object') {
    for (const k of ENV_SECRET_KEYS) {
      const v = env[k]
      if (typeof v === 'string' && v.length > 0) out[k] = v
    }
  }
  return withSecretAliases(out)
}

// Linux 夜间 QA / CindyCloud 环境变量名与 Argus 内部名的映射，已有的 ARGUS_* 优先
const SECRET_ALIASES = {
  ARGUS_LLM_BASE_URL: ['QA_LLM_BASE_URL', 'LITELLM_CINDY_BASE_URL'],
  ARGUS_LLM_API_KEY: ['QA_LLM_API_KEY'],
  ARGUS_GH_APP_ID: ['PRAISE_QA_APP_ID', 'GITHUB_PRAISE_QA_APP_ID'],
  ARGUS_GH_APP_INSTALLATION_ID: ['PRAISE_QA_APP_INSTALLATION_ID'],
  ARGUS_GH_APP_SLUG: ['PRAISE_QA_APP_SLUG'],
  ARGUS_GH_APP_KEY: ['PRAISE_QA_APP_KEY', 'GITHUB_PRAISE_QA_APP_KEY'],
  ARGUS_GH_APP_KEY_FILE: ['PRAISE_QA_KEY'],
}
export function withSecretAliases(out) {
  for (const [argusKey, aliases] of Object.entries(SECRET_ALIASES)) {
    if (out[argusKey]) continue
    for (const alias of aliases) {
      if (out[alias]) { out[argusKey] = out[alias]; break }
    }
  }
  return out
}

// 默认模型改为 CindyCloud 白名单模型；可用 ARGUS_LLM_MODEL 覆盖
export const DEFAULT_LLM_MODEL = 'deepseek/deepseek-flash:discount'
export function resolveLlmModel(env = process.env) {
  return env?.ARGUS_LLM_MODEL || DEFAULT_LLM_MODEL
}

// 不同模型家族对 reasoning_effort 参数的支持不同：
// - openai/*：支持 low/medium/high/xhigh，原样透传
// - anthropic/*：不支持 xhigh，最高收敛到 high
// - deepseek/* 及国产模型（xiaomi/qwen/z-ai 等）：不传 reasoning_effort，避免网关 400
const NO_REASONING_EFFORT_RE = /^(?:deepseek|xiaomi|qwen|z-ai|moonshot|moonshotai|tencent|minimax|doubao|bytedance|alibaba)\//i
export function reasoningEffortFor(model, effort) {
  if (!effort) return undefined
  const m = String(model ?? '')
  if (NO_REASONING_EFFORT_RE.test(m)) return undefined
  if (/^anthropic\//i.test(m)) return effort === 'xhigh' ? 'high' : effort
  return effort
}
