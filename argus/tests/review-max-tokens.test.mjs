// 代码审查空返回（PraiseZhu/panoptes#341 SC5）：CindyCloud 首轮补漏里新仓 PR #75 的审查，deepseek/deepseek-flash:discount
// 和回退 xiaomi/mimo-v2.6-pro 都把 max_completion_tokens=16000 全用在推理上、正文 0 字（finish_reason=length）。
// 这里钉住：审查请求的输出上限是 64000（主模型和回退模型都是），国产模型仍不发 reasoning_effort，其他 chat 调用方的默认上限不变；
// 两个模型都没给结论时，报告写明「审查无结论」（ran=false、conclusion none、状态不是 passed），PR 的总判定不会是 clean。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
process.env.ARGUS_ROOT ??= mkdtempSync(join(tmpdir(), 'argus-maxtok-root-'))
process.env.ARGUS_REVIEW_CACHE_DIR ??= join(process.env.ARGUS_ROOT, 'review-verdicts')
delete process.env.ARGUS_REVIEW_MAX_TOKENS
const { chat, codeReview, reviewMaxCompletionTokens, noConclusionZh, CHAT_MAX_COMPLETION_TOKENS, REVIEW_FALLBACK_MODEL } = await import('../src/mingqa.mjs')
const N = await import('../src/nightly.mjs')
const { memoryQuota } = await import('../src/quota.mjs')

const secrets = { ARGUS_LLM_BASE_URL: 'http://gw.invalid/v1', ARGUS_LLM_API_KEY: 'k' }
const pr = { number: 75, title: 't', user: { login: 'u' }, base: { repo: { full_name: 'xindong/cindy-mivo-plugin' } }, state: 'closed', merged_at: '2026-12-09T06:57:53Z' }
const files = [{ filename: 'modules/canvas/src/a.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1 @@\n+x' }]
const EMPTY = { choices: [{ finish_reason: 'length', message: { content: '' } }], usage: { completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 16000 } } }
const GOOD = { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ status: 'passed', summary: 'ok', scope: { files: [], description: 'd' }, findings: [] }) } }], usage: { total_tokens: 30520 } }

// codeReview 走真实的 chat（只换掉 fetch），抓下每次发给网关的请求体
async function review(replies, model) {
  const bodies = []
  const fetchImpl = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify(replies.shift()), { status: 200 }) }
  const out = await codeReview({ secrets, pr, files, results: [], profile: {}, outDir: mkdtempSync(join(tmpdir(), 'argus-maxtok-')), log: () => {},
    deps: { model, chat: (a) => chat({ ...a, fetchImpl, netRetryDelayMs: 0, sleep: async () => {} }) } })
  return { out, bodies }
}

test('审查请求的输出上限是 64000，主模型和回退模型都是；国产模型不发 reasoning_effort', async () => {
  assert.equal(reviewMaxCompletionTokens({}), 64_000)
  const { out, bodies } = await review([EMPTY, GOOD], 'deepseek/deepseek-flash:discount')
  assert.equal(out.status, 'ok')
  assert.deepEqual(bodies.map((b) => b.model), ['deepseek/deepseek-flash:discount', REVIEW_FALLBACK_MODEL])
  for (const b of bodies) {
    assert.equal(b.max_completion_tokens, 64_000, `${b.model} 的审查请求还是 ${b.max_completion_tokens}`)
    assert.equal(b.reasoning_effort, undefined, `${b.model} 不接受 reasoning_effort，不能发`)
  }
})

test('ARGUS_REVIEW_MAX_TOKENS 可改审查上限；不合法的值退回 64000', () => {
  assert.equal(reviewMaxCompletionTokens({ ARGUS_REVIEW_MAX_TOKENS: '96000' }), 96_000)
  for (const v of ['', '0', '-5', 'abc']) assert.equal(reviewMaxCompletionTokens({ ARGUS_REVIEW_MAX_TOKENS: v }), 64_000)
})

test('其他 chat 调用方（复核会话等）不传上限时仍是 16000', async () => {
  const bodies = []
  const fetchImpl = async (_url, init) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify(GOOD), { status: 200 }) }
  await chat({ secrets, messages: [{ role: 'user', content: 'reply json' }], fetchImpl, sleep: async () => {} })
  assert.equal(CHAT_MAX_COMPLETION_TOKENS, 16_000)
  assert.equal(bodies[0].max_completion_tokens, 16_000)
})

test('两个模型都回空：codeReview 写明审查无结论', async () => {
  const { out, bodies } = await review([EMPTY, EMPTY], 'deepseek/deepseek-flash:discount')
  assert.equal(bodies.length, 2)
  assert.equal(out.status, 'error')
  assert.equal(out.conclusion, 'none')
  assert.equal(out.max_completion_tokens, 64_000)
  assert.match(out.display_zh, /^审查无结论：审查模型没有返回内容（推理用完了输出上限）/)
  assert.match(out.display_zh, /不能当成审查通过/)
  assert.equal(out.error.kind, 'empty')
  assert.equal(out.fallback.ok, false)
})

test('审查无结论写进报告：ran=false、状态不是 passed，PR 总判定不会是 clean', async () => {
  const { out: cr } = await review([EMPTY, EMPTY], 'deepseek/deepseek-flash:discount')
  const out = { quota_capped: [], findings: [], pending_verification: [], checks: [{ id: 'canvas-unit', kind: 'product', status: 'pass', dimension: 'white-box' }] }
  const health = { notes: [], llm_errors: [], qa_tool_failures: [], env_problems: [] }
  await N.runCodeReview({ out, repo: 'xindong/cindy-mivo-plugin', pr: { ...pr, body: '' }, files, prDiff: { files }, sha: 'a'.repeat(40), baseSha: 'b'.repeat(40), results: [], profile: {},
    evDir: mkdtempSync(join(tmpdir(), 'argus-maxtok-ev-')), secrets, health, number: 75, quota: memoryQuota({ pool: 'test' }), opts: { freshReview: true }, deps: { codeReview: async () => cr } })
  assert.equal(out.code_review.ran, false)
  assert.notEqual(out.code_review.status, 'passed')
  assert.equal(out.code_review.conclusion, 'none')
  assert.match(out.code_review.display_zh, /^审查无结论：/)
  assert.equal(health.llm_errors.length, 1)
  const report = { ...out, dimensions_missing: [] }
  assert.equal(N.verdictOf(report), 'partially-verified')
  // 对照：同一份报告审查有结论（ran=true、passed）时才是 clean —— 差别只在审查有没有结论
  assert.equal(N.verdictOf({ ...report, code_review: { status: 'passed', ran: true } }), 'clean')
})

test('noConclusionZh：各类失败都写成审查无结论', () => {
  for (const e of [{ kind: 'empty' }, { kind: 'bad_json' }, { kind: 'network' }, { kind: 'http', status: 502 }, { kind: 'bad_response' }, null]) {
    assert.match(noConclusionZh(e), /^审查无结论：.+不能当成审查通过$/)
  }
  assert.match(noConclusionZh({ kind: 'http', status: 502 }), /HTTP 502/)
})
