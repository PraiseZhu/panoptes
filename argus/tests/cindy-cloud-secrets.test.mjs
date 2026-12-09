// SC1: 无 secrets.env 时从环境变量读取 Praise QA App（安装 178486896）与模型凭证、内存签发 JWT、
// 私有包只读凭证仅给 setup 步骤且不写明文、进程参数/日志/报告不泄露密钥。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { generateKeyPairSync, createVerify } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const ROOT = fileURLToPath(new URL('../../', import.meta.url))
const workRoot = mkdtempSync(join(tmpdir(), 'argus-cc-sec-'))
process.env.ARGUS_ROOT = workRoot
process.env.ARGUS_GH_API = 'https://api.cindy-test.invalid'
process.env.ARGUS_GH_RETRY_MS = '1'
process.env.ARGUS_SECRETS_FILE = join(workRoot, 'does-not-exist.env')

const { loadSecrets, normalizePem } = await import('../src/config.mjs')
const { appConfig, appFor, gitTokenFor, resetAppSession, PRAISE_QA_APP_ID } = await import('../src/github.mjs')
const { setupPackagesAuth, stepEnv, runSteps, sandboxed } = await import('../src/runner.mjs')
const { redact } = await import('../src/util.mjs')

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const PEM = privateKey.export({ type: 'pkcs1', format: 'pem' })
const ESCAPED_PEM = PEM.replace(/\n/g, '\\n')

test('loadSecrets: 无 secrets.env 时从环境变量加载 LLM 与 Praise QA App 凭证及别名', () => {
  const missingFile = join(workRoot, 'missing-secrets.env')
  assert.equal(existsSync(missingFile), false)
  const s = loadSecrets(missingFile, {
    GITHUB_PRAISE_QA_APP_ID: PRAISE_QA_APP_ID,
    GITHUB_PRAISE_QA_APP_KEY: PEM,
    LITELLM_CINDY_BASE_URL: 'https://llm-api.cindy.com.cn/v1',
    QA_LLM_API_KEY: 'sk-test-cindy-1234567890abcdef',
  })
  assert.equal(s.ARGUS_GH_APP_ID, PRAISE_QA_APP_ID)
  assert.equal(s.ARGUS_GH_APP_KEY, PEM)
  assert.equal(s.ARGUS_LLM_BASE_URL, 'https://llm-api.cindy.com.cn/v1')
  assert.equal(s.ARGUS_LLM_API_KEY, 'sk-test-cindy-1234567890abcdef')
  assert.equal(normalizePem(ESCAPED_PEM), PEM.trim())
})

test('GitHub App: 无 secrets.env 与无 .pem 文件时直接用环境变量私钥换取安装 178486896 令牌', async () => {
  const saved = {
    GITHUB_PRAISE_QA_APP_ID: process.env.GITHUB_PRAISE_QA_APP_ID,
    GITHUB_PRAISE_QA_APP_KEY: process.env.GITHUB_PRAISE_QA_APP_KEY,
    ARGUS_GH_APP_ID: process.env.ARGUS_GH_APP_ID,
    ARGUS_GH_APP_KEY: process.env.ARGUS_GH_APP_KEY,
    ARGUS_GH_APP_INSTALLATION_ID: process.env.ARGUS_GH_APP_INSTALLATION_ID,
    PRAISE_QA_GH_TOKEN: process.env.PRAISE_QA_GH_TOKEN,
    PRAISE_QA_GH_REPOS: process.env.PRAISE_QA_GH_REPOS,
    PRAISE_QA_GH_OWN_TOKEN: process.env.PRAISE_QA_GH_OWN_TOKEN,
  }
  const origFetch = globalThis.fetch
  const calls = []
  try {
    delete process.env.ARGUS_GH_APP_ID
    delete process.env.ARGUS_GH_APP_KEY
    delete process.env.ARGUS_GH_APP_INSTALLATION_ID
    delete process.env.PRAISE_QA_GH_TOKEN
    delete process.env.PRAISE_QA_GH_REPOS
    delete process.env.PRAISE_QA_GH_OWN_TOKEN
    process.env.GITHUB_PRAISE_QA_APP_ID = PRAISE_QA_APP_ID
    process.env.GITHUB_PRAISE_QA_APP_KEY = ESCAPED_PEM
    resetAppSession()

    const cfg = appConfig('xindong/cindy-mivo-plugin')
    assert.equal(cfg.appId, PRAISE_QA_APP_ID)
    assert.equal(cfg.installationId, '178486896')
    assert.equal(cfg.keyFile, null)
    assert.ok(cfg.privateKey.includes('BEGIN RSA PRIVATE KEY'))

    globalThis.fetch = async (url, init) => {
      const u = String(url)
      calls.push({ url: u, method: init.method, auth: init.headers.authorization })
      const ok = (obj) => ({ ok: true, status: 200, text: async () => JSON.stringify(obj) })
      if (u.endsWith('/app/installations/178486896/access_tokens')) {
        const [h, p, sig] = init.headers.authorization.replace('Bearer ', '').split('.')
        const valid = createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, sig, 'base64url')
        assert.ok(valid, 'JWT must verify with Praise QA public key')
        assert.equal(JSON.parse(Buffer.from(p, 'base64url')).iss, PRAISE_QA_APP_ID)
        return ok({ token: 'ghs_envmintedtoken1234567890abcdef', expires_at: new Date(Date.now() + 3600_000).toISOString() })
      }
      if (u.includes('/installation/repositories')) {
        return ok({ repositories: [{ full_name: 'xindong/cindy-mivo-plugin' }] })
      }
      return { ok: false, status: 404, text: async () => 'not found' }
    }

    const session = await appFor('xindong/cindy-mivo-plugin')
    assert.ok(session)
    assert.equal(session.botLogin, 'praise-qa[bot]')
    assert.equal(await gitTokenFor('xindong/cindy-mivo-plugin'), 'ghs_envmintedtoken1234567890abcdef')
    assert.equal(calls.filter((c) => c.url.endsWith('/app/installations/178486896/access_tokens')).length, 1)
  } finally {
    globalThis.fetch = origFetch
    resetAppSession()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('redact: 日志与错误文本脱敏 PEM 私钥、ghs 令牌与 sk- 密钥', () => {
  const sample = `err key=${PEM} token=ghs_1234567890abcdefghij1234 api=sk-secretkey1234567890ab`
  const cleaned = redact(sample)
  assert.ok(!cleaned.includes('BEGIN RSA PRIVATE KEY'))
  assert.ok(!cleaned.includes('ghs_1234567890'))
  assert.ok(!cleaned.includes('sk-secretkey1234567890ab'))
  assert.match(cleaned, /<private-key>/)
  assert.match(cleaned, /<token>/)
  assert.match(cleaned, /<key>/)
})

test('setupPackagesAuth: 私有包令牌仅注入 setup 安装步骤，npmrc 只引用 ${GITHUB_PACKAGES_READ_TOKEN}，测试步骤拿不到', (t) => {
  const runDir = mkdtempSync(join(tmpdir(), 'argus-pkg-auth-'))
  t.after(() => rmSync(runDir, { recursive: true, force: true }))
  const secretToken = 'ghp_privatepkgreadonlytoken123456'
  const fakeEnv = { GITHUB_PACKAGES_READ_TOKEN: secretToken }

  const setupStep = { id: 'install', kind: 'setup', npmPackagesTokenEnv: 'GITHUB_PACKAGES_READ_TOKEN' }
  const auth = setupPackagesAuth(setupStep, runDir, { env: fakeEnv })
  assert.equal(auth.env.GITHUB_PACKAGES_READ_TOKEN, secretToken)
  assert.ok(auth.env.NPM_CONFIG_USERCONFIG.endsWith('packages.npmrc'))
  assert.deepEqual(auth.wrapArgv(['mise', 'run', 'install:canvas']), ['mise', 'run', 'install:canvas'])
  const npmrcContent = readFileSync(auth.env.NPM_CONFIG_USERCONFIG, 'utf8')
  assert.equal(npmrcContent, '//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_READ_TOKEN}\n')
  assert.ok(!npmrcContent.includes(secretToken), 'npmrc must never contain plaintext token')

  // Non-setup test steps must NEVER receive the private package token
  const productStep = { id: 'canvas-unit', kind: 'product', npmPackagesTokenEnv: 'GITHUB_PACKAGES_READ_TOKEN' }
  assert.deepEqual(setupPackagesAuth(productStep, runDir, { env: fakeEnv }).env, {})
  const qualityStep = { id: 'verify-canvas', kind: 'quality', npmPackagesTokenEnv: 'GITHUB_PACKAGES_READ_TOKEN' }
  assert.deepEqual(setupPackagesAuth(qualityStep, runDir, { env: fakeEnv }).env, {})

  // Shared stepEnv never inherits GITHUB_PACKAGES_READ_TOKEN or NODE_AUTH_TOKEN
  const prev = process.env.GITHUB_PACKAGES_READ_TOKEN
  try {
    process.env.GITHUB_PACKAGES_READ_TOKEN = secretToken
    const env = stepEnv(runDir, {})
    assert.equal(env.GITHUB_PACKAGES_READ_TOKEN, undefined)
    assert.equal(env.NODE_AUTH_TOKEN, undefined)
  } finally {
    if (prev === undefined) delete process.env.GITHUB_PACKAGES_READ_TOKEN
    else process.env.GITHUB_PACKAGES_READ_TOKEN = prev
  }
})

test('runSteps: 私有包令牌经 agent-secret run GITHUB_PACKAGES_READ_TOKEN -- <安装命令> 按步注入，PR 测试步骤不调用也不继承', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'argus-pkg-agentsec-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const runDir = join(dir, 'run')
  const src = join(runDir, 'src')
  const fakeRealHome = join(dir, 'real-home')
  mkdirSync(join(runDir, 'home'), { recursive: true })
  mkdirSync(join(runDir, 'logs'), { recursive: true })
  mkdirSync(src, { recursive: true })
  mkdirSync(fakeRealHome, { recursive: true })

  const secretLog = join(dir, 'agent-secret.log')
  const stepLog = join(dir, 'steps.log')
  const injectedToken = 'ghp_vaultinjectedonlyforsetup123456'
  const fakeAgentSecret = join(dir, 'fake-agent-secret')
  writeFileSync(fakeAgentSecret, `#!/usr/bin/env bash
set -euo pipefail
echo "HOME=$HOME ARGS=$*" >> ${JSON.stringify(secretLog)}
if [[ "$1" != "run" || "$2" != "GITHUB_PACKAGES_READ_TOKEN" || "$3" != "--" ]]; then
  echo "unexpected agent-secret args: $*" >&2
  exit 9
fi
shift 3
export GITHUB_PACKAGES_READ_TOKEN=${JSON.stringify(injectedToken)}
exec "$@"
`, { mode: 0o755 })

  const saved = {
    GITHUB_PACKAGES_READ_TOKEN: process.env.GITHUB_PACKAGES_READ_TOKEN,
    PANOPTES_AGENT_SECRET_BIN: process.env.PANOPTES_AGENT_SECRET_BIN,
    ARGUS_SANDBOX: process.env.ARGUS_SANDBOX,
    ARGUS_ALLOW_UNSANDBOXED: process.env.ARGUS_ALLOW_UNSANDBOXED,
    ARGUS_STEP_CACHE: process.env.ARGUS_STEP_CACHE,
    HOME: process.env.HOME,
  }
  try {
    delete process.env.GITHUB_PACKAGES_READ_TOKEN
    process.env.PANOPTES_AGENT_SECRET_BIN = fakeAgentSecret
    process.env.ARGUS_SANDBOX = 'none'
    process.env.ARGUS_ALLOW_UNSANDBOXED = '1'
    process.env.ARGUS_STEP_CACHE = '0'
    process.env.HOME = fakeRealHome

    const profile = {
      steps: [
        {
          id: 'install',
          nameZh: '安装依赖',
          kind: 'setup',
          npmPackagesTokenEnv: 'GITHUB_PACKAGES_READ_TOKEN',
          cmd: ['bash', '-c', `echo "install HOME=$HOME TOK=\${GITHUB_PACKAGES_READ_TOKEN:-unset} RC=\${NPM_CONFIG_USERCONFIG:-unset}" >> ${JSON.stringify(stepLog)}`],
        },
        {
          id: 'unit',
          nameZh: '单测',
          kind: 'product',
          cmd: ['bash', '-c', `echo "unit HOME=$HOME TOK=\${GITHUB_PACKAGES_READ_TOKEN:-unset} RC=\${NPM_CONFIG_USERCONFIG:-unset}" >> ${JSON.stringify(stepLog)}`],
        },
      ],
    }

    const res = await runSteps(profile, src, runDir)
    assert.equal(res.length, 2)
    assert.equal(res[0].ok, true, res[0].tail)
    assert.equal(res[1].ok, true, res[1].tail)

    const secLines = readFileSync(secretLog, 'utf8').trim().split('\n')
    assert.equal(secLines.length, 1, 'agent-secret must run ONLY once for the setup step')
    assert.match(secLines[0], new RegExp(`^HOME=${fakeRealHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ARGS=run GITHUB_PACKAGES_READ_TOKEN -- env HOME=${join(runDir, 'home').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} `))

    const stepLines = readFileSync(stepLog, 'utf8').trim().split('\n')
    assert.equal(stepLines.length, 2)
    assert.equal(stepLines[0], `install HOME=${join(runDir, 'home')} TOK=${injectedToken} RC=${join(runDir, 'packages.npmrc')}`)
    assert.equal(stepLines[1], `unit HOME=${join(runDir, 'home')} TOK=unset RC=unset`)

    const npmrc = readFileSync(join(runDir, 'packages.npmrc'), 'utf8')
    assert.equal(npmrc, '//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_READ_TOKEN}\n')
    assert.ok(!npmrc.includes(injectedToken))
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('sandboxed (Linux bwrap): 只挂载单个 PANOPTES_MISE_BIN 文件，不挂载整个父目录', (t) => {
  if (process.platform !== 'linux') return
  const dir = mkdtempSync(join(tmpdir(), 'argus-bwrap-mise-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const localBin = join(dir, 'local-bin')
  mkdirSync(localBin, { recursive: true })
  const miseBin = join(localBin, 'mise')
  writeFileSync(miseBin, '#!/bin/sh\n', { mode: 0o755 })
  const runDir = join(dir, 'run')
  mkdirSync(join(runDir, 'src'), { recursive: true })

  const savedMise = process.env.PANOPTES_MISE_BIN
  const savedSb = process.env.ARGUS_SANDBOX
  try {
    process.env.PANOPTES_MISE_BIN = miseBin
    delete process.env.ARGUS_SANDBOX
    const argv = sandboxed(['mise', '--version'], runDir, {})
    const roTargets = []
    for (let i = 0; i < argv.length - 2; i++) {
      if (argv[i] === '--ro-bind') roTargets.push(argv[i + 1])
    }
    if (roTargets.length > 0) {
      assert.ok(roTargets.includes(miseBin), `expected single-file ro-bind for ${miseBin}`)
      assert.ok(!roTargets.includes(localBin), `must NOT ro-bind entire parent dir ${localBin}`)
    }
  } finally {
    if (savedMise === undefined) delete process.env.PANOPTES_MISE_BIN
    else process.env.PANOPTES_MISE_BIN = savedMise
    if (savedSb === undefined) delete process.env.ARGUS_SANDBOX
    else process.env.ARGUS_SANDBOX = savedSb
  }
})

test('pi/bin/ghtoken.py: 通过环境变量私钥签发 RS256 JWT（不落盘）并映射 xindong/cindy-mivo-plugin → 178486896', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'argus-py-ghtok-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const pubFile = join(tmp, 'pub.pem')
  writeFileSync(pubFile, publicKey.export({ type: 'spki', format: 'pem' }))
  const script = `
import base64, json, os, subprocess, sys
sys.path.insert(0, os.path.join(${JSON.stringify(ROOT)}, "pi", "bin"))
import ghtoken as G
assert G.installation("xindong/cindy-mivo-plugin") == 178486896
tok = G.jwt(1800000000)
h, b, sig = tok.split(".")
assert json.loads(base64.urlsafe_b64decode(b + "=" * (-len(b) % 4)))["iss"] == "5055491"
sig_file = os.path.join(${JSON.stringify(tmp)}, "sig.bin")
open(sig_file, "wb").write(base64.urlsafe_b64decode(sig + "=" * (-len(sig) % 4)))
r = subprocess.run(["openssl", "dgst", "-sha256", "-verify", ${JSON.stringify(pubFile)}, "-signature", sig_file], input=f"{h}.{b}".encode(), capture_output=True)
assert r.returncode == 0, r.stderr.decode()
masked = G.mask("err " + os.environ["GITHUB_PRAISE_QA_APP_KEY"])
assert "BEGIN RSA PRIVATE KEY" not in masked and "<private-key>" in masked
print("GHTOKEN_ENV_OK")
`
  const r = spawnSync('python3', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: tmp,
      GITHUB_PRAISE_QA_APP_ID: PRAISE_QA_APP_ID,
      GITHUB_PRAISE_QA_APP_KEY: PEM,
      PRAISE_QA_CACHE: join(tmp, 'cache'),
    },
  })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /GHTOKEN_ENV_OK/)
})

test('run-nightly.sh: 无 secrets.env 时从环境变量启动且日志/输出不泄露密钥', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'argus-rn-envonly-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const bin = join(root, 'bin')
  const qa = join(root, 'qa')
  const calls = join(root, 'calls')
  mkdirSync(bin)
  mkdirSync(join(root, 'scripts'))
  for (const name of ['argus', 'pi']) symlinkSync(join(ROOT, name), join(root, name), 'dir')
  for (const name of ['gh-app-env.sh', 'qa-slot.sh']) symlinkSync(join(ROOT, 'scripts', name), join(root, 'scripts', name))
  const mk = (file, body) => writeFileSync(file, '#!/usr/bin/env bash\n' + body, { mode: 0o755 })
  mk(join(root, 'scripts/bootstrap-box.sh'), 'exit 0\n')
  mk(join(bin, 'flock'), 'exit 0\n')
  mk(join(bin, 'date'), 'if [[ "$1" == -Is ]]; then echo 2026-12-09T12:00:00+00:00; else exec /bin/date "$@"; fi\n')
  if (process.platform === 'darwin') {
    mk(join(bin, 'rm'), 'if [[ "$1" == -rf && "$2" == --one-file-system ]]; then exec /bin/rm -rf -- "$3"; fi; exec /bin/rm "$@"\n')
  }
  const fakeApiKey = 'sk-supersecretkeyvalue999999999'
  const fakeToken = 'ghs_mintedappinstallationtoken999999'
  const mockGhToken = join(root, 'mock-ghtoken.py')
  writeFileSync(mockGhToken, `import sys\nopen(${JSON.stringify(calls)}, "a").write("ghtoken:" + sys.argv[2] + "\\n")\nprint(${JSON.stringify(fakeToken)})\n`)
  mk(join(bin, 'node'), `if [[ "$1" == -e ]]; then exec "${process.execPath}" "$@"; fi
echo "node:$*" >> "${calls}"
echo '{}'\n`)
  const meminfo = join(root, 'meminfo')
  writeFileSync(meminfo, 'MemTotal: 7870464 kB\nMemAvailable: 5177344 kB\nSwapTotal: 2034688 kB\nSwapFree: 2020352 kB\n')

  const r = spawnSync('bash', [join(ROOT, 'run-nightly.sh'), '--catch-up', '--repo', 'xindong/cindy-mivo-plugin'], {
    encoding: 'utf8',
    timeout: 20_000,
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: root,
      TMPDIR: root,
      QA_HOME: qa,
      PANOPTES_DIR: root,
      PANOPTES_MACHINE: 'cindy-cloud',
      PANOPTES_GHTOKEN: mockGhToken,
      PANOPTES_BOOTSTRAP: '0',
      PANOPTES_TMP_SWEEP: '0',
      PANOPTES_SEVERITY_PIN_CHECK: '0',
      PANOPTES_MEMINFO: meminfo,
      PANOPTES_FAKE_BJ_HOUR: '12',
      GITHUB_PRAISE_QA_APP_ID: PRAISE_QA_APP_ID,
      GITHUB_PRAISE_QA_APP_KEY: PEM,
      LITELLM_CINDY_BASE_URL: 'https://llm-api.cindy.com.cn/v1',
      QA_LLM_API_KEY: fakeApiKey,
      PYTHONDONTWRITEBYTECODE: '1',
    },
  })
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const callLog = readFileSync(calls, 'utf8')
  assert.match(callLog, /ghtoken:xindong\/cindy-mivo-plugin/)
  assert.match(callLog, /ghtoken:PraiseZhu\/pr-qa-agent-deploy/)
  assert.match(callLog, /node:--disable-warning=ExperimentalWarning src\/cli\.mjs catch-up .*--repo xindong\/cindy-mivo-plugin/)
  const controlLog = readFileSync(join(qa, 'argus-root/logs/control.log'), 'utf8')
  const combined = r.stdout + r.stderr + controlLog
  assert.ok(!combined.includes(fakeApiKey), 'API key leaked into output or control.log')
  assert.ok(!combined.includes(fakeToken), 'GitHub App token leaked into output or control.log')
  assert.ok(!combined.includes('BEGIN RSA PRIVATE KEY'), 'PEM key leaked into output or control.log')
})
