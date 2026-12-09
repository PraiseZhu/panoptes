// SC2: 默认模型均为 deepseek/deepseek-flash:discount，可用 ARGUS_LLM_MODEL 覆盖，
// 不再写死 openai/gpt-6-luna，且对不支持的 reasoning_effort 参数有省略与 400 回退处理。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.ARGUS_ROOT ??= mkdtempSync(join(tmpdir(), 'argus-cc-model-'))
process.env.ARGUS_VERIFY_CACHE_DIR ??= join(process.env.ARGUS_ROOT, 'verify-cache')
delete process.env.ARGUS_LLM_MODEL
delete process.env.ARGUS_VERIFY_MODEL
delete process.env.PANOPTES_MACHINE

const { DEFAULT_LLM_MODEL, resolveLlmModel, reasoningEffortFor } = await import('../src/config.mjs')
const { analyzePr } = await import('../src/ai.mjs')
const { generateTargetedTests } = await import('../src/aitests.mjs')
const { chat, codeReview, LLM_MODEL, REVIEW_FALLBACK_MODEL } = await import('../src/mingqa.mjs')
const { VERIFY_MODEL, resolveVerifyModel, verifyReviewP1s } = await import('../src/nightly.mjs')

const secrets = { ARGUS_LLM_BASE_URL: 'https://llm-api.cindy.com.cn/v1', ARGUS_LLM_API_KEY: 'sk-test-key' }
const db = { prepare: () => ({ get: () => ({ calls: 0, tokens: 0 }), run: () => {}, all: () => [] }) }
const quota = { check: () => ({ ok: true }), consume: () => {} }
const pr = { number: 101, title: 'feat: test', body: '', user: { login: 'u' }, state: 'open' }
const files = [{ filename: 'src/a.ts', additions: 2, deletions: 0, patch: '+export const x = 1' }]

function makeCapture(content) {
  const bodies = []
  const fetchImpl = async (_u, init) => {
    bodies.push(JSON.parse(init.body))
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { total_tokens: 10 } }) }
  }
  fetchImpl.bodies = bodies
  return fetchImpl
}

test('默认模型与回退模型均为 CindyCloud 白名单模型，reasoningEffortFor 按家族处理', () => {
  assert.equal(DEFAULT_LLM_MODEL, 'deepseek/deepseek-flash:discount')
  assert.equal(LLM_MODEL, 'deepseek/deepseek-flash:discount')
  assert.equal(REVIEW_FALLBACK_MODEL, 'xiaomi/mimo-v2.6-pro')
  assert.equal(resolveLlmModel({}), 'deepseek/deepseek-flash:discount')
  assert.equal(resolveLlmModel({ ARGUS_LLM_MODEL: 'qwen/qwen4-max' }), 'qwen/qwen4-max')

  assert.equal(reasoningEffortFor('deepseek/deepseek-flash:discount', 'high'), undefined)
  assert.equal(reasoningEffortFor('deepseek/deepseek-flash:discount', 'xhigh'), undefined)
  assert.equal(reasoningEffortFor('xiaomi/mimo-v2.6-pro', 'high'), undefined)
  assert.equal(reasoningEffortFor('qwen/qwen4-max', 'xhigh'), undefined)
  assert.equal(reasoningEffortFor('anthropic/claude-opus-5-5', 'xhigh'), 'high')
  assert.equal(reasoningEffortFor('anthropic/claude-opus-5-5', 'high'), 'high')
  assert.equal(reasoningEffortFor('openai/gpt-6-sol', 'xhigh'), 'xhigh')
})

test('ai / aitests / mingqa 默认均使用 deepseek/deepseek-flash:discount 且不传 reasoning_effort', async () => {
  const f1 = makeCapture('{"summaryZh":"改了配置","risksZh":[],"suspectZh":"","failureZh":""}')
  const r1 = await analyzePr({ db, secrets, riskClass: 'C', pr, files, profile: {}, results: [], outcome: 'clean', quota, fetchImpl: f1, retryDelayMs: 0, sleep: async () => {} })
  assert.equal(r1.status, 'ok')
  assert.equal(r1.model, 'deepseek/deepseek-flash:discount')
  assert.equal(f1.bodies[0].model, 'deepseek/deepseek-flash:discount')
  assert.equal('reasoning_effort' in f1.bodies[0], false)

  const f2 = makeCapture('{"tests":[]}')
  const r2 = await generateTargetedTests({ db, secrets, riskClass: 'C', pr, files, profile: { aiTests: { frameworkZh: 'node:test', pathGlobs: ['tests/**'] } }, gaps: ['exception'], quota, fetchImpl: f2, netRetryDelayMs: 0, sleep: async () => {} })
  assert.equal(r2.model, 'deepseek/deepseek-flash:discount')
  assert.equal(f2.bodies[0].model, 'deepseek/deepseek-flash:discount')
  assert.equal('reasoning_effort' in f2.bodies[0], false)

  const f3 = makeCapture('{"status":"passed","summary":"ok","findings":[],"unverified":[],"residualRisks":[]}')
  const r3 = await chat({ secrets, messages: [{ role: 'system', content: 'json' }, { role: 'user', content: 'reply json' }], fetchImpl: f3, netRetryDelayMs: 0, sleep: async () => {} })
  assert.equal(r3.ok, true)
  assert.equal(f3.bodies[0].model, 'deepseek/deepseek-flash:discount')
  assert.equal('reasoning_effort' in f3.bodies[0], false)
})

test('ARGUS_LLM_MODEL 覆盖 ai / aitests / mingqa；网关 400 拒绝 reasoning_effort 时自动去掉重试', async () => {
  const prev = process.env.ARGUS_LLM_MODEL
  try {
    process.env.ARGUS_LLM_MODEL = 'openai/custom-test-model'

    const makeRejectEffortOnce = (okContent) => {
      const bodies = []
      let n = 0
      const fetchImpl = async (_u, init) => {
        bodies.push(JSON.parse(init.body))
        if (n++ === 0) {
          return { ok: false, status: 400, json: async () => ({ error: { message: 'Unsupported parameter: reasoning_effort' } }) }
        }
        return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: okContent }, finish_reason: 'stop' }], usage: { total_tokens: 5 } }) }
      }
      fetchImpl.bodies = bodies
      return fetchImpl
    }

    const f1 = makeRejectEffortOnce('{"summaryZh":"ok","risksZh":[],"suspectZh":"","failureZh":""}')
    const r1 = await analyzePr({ db, secrets, riskClass: 'C', pr, files, profile: {}, results: [], outcome: 'clean', quota, fetchImpl: f1, retryDelayMs: 0, sleep: async () => {} })
    assert.equal(r1.status, 'ok')
    assert.equal(r1.model, 'openai/custom-test-model')
    assert.equal(f1.bodies.length, 2)
    assert.equal(f1.bodies[0].reasoning_effort, 'xhigh')
    assert.equal('reasoning_effort' in f1.bodies[1], false)

    const f2 = makeRejectEffortOnce('{"tests":[]}')
    const r2 = await generateTargetedTests({ db, secrets, riskClass: 'B', pr, files, profile: { aiTests: { frameworkZh: 'node:test', pathGlobs: ['tests/**'] } }, gaps: ['exception'], quota, fetchImpl: f2, netRetryDelayMs: 0, sleep: async () => {} })
    assert.equal(r2.model, 'openai/custom-test-model')
    assert.equal(f2.bodies.length, 2)
    assert.equal(f2.bodies[0].reasoning_effort, 'high')
    assert.equal('reasoning_effort' in f2.bodies[1], false)

    const f3 = makeRejectEffortOnce('{"status":"passed","summary":"ok","findings":[],"unverified":[],"residualRisks":[]}')
    const r3 = await chat({ secrets, messages: [{ role: 'system', content: 'json' }, { role: 'user', content: 'reply json' }], fetchImpl: f3, netRetryDelayMs: 0, sleep: async () => {} })
    assert.equal(r3.ok, true)
    assert.equal(f3.bodies.length, 2)
    assert.equal(f3.bodies[0].reasoning_effort, 'high')
    assert.equal('reasoning_effort' in f3.bodies[1], false)

    // codeReview also respects ARGUS_LLM_MODEL dynamically
    const seenModels = []
    await codeReview({
      secrets, pr, files, results: [], profile: {}, outDir: mkdtempSync(join(tmpdir(), 'argus-cr-')),
      deps: { chat: async (a) => { seenModels.push(a.model); return { ok: true, model: a.model, json: { status: 'passed', summary: 's', findings: [], unverified: [], residualRisks: [] }, tokens: 1, ms: 1 } } },
    })
    assert.deepEqual(seenModels, ['openai/custom-test-model'])
  } finally {
    if (prev === undefined) delete process.env.ARGUS_LLM_MODEL
    else process.env.ARGUS_LLM_MODEL = prev
  }
})

test('未设 PANOPTES_MACHINE 且未设 ARGUS_VERIFY_MODEL 时，复核模型默认仍在 CindyCloud 白名单内且不请求 Claude/OpenAI/Google', async () => {
  const WHITELIST_PREFIXES = ['deepseek/', 'xiaomi/', 'qwen/', 'glm/', 'zhipu/', 'moonshot/', 'kimi/', 'minimax/']
  const isWhitelisted = (m) => WHITELIST_PREFIXES.some((p) => m.startsWith(p))
  const isForbidden = (m) => /^(anthropic|openai|google)\//.test(m)

  const prevMachine = process.env.PANOPTES_MACHINE
  const prevVerify = process.env.ARGUS_VERIFY_MODEL
  try {
    delete process.env.PANOPTES_MACHINE
    delete process.env.ARGUS_VERIFY_MODEL

    assert.equal(VERIFY_MODEL, 'xiaomi/mimo-v2.6-pro')
    assert.ok(isWhitelisted(VERIFY_MODEL) && !isForbidden(VERIFY_MODEL), `VERIFY_MODEL must be whitelisted: ${VERIFY_MODEL}`)
    assert.equal(resolveVerifyModel({}), 'xiaomi/mimo-v2.6-pro')
    assert.equal(resolveVerifyModel({ ARGUS_VERIFY_MODEL: '' }), 'xiaomi/mimo-v2.6-pro')
    assert.equal(resolveVerifyModel({ ARGUS_VERIFY_MODEL: 'qwen/qwen4-max' }), 'qwen/qwen4-max')

    const seen = []
    const out = { findings: [], pending_verification: [], quota_capped: [], ai_tests: { tests: [] } }
    const reader = { read: (p) => ({ ok: true, path: p, start: 1, end: 10, text: `${p}\n1: x` }), grep: () => ({ ok: true, text: '' }), ls: () => ({ ok: true, text: '' }) }
    const fakeChat = async ({ model }) => {
      seen.push(model)
      return { ok: true, model, tokens: 1, json: { action: 'final', verdict: 'not-reachable', reasoning: 'ok' } }
    }
    const e = { source: 'code-review', test_backed: false, check_id: 'code-review', severity: 'P1', llm_severity: 'P1', verdict: 'CONFIRMED', title: 't', file: 'src/a.ts', line: 1, fingerprint: 'fp-cc-verify-default', evidence: {} }
    await verifyReviewP1s({
      entries: [e], out, repo: 'xindong/cindy-mivo-plugin', pr: { number: 1, title: 't' }, sha: 'b'.repeat(40),
      profile: {}, secrets, health: { llm_errors: [], notes: [] }, number: 1, quota, opts: { freshReview: true },
      prDiff: { files: [] }, handoffRaw: null, rulingsText: '', deps: { chat: fakeChat, reader },
    })
    assert.ok(seen.length >= 1, 'verifyReviewP1s must invoke chat')
    assert.ok(seen.every((m) => isWhitelisted(m) && !isForbidden(m)), `unexpected non-whitelist verify model: ${seen.join(', ')}`)

    // ARGUS_VERIFY_MODEL override still works
    process.env.ARGUS_VERIFY_MODEL = 'qwen/qwen4-max'
    seen.length = 0
    await verifyReviewP1s({
      entries: [{ ...e, fingerprint: 'fp-cc-verify-override' }], out, repo: 'xindong/cindy-mivo-plugin', pr: { number: 1, title: 't' }, sha: 'c'.repeat(40),
      profile: {}, secrets, health: { llm_errors: [], notes: [] }, number: 1, quota, opts: { freshReview: true },
      prDiff: { files: [] }, handoffRaw: null, rulingsText: '', deps: { chat: fakeChat, reader },
    })
    assert.deepEqual(seen, ['qwen/qwen4-max'])
  } finally {
    if (prevMachine === undefined) delete process.env.PANOPTES_MACHINE
    else process.env.PANOPTES_MACHINE = prevMachine
    if (prevVerify === undefined) delete process.env.ARGUS_VERIFY_MODEL
    else process.env.ARGUS_VERIFY_MODEL = prevVerify
  }
})
