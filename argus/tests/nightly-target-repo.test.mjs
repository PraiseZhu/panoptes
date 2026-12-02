import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const OLD_REPO = 'xindong/mivo-canvas-plugin'
const NEW_REPO = 'xindong/cindy-mivo-plugin'
const DATE = '2026-12-02'
const CLI = ['--disable-warning=ExperimentalWarning', 'src/cli.mjs']

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'argus-repo-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const qa = join(root, 'qa')
  const calls = join(root, 'calls')
  mkdirSync(bin)
  const env = {
    PATH: `${bin}:${process.env.PATH}`, HOME: root, TMPDIR: root, QA_HOME: qa, PI_STATE: join(qa, 'pi'),
    ARGUS_ROOT: join(qa, 'argus-root'), ARGUS_REPORTS_DIR: join(qa, 'reports'), CALLS: calls, REAL_NODE: process.execPath,
    PYTHONDONTWRITEBYTECODE: '1',
  }
  const script = (file, body) => writeFileSync(file, '#!/usr/bin/env bash\n' + body, { mode: 0o755 })
  const readCalls = () => existsSync(calls) ? readFileSync(calls, 'utf8').trimEnd().split('\n').map((line) => line.split('\t')) : []
  return { root, bin, qa, env, script, readCalls }
}

function wrapper(t, { broken = false } = {}) {
  const fx = fixture(t)
  const { root, bin, env, script } = fx
  const secrets = join(root, 'secrets.env')
  mkdirSync(join(root, 'scripts'))
  for (const name of ['argus', 'pi']) symlinkSync(join(ROOT, name), join(root, name), 'dir')
  for (const name of ['gh-app-env.sh', 'qa-slot.sh']) symlinkSync(join(ROOT, 'scripts', name), join(root, 'scripts', name))
  script(join(root, 'scripts/bootstrap-box.sh'), broken ? 'echo "missing: Node 24"; exit 1' : 'exit 0')
  script(join(bin, 'flock'), '[[ "$*" == "-n 8" || "$*" == "-n 9" ]]')
  script(join(bin, 'date'), 'if [[ "$1" == -Is ]]; then echo 2026-12-02T12:00:00+00:00; else exec /bin/date "$@"; fi')
  if (process.platform === 'darwin') script(join(bin, 'rm'), 'if [[ "$1" == -rf && "$2" == --one-file-system ]]; then [[ "$3" == "$FIXTURE_ROOT"/argus-run-* ]] || exit 1; exec /bin/rm -rf -- "$3"; fi; exec /bin/rm "$@"')
  script(join(bin, 'node'), `if [[ "$1" == -e ]]; then exec "$REAL_NODE" "$@"; fi
{ printf '%s' "$1"; shift; printf '\t%s' "$@"; printf '\n'; } >> "$CALLS"
echo '{}'`)
  mkdirSync(join(root, 'nvm'))
  writeFileSync(join(root, 'nvm/nvm.sh'), broken ? 'nvm() { return 1; }\n' : 'nvm() { return 0; }\n')
  writeFileSync(secrets, 'GITHUB_TOKEN=fixture\nQA_LLM_BASE_URL=http://127.0.0.1:9\nQA_LLM_API_KEY=fixture\n', { mode: 0o600 })
  const meminfo = join(root, 'meminfo')
  writeFileSync(meminfo, 'MemTotal: 16386368 kB\nMemAvailable: 4096000 kB\nSwapTotal: 8388608 kB\nSwapFree: 8388608 kB\n')
  Object.assign(env, {
    PANOPTES_DIR: root, PANOPTES_NVM_DIR: join(root, 'nvm'), QA_SECRETS_FILE: secrets, PANOPTES_BOOTSTRAP: '0',
    PANOPTES_TMP_SWEEP: '0', PANOPTES_SEVERITY_PIN_CHECK: '0', PANOPTES_MEMINFO: meminfo, PANOPTES_MEM_WAIT_S: '0',
    PANOPTES_CATCHUP_GATE: 'even', PANOPTES_FAKE_BJ_HOUR: '12', PANOPTES_QA_CLEANUP_HOOK: join(root, 'no-hook'), FIXTURE_ROOT: root,
  })
  return { ...fx, run: (args) => spawnSync('bash', [join(ROOT, 'run-nightly.sh'), ...args], { env, encoding: 'utf8', timeout: 20_000 }) }
}

for (const [label, repoArgs] of [['默认老仓', []], ['显式新仓', ['--repo', NEW_REPO]]]) {
  test(`run-nightly.sh（${label}）：内存门和夜间测试的参数逐项正确`, (t) => {
    const fx = wrapper(t)
    const result = fx.run(['--pr', '42', '--date', DATE, ...repoArgs])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stderr, /PR #42 is docs-only/)
    assert.deepEqual(fx.readCalls(), [
      [...CLI, 'docs-only', '--pr', '42', ...repoArgs],
      [...CLI, 'nightly', '--pr', '42', '--date', DATE, ...repoArgs],
    ])
  })

  test(`run-nightly.sh（${label}）：补测父进程参数逐项正确`, (t) => {
    const fx = wrapper(t)
    const result = fx.run(['--catch-up', '--wait-lock', '7', '--trigger', 'event', ...repoArgs])
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(fx.readCalls(), [[...CLI, 'catch-up', '--wait-lock', '7', '--trigger', 'event', ...repoArgs]])
  })

  test(`run-nightly.sh（${label}）：Node 不可用时生成原有格式的失败报告`, (t) => {
    const fx = wrapper(t, { broken: true })
    const out = join(fx.qa, 'reports', 'failure.json')
    const args = ['--pr', '42', '--date', DATE, '--out', out, ...repoArgs]
    const result = fx.run(args)
    assert.equal(result.status, 3, result.stderr)
    assert.deepEqual(fx.readCalls(), [])
    const report = JSON.parse(readFileSync(out, 'utf8'))
    assert.match(report.generated_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$/)
    assert.match(report.run.id, /^env-failed-\d{8}T\d{6}$/)
    assert.deepEqual(report, {
      schema_version: '1.0', date: DATE, repo: repoArgs.length ? NEW_REPO : OLD_REPO,
      generated_at: report.generated_at, run: { id: report.run.id, mode: 'env-failed', args }, prs: [],
      system_health: {
        status: 'failed', qa_tool_failures: [{ stage: 'bootstrap', message: `Node 24 unavailable after bootstrap (NVM_DIR=${fx.root}/nvm)`, detail: null }],
        env_problems: [{ message: 'Node 24' }], llm_errors: [],
        notes: ['QA environment broken: no PR was tested; the run needs to be repeated once the box is repaired'],
      },
    })
  })
}

test('run-nightly.sh：拒绝缺失、无效或重复的 --repo', (t) => {
  const fx = wrapper(t)
  for (const args of [['--repo'], ['--repo=invalid'], ['--repo', OLD_REPO, '--repo', NEW_REPO]]) {
    const result = fx.run(args)
    assert.equal(result.status, 1, result.stderr)
    assert.match(result.stderr, /--repo (needs owner\/repo|can only be supplied once)/)
  }
  assert.deepEqual(fx.readCalls(), [])
})

test('cli.mjs nightly：目标仓驱动真实发现流程，并进入正常报告', (t) => {
  const fx = fixture(t)
  const gh = join(fx.bin, 'gh')
  fx.script(gh, `for arg in "$@"; do
  case "$arg" in repos/*/pulls[?]*) printf '%s\n' "$arg" >> "$CALLS"; echo '[]'; exit 0 ;; esac
done
exit 1`)
  const out = join(fx.root, 'nightly.json')
  const result = spawnSync(process.execPath, [join(ROOT, 'argus/src/cli.mjs'), 'nightly', '--repo', NEW_REPO, '--date', DATE, '--out', out, '--no-issues'], {
    env: { ...fx.env, ARGUS_GH_BIN: gh }, encoding: 'utf8', timeout: 20_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(fx.readCalls(), [[`repos/${NEW_REPO}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=1`]])
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).repo, NEW_REPO)
})

for (const [repo, repoArgs] of [[OLD_REPO, []], [NEW_REPO, ['--repo', NEW_REPO]]]) {
  test(`cli.mjs catch-up（${repo}）：同仓发现、纯文档分类和子进程`, (t) => {
    const fx = fixture(t)
    const gh = join(fx.bin, 'gh')
    const child = join(fx.bin, 'nightly')
    const pr = 900001234
    const mergedAt = new Date().toISOString()
    const day = new Date(Date.parse(mergedAt) + 8 * 3600_000).toISOString().slice(0, 10)
    fx.script(gh, `case "$1" in
  pr) printf 'list\t%s\n' "$4" >> "$CALLS"; echo '${JSON.stringify([{ number: pr, mergedAt, mergeCommit: { oid: 'a'.repeat(40) }, baseRefName: 'main' }])}' ;;
  api) printf 'docs\t%s\n' "$3" >> "$CALLS"; echo '{"filename":"README.md"}' ;;
  *) exit 1 ;;
esac`)
    fx.script(child, `{ printf 'child'; printf '\t%s' "$@"; printf '\n'; } >> "$CALLS"
exit 3`)
    const result = spawnSync(process.execPath, [join(ROOT, 'argus/src/cli.mjs'), 'catch-up', '--wait-lock', '7', '--trigger', 'event', ...repoArgs], {
      env: { ...fx.env, ARGUS_GH_BIN: gh, PANOPTES_RUN_NIGHTLY: child }, encoding: 'utf8', timeout: 20_000,
    })
    assert.equal(result.status, 3, result.stderr)
    assert.deepEqual(fx.readCalls(), [
      ['list', repo], ['docs', `repos/${repo}/pulls/${pr}/files`],
      ['child', '--pr', String(pr), '--date', day, '--write-merged', '--wait-lock', '7', '--no-issues', '--trigger', 'event', '--out', join(fx.qa, 'reports', 'catch-up', `PR-${pr}.json`), ...repoArgs],
    ])
  })
}
