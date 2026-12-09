// 按改动范围跳过步骤（PraiseZhu/panoptes#341 SC4）：新仓档案的画布单测写了 skipWhenOnlyChanged，
// 只改画布模块以外的测试文件或说明文档的 PR（新仓 #84 只改 modules/shared 下 1 个测试文件）不跑画布单测、记进 skipped_steps，
// 不再因画布单测超时变成「部分验证」；碰到画布会读的文件（新仓 #75）照跑。
import assert from 'node:assert/strict'
import test from 'node:test'
import { loadRegistry, validateChangeScope } from '../src/config.mjs'
import { applyChangeScope, dimensionsOf, verdictOf } from '../src/nightly.mjs'
import { toBox } from '../src/mingqa.mjs'

const profile = loadRegistry().projects.find((p) => p.repo === 'xindong/cindy-mivo-plugin').profileData
const allIds = () => profile.steps.map((s) => s.id)
const planFor = (files, opts = {}) => {
  const plan = { stepIds: allIds(), skipped: [] }
  const dropped = applyChangeScope(plan, profile, { files: files.map((f) => (typeof f === 'string' ? { filename: f } : f)), ...opts })
  return { plan, dropped }
}

// 新仓 #84（合并提交 a39f5744）的全部改动
const PR84 = ['modules/shared/src/aigc/adapters/network/api-origin.test.mjs']
// 新仓 #75（合并提交 1c24b692）的一部分改动：画布源码和画布测试
const PR75 = ['modules/canvas/src/cindy/agent/sharedCanvasVideo.ts', 'modules/canvas/src/cindy/agent/sharedCanvasVideo.test.ts', 'modules/canvas/src/workspace/store/canvasStateTypes.ts']

test('只改 modules/shared 测试文件的 PR（#84）：画布单测不适用，记进 skipped_steps，其余步骤照跑', () => {
  const { plan, dropped } = planFor(PR84, { totalFiles: 1 })
  assert.deepEqual(dropped, ['canvas-unit'])
  assert.deepEqual(plan.stepIds, allIds().filter((id) => id !== 'canvas-unit'))
  assert.equal(plan.skipped.length, 1)
  assert.equal(plan.skipped[0].id, 'canvas-unit')
  assert.match(plan.skipped[0].reason, /^not applicable to this change: /)
  assert.match(plan.skipped[0].reasonZh, /画布模块以外的测试文件或说明文档/)
})

test('改到画布源码的 PR（#75）照跑画布单测', () => {
  const { plan, dropped } = planFor(PR75)
  assert.deepEqual(dropped, [])
  assert.deepEqual(plan.stepIds, allIds())
  assert.deepEqual(plan.skipped, [])
})

test('画布会读到的文件一个都不能被当成「碰不到」', () => {
  for (const file of [
    'modules/canvas/README.md',                       // 画布测试会读 modules/canvas 下的 .md（docs/perf、public/manual）
    'modules/canvas/docs/perf/save-timing-table.md',
    'modules/shared/src/aigc/adapters/network/api-origin.mjs', // shared 源码：画布测试直接导入
    'modules/panel/src/panelShell.tsx',               // panel 源码：画布 pages/panel/shell.tsx 导入
    'modules/design-system/src/primitives/Button/Button.tsx',
    'plugin/features/canvas.json',
    'app/settings/main.js',
    'docs/canvas-save-format.schema.json',             // 画布测试读这份 schema
    'mise.toml', 'package.json', 'tsconfig.base.json',
    '.github/workflows/checks.yml',
  ]) {
    const { dropped } = planFor([...PR84, file])
    assert.deepEqual(dropped, [], `${file} 和 #84 的测试文件一起改时必须照跑画布单测`)
  }
})

test('只改画布以外的文档和测试的组合同样跳过', () => {
  const { dropped } = planFor(['README.md', 'docs/ops/plugin-release.md', 'modules/panel/src/x.test.mts', 'modules/shared/src/__tests__/helper.mjs', 'scripts/ci/collaboration-policy.test.mjs'])
  assert.deepEqual(dropped, ['canvas-unit'])
})

test('改名：旧路径在画布里也算碰到画布', () => {
  const { dropped } = planFor([{ filename: 'modules/shared/src/moved.test.mjs', previous_filename: 'modules/canvas/src/moved.test.ts', status: 'renamed' }])
  assert.deepEqual(dropped, [])
})

test('文件列表为空或不全、修复 PR 要复跑的原失败步骤：不跳过', () => {
  assert.deepEqual(planFor([]).dropped, [])
  assert.deepEqual(planFor(PR84, { totalFiles: 3001 }).dropped, [], 'GitHub 列表被截断时不能断定只改了这些文件')
  assert.deepEqual(planFor(PR84, { forceStepIds: ['canvas-unit'] }).dropped, [])
})

test('跳过画布单测不会让 #84 这类 PR 变成「部分验证」：白盒维度还有别的检查在跑', () => {
  const { plan } = planFor(PR84)
  const checks = plan.stepIds.map((id) => profile.steps.find((s) => s.id === id))
    .filter((s) => s.kind !== 'setup').map((s) => ({ id: s.id, kind: s.kind, status: 'pass', dimension: toBox(s, profile) }))
  const skipped = plan.skipped.map((sk) => ({ ...sk, dimension: toBox(profile.steps.find((s) => s.id === sk.id), profile) }))
  const dims = dimensionsOf(checks, skipped)
  assert.ok(dims.dimensions_run['white-box'].length > 0)
  assert.ok(!dims.dimensions_run['white-box'].includes('canvas-unit'))
  const pr = { findings: [], pending_verification: [], checks, code_review: { status: 'passed' }, ...dims }
  // 新仓档案只有白盒步骤；灰盒 / 黑盒原本就缺（和改动前一样），这里只钉住画布单测的跳过不新增缺口、也不产生超时检查
  const before = dimensionsOf([...checks, { id: 'canvas-unit', kind: 'product', status: 'pass', dimension: 'white-box' }], [])
  assert.deepEqual(dims.dimensions_missing, before.dimensions_missing)
  assert.ok(!pr.checks.some((c) => c.status === 'timeout'))
  assert.equal(verdictOf(pr), verdictOf({ ...pr, ...before }))
})

test('画布单测时限按 CindyCloud 实测定：40 分钟，不分片', () => {
  // 2026-12-09 CindyCloud（2 vCPU / 7.5G）放开超时实测新仓 #75 合并提交：mise run test:canvas 24 分 42 秒（1482 s）、exit 0、
  // 1158 个文件通过、峰值内存 1.1 GB、只用满 1 个核。原 25 分钟时限卡在边上（正式跑多一层沙箱，#75/#82/#84 三轮全超时）。
  // 40 分钟 ≈ 实测 1.6 倍；不分片（一次只跑一个测试、不加并发，实测也不需要）
  const canvas = profile.steps.find((s) => s.id === 'canvas-unit')
  assert.equal(canvas.timeoutMin, 40)
  assert.ok(canvas.timeoutMin * 60 >= 1482 * 1.5, '时限至少留实测 1.5 倍')
  assert.equal(canvas.shard, undefined)
})

test('档案校验：skipWhenOnlyChanged 写错或写在安装步骤上直接报错', () => {
  assert.doesNotThrow(() => validateChangeScope('p', { id: 'a', kind: 'product' }))
  assert.doesNotThrow(() => validateChangeScope('p', { id: 'a', kind: 'product', skipWhenOnlyChanged: { paths: ['docs/**'], reasonZh: '只改文档' } }))
  for (const bad of [{ paths: [] , reasonZh: 'x' }, { paths: ['docs/**'] }, { paths: [''], reasonZh: 'x' }, ['docs/**'], 'docs/**']) {
    assert.throws(() => validateChangeScope('p', { id: 'a', kind: 'product', skipWhenOnlyChanged: bad }), /skipWhenOnlyChanged/)
  }
  assert.throws(() => validateChangeScope('p', { id: 'install', kind: 'setup', skipWhenOnlyChanged: { paths: ['docs/**'], reasonZh: 'x' } }), /安装步骤/)
})
