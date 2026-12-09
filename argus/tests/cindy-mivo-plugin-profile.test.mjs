import assert from 'node:assert/strict'
import test from 'node:test'
import { loadRegistry } from '../src/config.mjs'

const VALID_STEP_KINDS = new Set(['setup', 'product', 'quality'])

// 对齐 xindong/cindy-mivo-plugin@1c24b692 .github/workflows/checks.yml 中
// 「Canvas application tests and build」与「Unified Mivo build」两组的 mise 任务顺序
const CHECKS_YML_CANVAS_AND_BUNDLE_TASKS = [
  'install:canvas',
  'test:design-system',
  'verify:design-system',
  'test:canvas',
  'test:panel',
  'test:shared',
  'verify:canvas',
  'build:canvas',
  'build:plugin',
]

test('注册表加载新仓档案，且保留老仓注册和档案', () => {
  const { projects } = loadRegistry()
  const newEntries = projects.filter((project) => project.repo === 'xindong/cindy-mivo-plugin')
  assert.equal(newEntries.length, 1)
  assert.equal(newEntries[0].profile, 'cindy-mivo-plugin')

  const { steps } = newEntries[0].profileData
  assert.deepEqual(steps.map((step) => step.cmd), [
    ['mise', 'run', 'install:canvas'],
    ['mise', 'run', 'test:design-system'],
    ['mise', 'run', 'verify:design-system'],
    ['mise', 'run', 'test:canvas'],
    ['mise', 'run', 'test:panel'],
    ['mise', 'run', 'test:shared'],
    ['mise', 'run', 'verify:canvas'],
    ['mise', 'run', 'test:ci'],
    ['mise', 'run', 'check:boundaries'],
    ['mise', 'run', 'build:canvas'],
    ['mise', 'run', 'build:plugin'],
  ])

  const checkedTaskSet = new Set(CHECKS_YML_CANVAS_AND_BUNDLE_TASKS)
  const actualCheckedOrder = steps
    .map((step) => (step.cmd[0] === 'mise' && step.cmd[1] === 'run' ? step.cmd[2] : null))
    .filter((task) => task && checkedTaskSet.has(task))
  assert.deepEqual(actualCheckedOrder, CHECKS_YML_CANVAS_AND_BUNDLE_TASKS)

  const seenIds = new Set()
  for (const step of steps) {
    assert.equal(typeof step.id, 'string')
    assert.ok(step.id.length > 0)
    assert.ok(!seenIds.has(step.id), `重复步骤 id: ${step.id}`)
    seenIds.add(step.id)
    assert.equal(typeof step.nameZh, 'string')
    assert.match(step.nameZh, /[\u4e00-\u9fff]/, `步骤 ${step.id} 缺少中文名`)
    assert.ok(VALID_STEP_KINDS.has(step.kind), `步骤 ${step.id} 的 kind 非法: ${step.kind}`)
    assert.ok(Number.isInteger(step.timeoutMin) && step.timeoutMin > 0, `步骤 ${step.id} 的 timeoutMin 非法: ${step.timeoutMin}`)
  }

  assert.deepEqual(steps.find((step) => step.id === 'design-system-unit'), {
    id: 'design-system-unit',
    nameZh: '设计系统单测',
    kind: 'product',
    cmd: ['mise', 'run', 'test:design-system'],
    timeoutMin: 10,
  })
  assert.deepEqual(steps.find((step) => step.id === 'verify-design-system'), {
    id: 'verify-design-system',
    nameZh: '设计系统约束检查',
    kind: 'quality',
    cmd: ['mise', 'run', 'verify:design-system'],
    timeoutMin: 10,
  })

  const oldEntries = projects.filter((project) => project.repo === 'xindong/mivo-canvas-plugin')
  assert.equal(oldEntries.length, 1)
  assert.equal(oldEntries[0].displayName, 'Mivo 插件')
  assert.equal(oldEntries[0].profile, 'mivo-canvas-plugin')
  assert.equal(oldEntries[0].profileData.version, 2)
  assert.ok(oldEntries[0].profileData.steps.length > 0)
  assert.equal(oldEntries[0].profileData.steps[0].id, 'install')
})
