import assert from 'node:assert/strict'
import test from 'node:test'
import { loadRegistry } from '../src/config.mjs'

test('注册表加载新仓档案，且保留老仓注册和档案', () => {
  const { projects } = loadRegistry()
  const newEntries = projects.filter((project) => project.repo === 'xindong/cindy-mivo-plugin')
  assert.equal(newEntries.length, 1)
  assert.equal(newEntries[0].profile, 'cindy-mivo-plugin')
  assert.deepEqual(newEntries[0].profileData.steps.map((step) => step.cmd), [
    ['mise', 'run', 'install:canvas'],
    ['mise', 'run', 'test:canvas'],
    ['mise', 'run', 'test:panel'],
    ['mise', 'run', 'test:shared'],
    ['mise', 'run', 'verify:canvas'],
    ['mise', 'run', 'test:ci'],
    ['mise', 'run', 'check:boundaries'],
    ['mise', 'run', 'build:canvas'],
    ['mise', 'run', 'build:plugin'],
  ])

  const oldEntries = projects.filter((project) => project.repo === 'xindong/mivo-canvas-plugin')
  assert.equal(oldEntries.length, 1)
  assert.equal(oldEntries[0].displayName, 'Mivo 插件')
  assert.equal(oldEntries[0].profile, 'mivo-canvas-plugin')
})
