// SC3 & SC4: bootstrap-box.sh --check 缺项报告、CindyCloud 路径与定时模板渲染、7.5G 机器内存闸门。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const BOOTSTRAP = join(ROOT, 'scripts/bootstrap-box.sh')
const SLOT = join(ROOT, 'scripts/qa-slot.sh')
const RUN_NIGHTLY = join(ROOT, 'run-nightly.sh')

test('SC3: bootstrap-box.sh --check 报出 mise、Node 26.3.0、chromium 等缺项且默认不用 /workspace 或 /home/box', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'argus-cc-boot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fakeHome = join(dir, 'home-ubuntu')
  const emptyBin = join(dir, 'empty-bin')
  mkdirSync(fakeHome, { recursive: true })
  mkdirSync(emptyBin, { recursive: true })

  const r = spawnSync('bash', [BOOTSTRAP, '--check'], {
    encoding: 'utf8',
    env: {
      PATH: `${emptyBin}:/usr/bin:/bin`,
      HOME: fakeHome,
      PANOPTES_HOME: fakeHome,
      PANOPTES_USER: 'ubuntu',
      PANOPTES_DIR: ROOT,
      PANOPTES_CANONICAL_DIR: join(fakeHome, 'panoptes'),
      PANOPTES_MISE_BIN: join(fakeHome, '.local/bin/mise'),
      MISE_DATA_DIR: join(fakeHome, '.local/share/panoptes/tools/mise/data'),
      PLAYWRIGHT_BROWSERS_PATH: join(fakeHome, 'mivo-qa-cindy-mivo/cache/ms-playwright'),
      ARGUS_VENV: join(fakeHome, 'mivo-qa-cindy-mivo/.venv'),
      PANOPTES_SKIP_BWRAP_PROBE: '1',
    },
  })
  assert.equal(r.status, 2, r.stdout + r.stderr)
  assert.match(r.stdout, /^missing: mise —/m)
  assert.match(r.stdout, /^missing: node-26\.3\.0 —/m)
  assert.match(r.stdout, /^missing: chromium —/m)
  assert.match(r.stdout, /^missing: venv —/m)
  assert.match(r.stdout, /^missing: qa-logs —/m)
  assert.ok(!r.stdout.includes('/workspace/'), `stdout leaked /workspace: ${r.stdout}`)
  assert.ok(!r.stdout.includes('/home/box'), `stdout leaked /home/box: ${r.stdout}`)

  // Creating $QA_HOME/argus-root/logs clears missing: qa-logs (P1-2 guard)
  mkdirSync(join(fakeHome, 'mivo-qa-cindy-mivo/argus-root/logs'), { recursive: true })
  const r2 = spawnSync('bash', [BOOTSTRAP, '--check'], {
    encoding: 'utf8',
    env: {
      PATH: `${emptyBin}:/usr/bin:/bin`,
      HOME: fakeHome,
      PANOPTES_HOME: fakeHome,
      PANOPTES_USER: 'ubuntu',
      PANOPTES_DIR: ROOT,
      PANOPTES_CANONICAL_DIR: join(fakeHome, 'panoptes'),
      PANOPTES_MISE_BIN: join(fakeHome, '.local/bin/mise'),
      MISE_DATA_DIR: join(fakeHome, '.local/share/panoptes/tools/mise/data'),
      PLAYWRIGHT_BROWSERS_PATH: join(fakeHome, 'mivo-qa-cindy-mivo/cache/ms-playwright'),
      ARGUS_VENV: join(fakeHome, 'mivo-qa-cindy-mivo/.venv'),
      PANOPTES_SKIP_BWRAP_PROBE: '1',
    },
  })
  assert.doesNotMatch(r2.stdout, /^missing: qa-logs —/m)
})

test('SC4: catch-up / nightly / autodeploy 定时模板渲染（新仓、独立 QA_HOME、agent-secret run、共享模型 key、不注入私有包令牌到外层、自检不覆写自定义配置）', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'argus-cc-cron-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = '/home/ubuntu'
  const r = spawnSync('bash', ['-c', `
    PANOPTES_BOOTSTRAP_LIB=1 . "${BOOTSTRAP}"
    CRON_SRC="${ROOT}/scripts/catch-up.cron"
    NIGHTLY_CRON_SRC="${ROOT}/scripts/nightly.cron"
    AUTODEPLOY_CRON_SRC="${ROOT}/scripts/autodeploy.cron"
    echo "===CATCHUP==="; render_cron
    echo "===NIGHTLY==="; render_nightly_cron
    echo "===AUTODEPLOY==="; render_autodeploy_cron
  `], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: home,
      PANOPTES_USER: 'ubuntu',
      PANOPTES_HOME: home,
      PANOPTES_DIR: `${home}/panoptes`,
      PANOPTES_CANONICAL_DIR: `${home}/panoptes`,
      QA_HOME: `${home}/mivo-qa-cindy-mivo`,
    },
  })
  assert.equal(r.status, 0, r.stderr)
  const out = r.stdout
  assert.ok(!out.includes('@USER@') && !out.includes('@QA_HOME@') && !out.includes('@TARGET_REPO@') && !out.includes('@PANOPTES_HOME@') && !out.includes('@PANOPTES_TOOLS@'), `unsubstituted placeholder:\n${out}`)
  assert.ok(!out.includes('/workspace/') && !out.includes('/home/box') && !out.includes('secrets.env'), `legacy path or secrets.env:\n${out}`)
  assert.ok(!out.includes('mivo-canvas-plugin'), `old repo leaked into cron:\n${out}`)
  assert.ok(!out.includes('LITELLM_CINDY_QA_API_KEY'), `forbidden secret name leaked:\n${out}`)

  const catchup = out.split('===CATCHUP===')[1].split('===NIGHTLY===')[0]
  assert.match(catchup, /^7 \* \* \* \* ubuntu /m)
  assert.match(catchup, /QA_HOME=\/home\/ubuntu\/mivo-qa-cindy-mivo/)
  assert.match(catchup, /PANOPTES_AGENT_SECRET_BIN=\/usr\/local\/bin\/agent-secret/)
  assert.match(catchup, /PANOPTES_LLM_API_KEY_SECRET=LITELLM_MIVO_CHANGELOG_API_KEY/)
  assert.match(catchup, /--repo xindong\/cindy-mivo-plugin/)
  assert.match(catchup, /\/usr\/local\/bin\/agent-secret run GITHUB_PRAISE_QA_APP_ID GITHUB_PRAISE_QA_APP_KEY LITELLM_CINDY_BASE_URL LITELLM_MIVO_CHANGELOG_API_KEY -- /)
  assert.ok(!catchup.includes('agent-secret run GITHUB_PRAISE_QA_APP_ID GITHUB_PRAISE_QA_APP_KEY LITELLM_CINDY_BASE_URL LITELLM_MIVO_CHANGELOG_API_KEY GITHUB_PACKAGES_READ_TOKEN'), 'GITHUB_PACKAGES_READ_TOKEN must not be injected into outer cron')
  assert.match(catchup, /PANOPTES_QA_SLOTS=1 PANOPTES_ONMERGE_CONCURRENT=0 ARGUS_MAX_PARALLEL=1 ARGUS_UNIT_SHARDS=1/)
  assert.match(catchup, /ARGUS_LLM_MODEL=deepseek\/deepseek-flash:discount/)

  const nightly = out.split('===NIGHTLY===')[1].split('===AUTODEPLOY===')[0]
  assert.match(nightly, /^15 \* \* \* \* ubuntu \[ "\$\(TZ=Asia\/Shanghai date \+\\%H\)" = "02" \] && /m)
  assert.match(nightly, /--repo xindong\/cindy-mivo-plugin/)
  assert.match(nightly, /--burst-cutoff 07:30/)
  assert.match(nightly, /\/usr\/local\/bin\/agent-secret run GITHUB_PRAISE_QA_APP_ID GITHUB_PRAISE_QA_APP_KEY LITELLM_CINDY_BASE_URL LITELLM_MIVO_CHANGELOG_API_KEY -- /)
  assert.match(nightly, /PANOPTES_QA_SLOTS=1 PANOPTES_ONMERGE_CONCURRENT=0 ARGUS_MAX_PARALLEL=1 ARGUS_UNIT_SHARDS=1/)

  const autodeploy = out.split('===AUTODEPLOY===')[1]
  assert.match(autodeploy, /^\*\/10 \* \* \* \* ubuntu /m)
  assert.match(autodeploy, /\/usr\/local\/bin\/agent-secret run GITHUB_PRAISE_QA_APP_ID GITHUB_PRAISE_QA_APP_KEY -- python3 \/home\/ubuntu\/panoptes\/scripts\/auto-deploy\.py/)

  // P1-1 regression guard: custom deployment params rendered into catch-up.cron pass through to run-nightly.sh,
  // so bootstrap-box.sh re-rendering under those env vars produces byte-identical cron files (zero overwrite).
  const customVars = {
    PANOPTES_USER: 'customqa',
    PANOPTES_HOME: '/srv/customqa',
    PANOPTES_TOOLS: '/srv/customqa/tools',
    QA_HOME: '/srv/customqa/qa-data',
    PANOPTES_DIR: '/srv/customqa/panoptes',
    PANOPTES_CANONICAL_DIR: '/srv/customqa/panoptes',
    PANOPTES_TARGET_REPO: 'xindong/cindy-mivo-plugin',
    PANOPTES_AGENT_SECRET_BIN: '/opt/bin/agent-secret',
    PANOPTES_LLM_API_KEY_SECRET: 'CUSTOM_MODEL_KEY',
    MISE_DATA_DIR: '/srv/customqa/tools/mise/data',
    PANOPTES_MISE_BIN: '/srv/customqa/.local/bin/mise',
  }
  const rCustom = spawnSync('bash', ['-c', `
    PANOPTES_BOOTSTRAP_LIB=1 . "${BOOTSTRAP}"
    CRON_SRC="${ROOT}/scripts/catch-up.cron"
    NIGHTLY_CRON_SRC="${ROOT}/scripts/nightly.cron"
    AUTODEPLOY_CRON_SRC="${ROOT}/scripts/autodeploy.cron"
    render_cron > "${dir}/c1"
    render_nightly_cron > "${dir}/n1"
    render_autodeploy_cron > "${dir}/a1"
  `], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: '/srv/customqa', ...customVars } })
  assert.equal(rCustom.status, 0, rCustom.stderr)

  const cronLine = spawnSync('bash', ['-c', `grep '^7 ' "${dir}/c1"`], { encoding: 'utf8' }).stdout.trim()
  const kvPairs = {}
  for (const tok of cronLine.split(/\s+/)) {
    const m = /^([A-Z0-9_]+)=(.+)$/.exec(tok)
    if (m) kvPairs[m[1]] = m[2]
  }
  // Re-render using ONLY env vars propagated by the cron line (plus PANOPTES_DIR/CANONICAL_DIR known by run-nightly.sh)
  const rReplay = spawnSync('bash', ['-c', `
    PANOPTES_BOOTSTRAP_LIB=1 . "${BOOTSTRAP}"
    CRON_SRC="${ROOT}/scripts/catch-up.cron"
    NIGHTLY_CRON_SRC="${ROOT}/scripts/nightly.cron"
    AUTODEPLOY_CRON_SRC="${ROOT}/scripts/autodeploy.cron"
    cmp -s <(render_cron) "${dir}/c1" && cmp -s <(render_nightly_cron) "${dir}/n1" && cmp -s <(render_autodeploy_cron) "${dir}/a1"
  `], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: '/srv/customqa',
      PANOPTES_DIR: '/srv/customqa/panoptes',
      PANOPTES_CANONICAL_DIR: '/srv/customqa/panoptes',
      ...kvPairs,
    },
  })
  assert.equal(rReplay.status, 0, `custom cron re-render drifted under cron-propagated env:\n${rReplay.stdout}\n${rReplay.stderr}`)
})

test('SC4: CindyCloud (2C/7.5G RAM/2G Swap) 内存闸门可按机器配置并区分 normal / degraded / skip', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'argus-cc-mem-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const makeMem = (availMb, swapMb) => {
    const f = join(dir, `mem-${availMb}-${swapMb}`)
    writeFileSync(f, `MemTotal: 7870464 kB\nMemAvailable: ${availMb * 1024} kB\nSwapTotal: 2034688 kB\nSwapFree: ${swapMb * 1024} kB\n`)
    return f
  }
  const runGate = (availMb, swapMb) => spawnSync('bash', ['-c', `
    source "${SLOT}"
    slot_mem_gate
    echo "mode=$GATE_MODE shards=$GATE_SHARDS low_swap=$GATE_LOW_SWAP"
  `], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      PANOPTES_NORMAL_SHARDS: '1',
      PANOPTES_MIN_MEM_MB: '2560',
      PANOPTES_DEGRADED_MEM_MB: '2048',
      PANOPTES_MIN_SWAP_MB: '512',
      PANOPTES_MEM_WAIT_S: '0',
      PANOPTES_MEM_POLL_S: '1',
      PANOPTES_MEMINFO: makeMem(availMb, swapMb),
    },
  })

  // CindyCloud idle (~5056 MiB avail, ~1973 MiB swap free) -> normal, 1 shard
  let r = runGate(5056, 1973)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /mode=normal shards=1 low_swap=0/)

  // Between floor (2048) and normal (2560) -> degraded, 1 shard
  r = runGate(2200, 1024)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /mode=degraded shards=1 low_swap=0/)

  // Below floor (1500 < 2048) -> skip
  r = runGate(1500, 1024)
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /mode=skip shards=0 low_swap=0/)

  // run-nightly.sh odd-hour catch-up skips below CindyCloud threshold (2560 / 512) without touching lock
  const lowOdd = spawnSync('bash', [RUN_NIGHTLY, '--catch-up', '--repo', 'xindong/cindy-mivo-plugin'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      QA_HOME: join(dir, 'qa'),
      PANOPTES_MACHINE: 'cindy-cloud',
      PANOPTES_MEMINFO: makeMem(1800, 1024),
      PANOPTES_FAKE_BJ_HOUR: '13',
    },
  })
  assert.equal(lowOdd.status, 0, lowOdd.stdout + lowOdd.stderr)
  assert.match(lowOdd.stdout, /Beijing hour 13 \(odd\): low memory \(MemAvailable 1800 MiB, SwapFree 1024 MiB; needs >= 2560 \/ 512\): skipped/)
})
