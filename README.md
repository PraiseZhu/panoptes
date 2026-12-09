# panoptes

**Mivo QA，Linux 版。** Argus 的继任者：`xindong/mivo-canvas-plugin` 的 PR 合并后立即（on-merge）在隔离沙盒里
真跑测试、三重确认失败归因、用 ming-qa 做白盒代码审查，产出机器可读的 JSON（`reports/merged/PR-N.json`）；
按天的发现运行用来补漏和覆盖开放 PR。日报按 `merged_at`（换算成上海时间）挑选 PR。

*Nightly QA for Mivo on Linux — the successor to [Argus](https://github.com/PraiseZhu/project-argus). For every PR merged or
active on a given Shanghai day it checks out the exact revision, runs the project's real test steps inside a bubblewrap
sandbox, triple-checks any failure (rerun → base → latest main), adds a ming-qa code review, and writes one JSON report.
By default it never writes to GitHub.*

> Panoptes was the hundred-eyed watchman; Argus was his other name.

## Provenance / 来源

| Part | Source |
|---|---|
| `argus/` | Vendored from [`PraiseZhu/project-argus`](https://github.com/PraiseZhu/project-argus) at **`ad4977e`** (`ad4977ed5aeb2649abc108111a2581fc391e42e8`), plus the Linux port (nightly CLI, bubblewrap sandbox, ming-qa integration, Playwright smoke). The first commit is the untouched snapshot, so `git diff HEAD~1 -- argus/` is exactly the port. |
| `ming-qa/` | Git submodule → [`mingdui/ming-qa`](https://github.com/mingdui/ming-qa) pinned at **`3ae36dd`**. |
| `run-nightly.sh`, `mini/`, `scripts/`, `llm-models.json` | Written for the Linux box deployment. |
| `pi/`, `docs/pi/` | The Pi line, imported 2026-10-24 as one snapshot from the box's `/workspace/pi-fallback` (history before that: the box's `~/.pi-fallback.git`). |

panoptes is **not** a fork and does not sync with project-argus. The Mac mini keeps running project-argus unchanged;
nothing here is pushed upstream.

## Layout

```
panoptes/
├── run-nightly.sh          entrypoint (cron / scheduler / on-merge trigger call this)
├── argus/                  QA engine (Node ≥ 24): src/, config/registry.json, config/profiles/, tests/
├── ming-qa/                submodule: code-review focus + `qa_agent.py assert-code-review` gate
├── mini/                   Mac mini side: cindy schedule that pulls the issue queue into lifeline
├── scripts/refresh-roster.py   rebuilds $QA_HOME/author-map.json (GitHub roster + Feishu open_ids)
├── scripts/send-feishu-dm.mjs  sends one Feishu DM (P0/P1 author notification), idempotent per dedupe key
├── report/                 daily report: send-feishu-report.mjs (sender), REPORT-STYLE.md, build-sample-*.mjs,
│                           allowed-chats.example.json ($QA_HOME/report/send-feishu-report.mjs is a symlink here)
├── llm-models.json         models available on the gateway (reference only)
├── pi/                     the Pi line (Praise's automation: PR bot, test-system self-repair, reports, box care) -- see pi/README.md
├── docs/pi/                Pi line run book and history
└── secrets.env.example
```

Code and data are separate. Everything the pipeline writes lives in **`$QA_HOME`** (default `$HOME/mivo-qa-cindy-mivo`, e.g. `/home/ubuntu/mivo-qa-cindy-mivo` on CindyCloud):

| `$QA_HOME/…` | What |
|---|---|
| `argus-root/` | `ARGUS_ROOT`: `app/` (sqlite ledger, evidence), `cache/` (git mirrors, npm/uv caches, run dirs), `logs/`, `nightly.lock` |
| `reports/YYYY-MM-DD.json`, `reports/merged/PR-N.json`, `reports/open/PR-N.json` | nightly, on-merge and open-PR (`--write-open`) reports |
| `cache/ms-playwright/` | Playwright browsers |
| `.venv/` | Python for ming-qa |
| `author-map.json` | roster output of `scripts/refresh-roster.py` (personal data, never committed) |
| `feishu-sent.json` | dedupe log of `scripts/send-feishu-dm.mjs` / `report/send-feishu-report.mjs` (`{ key: { open_id, sent_at, message_id } }`) |
| `report/allowed-chats.json` | group allow-list of the daily-report sender (real chat ids; never committed — format in `report/allowed-chats.example.json`) |
| `report/send-feishu-report.mjs` etc. | **symlinks** into `panoptes/report/` (the 09:04 daily job calls this exact path); generated `content-*.json` / `sample-*` stay here |
| `reports/catch-up/` | catch-up child reports, `run-<ts>.json` results, `state.json` attempt counters |

## Setup / 安装（CindyCloud）

目标主机为 **CindyCloud**（SSH 别名 `cindy-cloud`，账号 `ubuntu`，Ubuntu 24.04，2 vCPU / 7.5G RAM / 2G Swap），只测新仓 `xindong/cindy-mivo-plugin`；Pi 线（`pi/`）已随旧测试盒退役停止，未迁移到 CindyCloud。

```sh
git clone --recurse-submodules https://github.com/PraiseZhu/panoptes.git ~/panoptes
~/panoptes/scripts/bootstrap-box.sh --check          # 只读检查缺项（exit 0 全齐 / exit 2 有缺项）
~/panoptes/scripts/bootstrap-box.sh                  # 幂等补齐依赖与 cron 模板（仅部署期运行）
```

`scripts/bootstrap-box.sh`（所有目录与账号均可通过环境变量覆盖，默认在 `$HOME` 下）按需检查并安装：
- 系统包（passwordless sudo + apt）：`bubblewrap`、`jq`、`git`、`util-linux`、`python3`、`python3-venv`、`ca-certificates`、`curl`、`cron`，以及 Ubuntu 24.04 的 `/etc/apparmor.d/bwrap`（允许非特权 userns）和 GitHub CLI (`gh`)；
- `mise`（`$HOME/.local/bin/mise`）与新仓 `mise.toml` 锁定的 **Node 26.3.0**（`$MISE_DATA_DIR`，档案中 `MISE_AUTO_INSTALL=false`）；
- Argus 运行用 Node >= 24（直接复用主机已有 Node 24，缺失时才装 nvm）、`argus/node_modules`（`npm ci`）、Playwright Chromium 及系统库（`$QA_HOME/cache/ms-playwright`）、`/usr/local/bin/chromium` 包装器、ming-qa Python venv（`$QA_HOME/.venv`）；
- 三条定时任务（仅在规范检出目录 `$PANOPTES_CANONICAL_DIR` 下安装）：
  - **补漏（`/etc/cron.d/panoptes-catch-up` ← `scripts/catch-up.cron`）**：每小时 `:07` 检查 `xindong/cindy-mivo-plugin` 昨日与今日已合并 PR，缺失才测；与夜间共用 `$QA_HOME/argus-root/nightly.lock`，严格一次只跑一个测试。
  - **夜间（`/etc/cron.d/panoptes-nightly` ← `scripts/nightly.cron`）**：每天 **北京时间 02:15** 启动（通过 `TZ=Asia/Shanghai date +%H` 门控，不受主机时区/夏令时影响），**与白天/晚间的 `:99` 桌面手测（约 09:00–23:59 CST）完全错开**，并带 `--burst-cutoff 07:30`。
  - **自动更新（`/etc/cron.d/panoptes-autodeploy` ← `scripts/autodeploy.cron`）**：每 10 分钟调用 `scripts/auto-deploy.py`，仅在 `main` 有新提交、目标提交 CI 全绿且 `catch-up.lock` / `nightly.lock` 均空闲时 `ff-only` 更新，并用 Praise QA App 写入 `panoptes/deployed` 提交状态。

**CindyCloud（2 vCPU / 7.5G RAM / 2G Swap）内存闸门取值**（`PANOPTES_MACHINE=cindy-cloud`，也可按机器单独覆盖）：

| 参数 | CindyCloud 取值 | 说明 |
|---|---:|---|
| `PANOPTES_NORMAL_SHARDS` | `1` | 2 核单分片运行，严禁并发多测 |
| `PANOPTES_MIN_MEM_MB` | `2560` | 正常启动阈值（MiB，`MemAvailable`） |
| `PANOPTES_DEGRADED_MEM_MB` | `2048` | 最低启动底线（低于此值等待并退出 76） |
| `PANOPTES_MIN_SWAP_MB` | `512` | 最低可用 Swap（主机总 Swap 2 GiB） |
| `PANOPTES_ODD_MIN_MEM_MB` / `PANOPTES_ODD_MIN_SWAP_MB` | `2560` / `512` | 单数小时补漏快速跳过阈值 |
| `PANOPTES_QA_SLOTS` / `PANOPTES_ONMERGE_CONCURRENT` / `ARGUS_MAX_PARALLEL` | `1` / `0` / `1` | 一次只跑一个测试、单分片串行 |

**新仓画布单测与代码审查（PraiseZhu/panoptes#341，2026-12-09 在 CindyCloud 实测后定）**：
- **画布单测时限 40 分钟，不分片**：放开超时实测新仓 #75 合并提交的 `mise run test:canvas` 用时 24 分 42 秒（exit 0，1158 个测试文件，峰值内存 1.1 GB，只用满 1 个核）；原 25 分钟时限加上沙箱开销必然超时。单个 PR 白盒总耗时上限按 **60 分钟**看（画布单测一次通过时；失败时按原规则再重跑一次、跑一次合并前版本）。
- **没碰画布的 PR 不跑画布单测**：档案里画布单测的 `skipWhenOnlyChanged` 列了画布单测不导入、不读取的文件（画布模块以外的测试文件和 Markdown）；PR 的全部改动都在其中时（例如新仓 #84 只改 `modules/shared` 下一个测试文件）这一步记「不适用」（`skipped_steps`），不跑、不算部分验证。画布测试会读 `modules/canvas` 里的 `.md` 和仓库里的 schema、plugin、app 文件，这些不在清单里。
- **代码审查输出上限 64000**（`ARGUS_REVIEW_MAX_TOKENS` 可改）：白名单国产模型不接受推理强度参数，16000 的上限会被推理全部用完、正文为空；实测 #75 的审查 DeepSeek Flash 用了约 3 万 token。两个模型都没给结论时报告写「审查无结论」（`code_review.conclusion: "none"`），PR 最多判「部分验证」。

**密钥注入（绝不落明文文件）**：CindyCloud 上不创建 `secrets.env`，也不向 `.npmrc` 写明文令牌；定时任务均通过 `agent-secret run`（经 `m4-pro` 只读通道）将以下密钥直接注入进程环境变量：
- **GitHub App（Praise QA）**：`GITHUB_PRAISE_QA_APP_ID`、`GITHUB_PRAISE_QA_APP_KEY`（安装 `178486896` 覆盖 `xindong/*`，`164262283` 覆盖 `PraiseZhu/*`）。
- **模型网关与密钥**：地址用 `LITELLM_CINDY_BASE_URL`，密钥名用 `LITELLM_MIVO_CHANGELOG_API_KEY`（**与合并致谢共用 key**；cron 模板映射为通用环境变量 `QA_LLM_API_KEY` 供代码读取，代码层只认环境变量名）。因两边共用限额，测试严格保持单并发串行（一次只跑一个测试、不拉高并发），并保留现有每日模型调用配额机制（`--quota-pool production`）。
- **`@xindong` 私有包令牌**：`GITHUB_PACKAGES_READ_TOKEN`，**不注入外层定时任务或 PR 测试步骤**，仅在 `install`（`kind: "setup"`）步骤由 `argus` 调用 `agent-secret run GITHUB_PACKAGES_READ_TOKEN -- <安装依赖命令>` 注入；临时 `packages.npmrc` 只写环境变量占位符 `//npm.pkg.github.com/:_authToken=${GITHUB_PACKAGES_READ_TOKEN}`，不落地明文。

本地调试如需文件形式，可参考 [`secrets.env.example`](secrets.env.example)。

Environment overrides for `run-nightly.sh`:

| Var | Default |
|---|---|
| `QA_HOME` | `$HOME/mivo-qa-cindy-mivo` |
| `QA_SECRETS_FILE` | _(unset; env via `agent-secret run`, optional fallback `$HOME/.config/mivo-qa/secrets.env`)_ |
| `PANOPTES_DIR` | directory of `run-nightly.sh` (symlinks resolved) |
| `PANOPTES_MACHINE` | _(unset; `cindy-cloud` applies 2C/7.5G memory gate & whitelist defaults)_ |
| `ARGUS_MINGQA_DIR` | `$PANOPTES_DIR/ming-qa` |
| `ARGUS_PYTHON` | `$QA_HOME/.venv/bin/python` |
| `ARGUS_LLM_MODEL` | `deepseek/deepseek-flash:discount` |
| `ARGUS_REVIEW_MAX_TOKENS` | `64000` (code-review `max_completion_tokens`; other model calls keep 16000) |
| `PLAYWRIGHT_BROWSERS_PATH` | `$QA_HOME/cache/ms-playwright` |

## Usage / 用法

```
run-nightly.sh --catch-up [--wait-lock SECONDS] [--trigger catch-up|manual] [--create-issues]
run-nightly.sh [--trigger event|catch-up|manual] [--date YYYY-MM-DD] [--pr N ...] [--limit N] [--no-review] [--skip-step ID ...]
               [--out PATH] [--no-reuse] [--no-step-cache] [--wait-lock [SECONDS]] [--pr-timeout MIN] [--deadline HH:MM | --burst-cutoff [HH:MM]]
               [--write-merged | --no-write-merged] [--write-open] [--no-issues | --create-issues] [--quota-pool test|production] [--fresh-review]
```

| Flag | Meaning |
|---|---|
| `--catch-up` | Pure-script gap filler, safe to run from cron every few minutes (quiet and fast when there is nothing to do). Lists PRs merged yesterday + today (Shanghai) via `gh`, compares with `reports/merged/PR-N.json` (gap = missing / unfinished / `tested_sha` ≠ merge commit) and tests the gaps oldest-first with `--pr N --date <merge day> --write-merged --wait-lock S --no-issues --out reports/catch-up/PR-N.json`. A lock timeout (75) stops and retries next invocation; after **3** attempts a PR is given up and recorded in `system_health` (`reports/catch-up/run-*.json` and the next nightly report). One catch-up at a time (`catch-up.lock`). Exit `0` ok / nothing to do, `3` something still missing or given up. |
| `--trigger T` | Who started the run, recorded as **`run.trigger`**: `event` (on-merge trigger), `catch-up`, `manual`. Default `manual`; `--catch-up` defaults to `catch-up` and passes it to its children. |
| `--date D` | Asia/Shanghai day to report on. Default: yesterday in Shanghai; **with `--pr` the PR's merge time converted to a Shanghai date** (open PRs: `updated_at`; several PRs: the latest such day), recorded in `run.args.date_source`. |
| `--pr N` | Test only these PRs (repeatable). The report's `prs[]` contains **only** these PRs; discovery still runs and is recorded in `system_health.discovery` (other PRs of that day in `discovery.excluded_by_pr_filter`, not as `not-tested` entries). |
| `--limit N` | Test at most N discovered PRs. |
| `--no-review` | Skip the ming-qa LLM code review. |
| `--skip-step ID` | Skip one profile step (repeatable), e.g. a slow bench. |
| `--out PATH` | Write the report to PATH instead of `reports/D.json` (a daily-report filename is refused). |
| `--no-reuse` | Re-test merged PRs even if `reports/merged/PR-N.json` already covers the same merge commit. |
| `--no-step-cache` | Run every step even if a passing result for identical inputs is cached (see *Burst capacity*). |
| `--wait-lock [S]` | Queue behind a running instance for up to S seconds (default 14400) instead of exiting 75. |
| `--pr-timeout MIN` | Per-PR time budget (env `ARGUS_PR_TIMEOUT_MIN`). Every child process is capped by the remaining budget and no new step starts after it; the PR is reported `not-tested` (P2, `pr-timeout`). Default: no limit. |
| `--burst-cutoff [HH:MM]` | Overnight burst cutoff (default `08:30` Shanghai): like `--deadline`, but untested PRs get `not_tested_code: "burst-cutoff"` and are picked up later by the catch-up timer. See `docs/report-schema.md` › *Burst capacity* (unit sharding, step-result reuse). |
| `--deadline HH:MM` | Shanghai wall-clock deadline or ISO time (env `ARGUS_DEADLINE`). PRs not started by then → `not-tested` (P2, `deadline`); a running PR is stopped. |
| `--write-merged` / `--no-write-merged` | Also write each actually-tested merged PR to `reports/merged/PR-N.json` (on-merge format). Default on without `--pr`, off with `--pr`. |
| `--write-open` | Also write each **open** PR of the run to `reports/open/PR-N.json` (same per-PR format; untested ones too, with `not_tested_code` / reason). Default off. |
| `--quota-pool P` | Daily model-call quota pool, `production` or `test`. Default: `--trigger manual` → `test` (manual runs, drills, acceptance reruns never consume production quota), `event` / `catch-up` → `production`. Separate daily caps per kind: ai-test 50, ai-review 70, jev 150, pr-summary 40, ai-verify 40 (`ARGUS_QUOTA_<KIND>`, `ARGUS_QUOTA_TEST_<KIND>`, or `$ARGUS_ROOT/quota.json`). A hit cap → `status: "capped"` (额度用尽未补测), see `docs/report-schema.md` › *Model-call quotas*. |
| `--fresh-review` | Do not reuse a cached code-review verdict. By default a review of the same commit + diff + reviewer prompt/version + model is reused (`code_review.reused`, `reused_from`), so re-runs give the same review. If a cached verdict exists, `--fresh-review` only compares (`code_review.fresh_comparison`); the cache is not overwritten and the cached verdict stays authoritative. See `docs/report-schema.md` › *Code review reuse*. |
| `--no-issues` | Default. Accepted for explicitness. |
| `--create-issues` | Open issues — **only if `ARGUS_ALLOW_ISSUES=1` is also exported by the caller.** The secrets file cannot switch this on. |
| `-h`, `--help` | Print usage. |

Exit codes: `0` ok / degraded · `3` pipeline failed (see `system_health`) · `1` usage or config error · `75` another run is active.

**Temp files.** Each `run-nightly.sh` run uses its own `TMPDIR=/tmp/argus-run-XXXXXX`, removed on exit (trap); `npm test`
does the same with `/tmp/argus-testrun-XXXXXX` (`argus/run-tests.sh`). At every start (so also from the catch-up cron)
`scripts/sweep-tmp.sh` removes leftover `/tmp/argus-*` dirs that are older than 24 h (nothing inside modified for 24 h),
owned by the current user and not held by a live process (cwd / root / open fd); result lines in
`$ARGUS_ROOT/logs/tmp-sweep.log` (only when something was removed). `PANOPTES_TMP_SWEEP=0` disables it;
`scripts/sweep-tmp.sh --dry-run [--max-age-hours H]` previews.

**Catch-up timer.** `scripts/bootstrap-box.sh` installs `/etc/cron.d/panoptes-catch-up` (from
`scripts/catch-up.cron`; the box has no systemd, so it also installs and starts the `cron` daemon). Hourly at minute 7 the cron fires and
run-nightly.sh goes on only on even Beijing hours (PANOPTES_CATCHUP_GATE=even; odd hours log one line and exit 0); then it runs, without any model call:

```sh
ARGUS_ALLOW_ISSUES=1 run-nightly.sh --catch-up --trigger catch-up --create-issues --wait-lock 14400
```

With nothing missing it exits 0 in about a second (bootstrap self-check + one `gh pr list`) and writes nothing
(output: `$QA_HOME/argus-root/logs/catch-up-cron.log`). A box replacement wipes `/etc` and the daemon; the self-check
reports `catch-up-timer` / `cron-daemon` as missing and the next bootstrap (any `run-nightly.sh` call) reinstalls and
restarts them. `PANOPTES_CATCHUP_TIMER=0` opts out.

Discovery (all authors): PRs **merged** during the day, plus PRs **open** with activity during the day.

Typical calls:

```sh
run-nightly.sh --pr 893 --trigger event --wait-lock \
    --out "$QA_HOME/reports/merged/PR-893.json"                     # on-merge trigger (primary)
run-nightly.sh --date 2026-10-10 --deadline 08:45                   # day-level catch-up / open PRs
```

Combined day report from per-PR files (later `--from` wins for the same PR; `summary` recomputed, `system_health`
aggregated, see `docs/report-schema.md` › *Combined reports*):

```sh
cd argus && node src/cli.mjs assemble --date 2026-10-10 --out "$QA_HOME/reports/full-2026-10-10.json" \
    --from "$QA_HOME/reports/merged-batch-2026-10-10.json" --from "$QA_HOME/reports/merged/PR-897.json" \
    --from "$QA_HOME/reports/open/PR-878.json" --from "$QA_HOME/reports/open/PR-888.json" --from "$QA_HOME/reports/open/PR-731.json"
```

Nightly reuse: a merged PR whose `reports/merged/PR-N.json` has `tested_sha` = its merge commit (and a finished
verdict) is not re-tested; the entry is copied with `reused: true` and listed in `summary.reused_from_on_merge`.

## Per-PR pipeline / 单个 PR 的流程

1. Classify the change (docs-only PRs skip tests but still get the ming-qa code review on the merge commit,
   `coverage_gate: {status: "not-applicable"}`); Jev triage gives every one of the 29 QA dimensions an explicit
   applicable / not-applicable decision with a reason (`prs[].triage`; without a key or when Jev fails the note
   `维度适用性未判定（Jev 未配置）` / `…（Jev 分诊失败）` is added and failures go to `system_health`).
2. Fresh git worktree from a local bare mirror: merged → merge commit, open → `refs/pull/N/head`.
3. Run the profile steps (`argus/config/profiles/mivo-canvas-plugin.json`) inside the sandbox.
4. Triple-check failures: clean rerun → base revision → latest main (merged PRs). Status per failure:
   `introduced | pre-existing | flaky | fixed-later | unverified | timeout | setup-failed`.
5. ming-qa white-box review of the diff, validated by ming-qa's own `assert-code-review` gate.
6. Plain-language PR summary.

Dimensions: **white-box** (unit tests, `tsc -b`, eslint, guards, `verify:design`, internal/endpoint literal guards,
gitleaks secret scan, code review) · **gray-box** (API tests, real-server probe, plugin build, web build
`npm run build`, plugin dist scans host-locale / vendor-split, perf bench) · **black-box** (Mivo CDP browser journey,
legacy-data migration + IndexedDB recovery journey, Playwright smoke of the built plugin).

Target-CI parity (commands taken verbatim from `xindong/mivo-canvas-plugin` `.github/workflows/ci.yml` and
`package.json`):

| Step | Command | Kind → introduced failure |
|---|---|---|
| `web-build` | `npm run build` (`tsc -b && vite build`); only applies when the revision has `index.html` — the web entry was retired and the target CI no longer runs it, so current revisions list it in `skipped_steps` as not applicable | product → P1 (merged or open; `p0_candidate` when merged) |
| `design` | `npm run verify:design` with `MIVO_GUARD_BASE_SHA=<base_sha>`, `MIVO_LITERAL_RATCHET_ENFORCE=1` | quality → P2 |
| `internal-literals` | `node scripts/ci/check-internal-literals.mjs` | quality → P2 |
| `endpoint-literals` | `node scripts/ci/check-endpoint-literals.mjs` | quality → P2 |
| `host-locale` | `node cindyplugin/check-host-locale.mjs cindyplugin/dist` (builds dist if missing; not applicable to revisions without the script) | quality → P2 |
| `vendor-split` | `node cindyplugin/check-vendor-split.mjs cindyplugin/dist` (builds dist if missing; not applicable to revisions without the script) | quality → P2 |
| `secret-scan` | `gitleaks detect --source . [--config .gitleaks.toml] --log-opts "<base_sha>..HEAD" --no-banner --redact=100` (binary: `ARGUS_GITLEAKS_BIN`, `/usr/local/bin/gitleaks`, `/workspace/_tools/gitleaks` or PATH; missing → unavailable) | product → P1 (merged or open; `p0_candidate` when merged); no latest-main recheck (a leaked secret stays in history) |

Diff-scoped checks (`design`, `secret-scan`) get the PR's `base_sha` as `${DIFF_BASE_SHA}` in every run (first,
rerun, base, latest).

API probe (`api-probe`): every route under `server/routes` — status codes, error codes for bad input, idempotency
(repeat + same result) where applicable. Signed-in probes (projects / canvas / nodes / attach-detach / user-state)
use a **locally signed Cindy JWT**: when the revision exports the test seam `setCindyJwksLoader`
(`server/lib/assetAuth.ts`), the probe generates a throw-away RSA key, starts the server through
`probe-local-auth-server.mjs` with that public JWKS, and signs tokens for two local users
(issuer `https://auth.cindy.com.cn`, audience `argus-qa:mivo-canvas`). Assets are also probed through the host
exchange with a freshly generated `MIVO_CINDY_EXCHANGE_SECRET`. No production account is ever used. Fallback for
revisions without the seam: `MIVO_QA_TEST_TOKEN`, or `MIVO_QA_TEST_USER` + `MIVO_QA_TEST_PASSWORD` +
`MIVO_QA_TEST_TOKEN_URL` from `secrets.env`; with neither, signed-in probes are listed in `skipped_steps` with reason
`no test account` — never counted as passed.

Severity (since 2026-10-23): **one standard for local, pre-merge and post-merge** — the reviewer's unified severity,
PraiseZhu/Review-PR `mivo/config/severity.md`, pinned by sha256 in `argus/config/severity.lock.json` (read-only copy
`argus/config/severity.md`; `scripts/check-severity-pin.mjs` compares with Review-PR main once a day and only alerts).
panoptes writes no P0–P3 definitions of its own; the code-review prompt embeds the standard verbatim. In short: an
introduced product-check failure is **P1** (merged or not; P0 only when a human / ruling confirms the severity.md P0
definition, `p0_candidate` marks merged ones still failing on main) · introduced quality-guard failure **P2** ·
pre-existing / fixed-later **P3** (reminder only) · code review: CONFIRMED findings with trigger / behavior / impact /
evidence, AI-only P0 capped at P1, **AI-only P1 only after a repo-wide verification session confirms it** · new-code
coverage below 90 is information, a P2 only when the PR itself states a coverage target and misses it. Anything not
proven — PLAUSIBLE review findings, unconfirmed AI P1s, `unverified` / `setup-failed` / `timeout` / `flaky` checks, AI-test
leads, own-tests not run, QA errors — goes to **`prs[].pending_verification[]` (待核实, QA 自查)**: no P level, never
@'d, DM'd, opened as a handoff issue or counted as overdue. Details: `docs/report-schema.md` › *Unified severity*.

## Sandbox / 沙盒: bubblewrap

Every install / test command runs as
`bwrap --tmpfs / --ro-bind <每个宿主根条目> … --remount-ro / --tmpfs /home --tmpfs /root --tmpfs /workspace --tmpfs /tmp … --bind <run dir> --bind <argus cache>`:

- root filesystem read-only; `/home`, `/root`, `/workspace`, `/tmp`, `/mnt`, `/media`, `/srv` replaced by empty tmpfs —
  tests can't see `gh` credentials, `secrets.env`, SSH keys or other agents' files;
- only the run dir, the Argus cache and a per-run tmp are writable; Node, Playwright browsers and `argus/node_modules`
  are re-mounted read-only;
- new pid / ipc / uts (+ cgroup) namespaces, `--die-with-parent`, `--new-session`; minimal env with no tokens;
- network is not restricted (`npm ci` needs it).

No bwrap → the run refuses to test. `ARGUS_ALLOW_UNSANDBOXED=1` falls back to "minimal env + private HOME/TMPDIR"
and `system_health` flags it.

## Issues / 提 issue 规则

Off unless `--create-issues` **and** `ARGUS_ALLOW_ISSUES=1`. When on:

- **Target:** only the private repo **`PraiseZhu/pr-qa-agent-deploy`** — never the repo under test.
  Labels `qa-auto` + `cindy-dispatch`.
- **PR findings:** only **P0/P1** findings **backed by a failing check** (`source: "check"`) on PRs **authored by
  PraiseZhu**. Findings that come only from the LLM code review **never** become issues, at any severity — they stay in
  the report. Skipped candidates are listed with a reason.
- **system_health:** QA tool failures, environment problems and LLM errors become issues (any author), aggregated into
  **one** issue per run with a list and a ```` ```json mivo-qa-health ```` block — only for problems still present
  after the run's self-repair (bootstrap retry); self-repaired / `transient` ones stay in the report only. An open
  system_health issue gets a comment instead of a new issue.
- **Dedup and recurrence** (as in argus's publisher): dedup by the body marker `<!-- mivo-qa-fingerprint: mq1-… -->`
  over `qa-auto` issues, open and closed. Open issue with the same fingerprint → comment with the new evidence (once
  per run × PR); closed as fixed → reopen + comment; closed as won't-fix (`state_reason: not_planned` or a `wontfix`
  label) → stay silent; none → create. Code-review fingerprints include a hash of the normalized finding title.
- Finding bodies include a ```` ```json mivo-qa-finding ```` block (`schema: mivo-qa-finding/v1`) that
  [`mini/check-queue.sh`](mini/README.md) turns into a lifeline observation on the Mac mini.

## Feishu DMs / 飞书私信: `scripts/send-feishu-dm.mjs`

Sends one plain-text DM from the Mivo Feishu bot, used for P0/P1 author notifications. It does not decide *whether*
to notify — the caller does; it only sends safely and once.

```sh
node scripts/send-feishu-dm.mjs --open-id ou_xxx --text-file msg.txt [--dedupe-key KEY] [--allow-owner]
node scripts/send-feishu-dm.mjs --help
```

- **Credentials:** `MIVO_FEISHU_APP_ID` / `MIVO_FEISHU_APP_SECRET` from the environment (preferred, via `agent-secret run`),
  else from `$QA_SECRETS_FILE` (default `$HOME/.config/mivo-qa/secrets.env`). Never printed or logged.
- **Guardrails:** the open_id must be in `$QA_HOME/author-map.json` (`mivo_authors` or `roster`); entries with
  `notify_via_feishu: false` are refused unless `--allow-owner`.
- **Idempotency:** with `--dedupe-key`, a key already in `$QA_HOME/feishu-sent.json` is skipped (`skipped: true`);
  the key is recorded after a successful send. The key's sha256 is also passed as Feishu's request `uuid`, so a retry
  within an hour is deduplicated server-side even if the local log write failed. An empty `--dedupe-key` value means
  no dedupe (original behaviour) and the result JSON carries a `warning`.
- **Paths:** `QA_HOME` (legacy `MIVO_QA_ROOT`), or per file `MIVO_QA_AUTHOR_MAP`, `MIVO_QA_FEISHU_SENT`.
- **Output:** one JSON object on stdout (`ok`, `message_id` | `skipped` | `error`/`stage`/`code`/`msg`).
  Exit `0` sent or skipped · `1` Feishu/API/network error · `2` usage/config error · `3` recipient refused.

## Coverage gate / 覆盖率门禁 (white-box)

A dedicated coverage run (`cov`: own checkout of the tested revision, unit step only, in parallel with the first
verdict run) adds `vitest --coverage` (v8, JSON reports). Verdict runs never carry coverage — v8 instrumentation makes
a few Mivo tests fail — and the coverage run's own pass/fail never affects the verdict. **Only new-code coverage is
gated (90)**; repo-wide lines / branches / functions are recorded as baseline trend data (`coverage_gate.baseline`,
reference lines 80 / 70 / 80) and never produce a finding. New code = added/modified lines of
`git diff base_sha..tested_sha` in non-test JS/TS sources, intersected with v8 statement lines (a changed line inside a multi-line statement or branch range counts as the innermost one); files no test loads
count as uncovered. New code < 90% is recorded as information (`status: fail` against the reference line) and is **not a
finding** since 2026-10-23; only a coverage target the PR states itself (PR body or `docs/pr/<N>/qa.md`) that is missed is
one P2 (`source: "stated-acceptance"`, `coverage_gate.stated_target`). Result in
`prs[].coverage_gate`. `ARGUS_COVERAGE=0` turns it off.

## Report / 报告格式

**Produced reports are never rewritten.** Re-classification = a re-run; when a run writes to an existing report path
the old file is moved to `history/<name>.vN.json` in the same directory (e.g. `reports/merged/history/PR-902.v1.json`)
and the new one records `previous_version: "history/PR-902.v1.json"`. Readers read only `reports/merged/PR-<digits>.json`.
Do not patch reports with ad-hoc scripts; `store-merged` / `normalize` re-store through the same writer.

Full field reference (for the daily-report agent): **[`docs/report-schema.md`](docs/report-schema.md)** (copied to
`$QA_HOME/reports/SCHEMA.md`). Key points: every `prs[]` entry has `tested_at` (ISO 8601, `+08:00`); discovered
but untested PRs stay in `prs[]` as `verdict: "not-tested"`; `qa-error` is P2; tests and code review use the same
commit (`tested_sha` = `reviewed_sha`); `system_health.heartbeat` and `system_health.complete`.

`$QA_HOME/reports/YYYY-MM-DD.json`:

```
{ schema_version, tool, date, timezone, repo, generated_at,
  run: { id, started_at, finished_at, started_at_shanghai, finished_at_shanghai, duration_s, args,
         argus_commit, ming_qa_commit, llm_model, evidence_root },
  dimensions, severity_scale,
  summary: { pr_count, prs_by_severity, findings_by_severity, findings_total, reused_from_on_merge,
             tested_count, not_tested[], qa_errors[] },
  prs: [ { number, title, author, url, state, draft, discovery_reason, tested_sha, base_sha,
           reviewed_sha, review_base_sha, sha_consistent, test_started_at, tested_at,
           risk_class, severity, verdict, outcome, outcome_reason, not_tested_code?, not_tested_reason?,
           reused?, reused_from?,
           checks: [ { id, name, dimension, qa_dimensions, status, duration_ms, … } ],
           failed_checks: [ { check_id, dimension, test, status, severity, attribution,
                              fingerprint, pr_fingerprint, evidence{ log_tail, rerun, base_run, … } } ],
           code_review: { status, gate, summary, findings_count, file },
           findings: [ … each with source, dimension, severity, fingerprint, evidence ],
           ai_summary, coverage, coverage_gate, evidence_dir } ],
  issues: { enabled, repo, labels, policy, results? }, merged_reports: [ { pr, file } ],
  system_health: { status: ok|degraded|failed, qa_tool_failures[], env_problems[], llm_errors[],
                   environment{…}, discovery{…}, notes[], heartbeat{…}, complete, all_discovered_tested } }
```

`fingerprint` (`mq1-…`) ignores PR number, SHA, durations, temp paths and line numbers, so it deduplicates across
PRs and nights; `pr_fingerprint` adds `-pr<N>`. `run.argus_commit` is the panoptes commit. Full logs for every run
(first / rerun / base / latest) are kept under each PR's `evidence_dir`.

## Development

```sh
cd argus && npm test        # node --test tests/*.test.mjs
```

CI (`.github/workflows/ci.yml`, push/PR to `main`, no secrets): `bash -n` + shellcheck on `run-nightly.sh` and
`mini/check-queue.sh`, `node --check scripts/*.mjs`, `py_compile scripts/*.py`, and `npm ci && npm test` in `argus/`
on Node 24. If the runner can't run bubblewrap, the tests run with `ARGUS_SANDBOX=none ARGUS_ALLOW_UNSANDBOXED=1`
(the bwrap isolation test then skips itself).

More detail on the port: [`argus/README-linux.md`](argus/README-linux.md). Original Argus docs: [`argus/README.md`](argus/README.md).
