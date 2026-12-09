# Pi 线（pi/）

> **2026-12-09 停用说明**：Pi 线（PR 机器人、自修复、日报、外发通知等 `pi/` 作业）随旧测试盒退役已停，未迁移到 CindyCloud。本目录仅保留代码与历史参考；CindyCloud 上的合并后测试、夜间测试与自动更新见根目录 [README.md](../README.md)（其中 `pi/bin/deploy_status.py` 与 `pi/bin/ghtoken.py` 仍被部署状态查询与自动更新复用）。

Praise 的自动化全家：修 PR bot、测试系统自修、日报 / 跟进 / 外发、本机看护。原来在 `/workspace/pi-fallback`，10-24 并入 panoptes（Praise 定：不新建仓库）。
详细的运行说明、历史和规则在 `docs/pi/README.md`；修 PR bot 的岗位说明在 `/workspace/fleet-standards/Praise-PR.md`。

## 三类存放位置（历史架构参考）

| 类别 | 位置 | 备份 | 清理 |
|---|---|---|---|
| 代码 | `$PANOPTES_DIR/pi`（部署签出；开发在 worktree，走 PR） | GitHub + 每日 bundle | 不清 |
| 要留的数据 | `/workspace/mivo-qa/pi/`：`out/`（各作业的状态、台账、日志）、`takeover/`（接管标记）、`outbound-enabled`、`outbound-disabled-types` | 每小时备份 | 按 `conf/janitor.json` |
| 用完就扔 | `/workspace/pi-work/`：`clones/ wt/ cache/ tmp/ .trash/ locks/` | 不备份 | 秒清 |

代码里只用 `bin/lib.py` 的三个常量：`PI_CODE`（本目录）、`PI_STATE`（默认 `/workspace/mivo-qa/pi`，环境变量可覆盖）、`PI_WORK`（默认 `/workspace/pi-work`）。
`BASE` 是历史名字，等于 `PI_STATE`。shell 脚本同理：`run.sh` 的 `CODE` / `BASE`。

## bot 的工作目录和自动清理（10-24）

bot 建的、用完就扔的东西只放在 `/workspace/pi-work/`（`bin/workroot.py` 定布局）：

| 目录 | 放什么 |
|---|---|
| `clones/mivo`、`clones/panoptes` | bot 自己的 clone（只 fetch；推送走 outbound 自己的临时 clone）。人用的 `/workspace/mivo-canvas-plugin`、`/workspace/praise-pr` 不再被 bot 碰 |
| `wt/mivo/pi-wt-<N>-<fp8>`、`wt/mivo/pi-wt-rev-<N>` | prfix 的修复 / revise 工作树；`wt/mivo-dry/` 是 dry-run 的 |
| `wt/panoptes/pi-infra-<sig8>` | infrafix 的工作树 |
| `wt/opsfix/wt-<sha12>` | opsfix 复测的工作树；依赖在 `cache/nm/<lock 哈希>/`，工作树里只放一个软链接 |
| `tmp/` | 临时目录（outbound 的临时 clone 等） |
| `.trash/` | 回收站：删工作树 = 改名进来（瞬间），后台低优先级 `rm -rf` |
| `locks/` | `mivo.repo.lock` / `panoptes.repo.lock`（clone 的 fetch、建删工作树、删分支都要拿）、`janitor.lock` |

**身份标记**：每个 bot 工作树里有 `.pi-owned.json`（谁建的、哪一单、进程号和启动时间、单子锁、分支）。clone 的 `info/exclude` 让 git 看不见它，
不会被当成修复的一部分提交。**清理只认这个标记**，不靠目录名猜；没有标记的目录永远不删，只报告。

**谁来清**：
- 作业自己：一单结束（失败 / 中断；`enforce` 打开后成功的也算）就把工作树改名进回收站，再 `git worktree prune`、删本地分支——不到 1 秒。
- `janitor`（每 10 分钟；prwatch 看到 bot 的草稿 PR 合并 / 关闭时也会立刻叫它一次）：对账。规则：
  - 带标记、进程已不在（进程号 + 启动时间都对上才算「还在」）、单子锁空闲、单子不在 running 的工作树 → 有没提交的改动先留底
    `out/janitor/salvage/`（≤ 2MB）→ 回收；整个判断在 clone 的 repo 锁里再做一遍。
  - bot clone 里没有工作树在用的 bot 分支（`fix/qa-<N>-<fp8>`、`fix/infra-<sig8>`）→ 删；infrafix 的分支在它的 PR 还在路上时保留。
  - 已关闭的 bot PR 的远程分支（panoptes `fix/infra-*`；mivo 只删**关闭未合并**的 `qa-fix/*`，合并的 GitHub 自己删）：PR 正文必须带 bot 的标记，
    远程分支的最新提交必须等于 PR 的 head 或已在 main 里；gh 出错、分支被推进过 → 保留并写原因。
  - `tmp/*`：超过 6 小时、没有进程在用 → 删；依赖缓存只留最新 2 份和正在被链接的。
  - 测试证据 `argus-root/app/evidence/nightly/<日期>`：留 7 天、总量上限 3G（先删最老的，最新 2 天永远不删）；`cache/step-results`：留 14 天。每小时一次。
  - 剩余空间低于 15G：加紧模式（回收站立即清、缓存只留 1 份、证据上限减半），看门狗私信。
- 硬边界：删之前把路径解析成真实路径，必须在 `/workspace/pi-work/` 或上面两个数据目录里；软链接不跟随；人建的工作树和分支、
  产品仓签出、`$PANOPTES_DIR` 部署签出、`~/.claude`、`~/.config` 一律不碰。

**开关**：`conf/janitor.json` 的 `"enforce"`。`false` = 演练：每个决定都写进 `out/janitor/last.json` 和 `out/logs/janitor-<日期>.log`，
什么都不删（例外：回收站里本来就是作业扔掉的东西，照清）。上线先演练 24 小时，看过日志没有误删再改成 `true`（走 PR）。
手动：`bin/janitor.py status`、`bin/janitor.py run --dry-run`、`bin/janitor.py reap <wt/下的路径>`。

**看门狗**（只告警）：janitor 40 分钟没成功跑 / 连续 3 次失败；剩余空间低于 15G；有没标记的目录；回收站 1 小时清不掉；
`enforce` 后用完的目录 4 小时还在；一个工作目录被占 4 小时以上。

## 怎么改

- **只走 PR**（PraiseZhu/panoptes）。合并后由 `opsdeploy`（每 10 分钟）/ `opsenv`（每小时）按原有保护条件快进部署，下一轮 cron 就用上新代码。
- 提交前跑 `bash pi/bin/selftest.sh`（CI 也跑同一个）：全部 .py 能编译、.sh 能解析、`pi/test/test_*.py` 全过；测试在 `env -i` 白名单环境里跑，看不到真密钥。
- 在 Mac 上本地跑 Pi 和 Argus 测试用 `scripts/dev/local-test.sh`：Mac 环境本来就跑不过的已知失败和新失败自动分开，见 `docs/dev/local-test-on-mac.md`。
- **infrafix 不按用例堆 PR**（10-30：一个沙箱缺陷打挂 30 条用例，开出 17 个互相冲突的 PR）：`check` 类故障按「stage + 测试目录」成族，同族有单在路上（或 7 天内停下等人）时其余用例不开单；全局 open infra PR 到 `INFRA_OPEN_PR_CAP`（3）就停开新单。`--sig` 人工指定不受限。这类 PR 不自动合并，等合并的工单走 watchdog 的 `infra:awaiting-merge` 和 Jasper 09:00 简报（私信静音期间这是唯一出口）。
- **infrafix / opsfix 不许改 `pi/`**（bot 不改自己）：infrafix 提交前检查，改到 `pi/` 就放弃这一单；外发合并前按 PR 真实 diff 再查一次；CI 对 `fix/infra-*` 分支的 PR 也会拦。三道都把「挪走」算成「从原处删掉 + 在新处加上」，挪出 `pi/` 也拦得住；中文等非 ASCII 文件名照样认得。
- 定时表源文件是 `cron/pi-line.cron`，装到 `/etc/cron.d/pi-fallback`（`sudo install -o root -g root -m 644 cron/pi-line.cron /etc/cron.d/pi-fallback`）。
- Grok 线开修复 PR：`bin/grokline.py pr-meta --key QA:FP --wd <产品仓修复后的 checkout> [--base <源 PR 的 base 分支>]`。返回的 `pr_body_block` 已含 prfix 同款 `mivo-platform-evidence` 块（platform_eval/platform_for，merge-base 取源 PR 的 baseRefName），原样贴进 PR 正文；**不要手写 mivo-platform-evidence**（#1701 手写 not-applicable 被 pr-format-gate 拒）。status=error 时不开 PR。
- 开关（值不变，只换了位置）：`/workspace/fleet-mode`；`$PI_STATE/outbound-enabled`；`$PI_STATE/outbound-disabled-types`；`$PI_STATE/takeover/<作业>`。切换用 `bin/switch.sh pi|grok [--with-outbound] [--dry-run]`。
- **排空开关**（11-16，#303）：`$PI_STATE/panoptes-drain`（机器上是 `/workspace/mivo-qa/pi/panoptes-drain`）。`touch` 打开，`rm` 关闭。打开期间：
  - `bin/run.sh` 只放行部署、看门狗和机器维护作业（名单是 `lib.DRAIN_EXEMPT`：opsdeploy、opsenv、watchdog、boxhealth、boxcheck、cindy、janitor、memguard、credcheck、stdcheck），其余作业在作业日志里记一行「排空中，跳过」后退出 0。
  - `run-nightly.sh` 不启动任何测试（nightly、合并即测、手动、补测），输出一行 `[drain] … 排空中，跳过` 后退出 0。正在跑的补测派出的下一个子任务退出 76，补测马上停下、不扣这个 PR 的重试次数。开关打开前已经启动的测试（包括正在排队等槽位的）照常跑完。
  - 已经在跑的作业不受影响，跑完为止。开关开着超过 2 小时，看门狗告警一次。用法见 `docs/ops/qa-fleet-rollout.md`「立即部署」。
- **部署状态**（11-16，#303）：每次部署成功后，`bin/deploy_status.py` 在被部署的提交上写一条 commit status（context `panoptes/deployed`，描述是主机名和北京时间），用 Praise QA App 的令牌。不登录机器也能查当前部署版本：`python3 pi/bin/deploy_status.py show`。拿不到 App 令牌或 GitHub 请求失败时部署照常，`out/ops/env-<日>.md` 记一行「部署状态未发布：<原因码>」。

## 作业清单

| 作业 | 干什么 | 什么时候（cron；`@HH` = 北京时间小时） | 类别 |
|---|---|---|---|
| `mergewatch` | 合并即测：PR 一合并，1 分钟内触发测试 | * * * * * | PR bot |
| `prwatch` | 修 PR 的接单哨兵：盯你自己 PR 上测出的新问题、派修 PR bot 去修 | * * * * * | PR bot |
| `watchdog` | 看门狗：每 5 分钟检查各个自动化有没有停摆 | */5 * * * * | 本机看护 |
| `merger` | 自动合并：判断哪些 PR 可以合并并合并 | 13,43 * * * * | 对外发送 |
| `opsenv` | 测试系统自检和自动部署：每小时检查测试系统环境，把 panoptes 的新代码部署上线 | 25 * * * * | 修测试系统 |
| `opsdeploy` | 测试系统自动上线：每 10 分钟看测试系统有没有新合并的代码，空闲时就部署上线 | 3-59/10 * * * * | 修测试系统 |
| `janitor` | 自动清理：bot 用完的工作目录、临时文件、旧缓存、过期测试证据，以及已关闭 bot PR 的远程分支（见下节） | 7-59/10 * * * * | 本机看护 |
| `boxcheck` | 机器巡检：每小时只读检查机器状态 | 45 * * * * | 本机看护 |
| `handoff` | 交接仓回执扫描：扫严健、钟行天交接仓里作者的回复 | 5 * * * * @00；20 * * * * @06,15；35 * * * * @18 | PR bot |
| `daily` | QA 日报：每天 7:35 出昨天合并 PR 的测试日报，写完立即调 outbound 只发日报自己的 key（8:35 重试，台账去重） | 35 * * * * @07,08 | 项目管理/日报 |
| `jasper` | 每日简报：每天 9:05 整理给你的工作简报 | 5 * * * * @09 | 知识/文风 |
| `prretro` | 修 PR 复盘：每天 9:45 复盘修 PR bot 前一天的工作 | 45 * * * * @09 | PR bot |
| `pmnudge` | 白天催办：北京 09–22 点每小时看修复 PR；所有 Praise PR 的 PR 超过 1h 无进展（commit/CI/评论）就催 | 5 * * * * @09..22 每小时 | 项目管理/日报 |
| `opsreview` | 运维复盘：每天 11:15 复盘测试系统前一天的表现 | 15 * * * * @11 | 修测试系统 |
| `pm` | 测试项目经理核对：每天 10:35 核对 QA 的各项目标 | 35 * * * * @10 | 项目管理/日报 |
| `p2` | P2 裁决提议：每天两次给 P2 问题提裁决建议 | 20 * * * * @12,18 | 项目管理/日报 |
| `compare` | Pi 线和 Grok 线对比：每天对比两条线的产出 | 50 * * * * @12 | 知识/文风 |
| `prfix` | 修 PR bot：给你自己 PR 上测出的问题写复现测试、开修复 PR | 20 * * * * @14 | PR bot |
| `ledger` | 问题台账：每晚 23:40 重建所有问题的跟踪台账 | 40 * * * * @23 | 项目管理/日报 |
| `followup` | 作者跟进提醒：提醒作者处理问题、感谢已经回复的作者 | 27 * * * * @06,15 | PR bot |
| `cindy` | Cindy 保活：每 5 分钟检查 Cindy 还活着，挂了自动拉起 | */5 * * * * | 本机看护 |
| `boxhealth` | 机器体检：每小时看内存、进程、磁盘，能修的自动修；按「超过 7 天自动删」真删 npm / pip / apt 缓存、/tmp 里 7 天没动又没人用的东西、日志目录（测试日志、Pi 线日志、box-ops 轮转文件、备份检查日志）里超过 7 天的日志（按文件名里的日期，没有日期看修改时间；删日志只有它一家），超过 200MB 的日志截到最后 20MB | 17 * * * *；47 * * * * catchup 补跑（本小时已跑就记 skip 跳过） | 本机看护 |
| `roster` | roster | 23 * * * * @08 | 项目管理/日报 |
| `dailyretro` | 日报复盘：每天 9:56 复盘日报 | 56 * * * * @09 | 项目管理/日报 |
| `outbound` | 消息外发：把各个机器人要发的私信、群消息和 GitHub 操作真正发出去 | */10 * * * * | 对外发送 |
| `credcheck` | 凭证检查：每天 7 点检查各种 token 还有没有效 | 1 * * * * @07 | 本机看护 |
| `opsfix` | 修复复测：修复 PR 合并后用原来的用例重测 | 30 * * * * @09,12,16,20 retest --execute | 修测试系统 |

**目标仓 CI 规则简报**：`conf/ci-rules/<仓库名>.md`（现有 `mivo-canvas-plugin.md`、`cindy.md`）。prfix 每一轮发给模型的提示词（repro、fix、推送前检查返工、docs、CI 红后的 revise、合 main 解冲突）都在 `[step …]` 后先带上目标仓的这份简报；文件缺了照常跑，日志记一行`ci rules brief missing`。每份 60 行以内，文件头注释写了来源文件（目标仓的 workflow / pre-push / PR 模板，以及 Mac mini 盯梢的分诊表 `PraiseZhu/vigil` `watchers/*/bin/*-ci-triage.mjs`），目标仓规则变了照着同步；注释不进提示词。

公共模块（不单独跑）：`lib`、`jsonrec`、`gate_diff`、`gate_port`、`praise_notice`、`finding_policy`、`dm_compat`、`infra_outbound`、`run.sh`、`switch.sh`、`selftest.sh`、`pi-noskills.sh`、`pstack_sync.py`。

## gh wrapper 安装（gh-praise-qa，11-04）

由电脑运维在安装 wrapper 时执行（本仓库的 PR 和 bot 都不执行）：
1. 把 `pi/bin/gh_wrapper.py` 装成 PATH 上排在真 gh 前面的 `gh`（文件名或软链目标用 `gh-praise-qa` / `gh_wrapper.py`，见 `lib.WRAPPER_NAMES`）。
2. **必须执行** `git config --global credential.useHttpPath true`。不执行的话，git 的 credential 请求里不带 `path=`，`credential_repo()` 认不出仓库，`gh auth git-credential get` 就永远走不到 App token，只会退回本机登录。
3. 不在 CALLER_ALLOWLIST 里的调用方，`auth git-credential store` / `erase` 直接 exit 0，不输出、什么也不做（这是 git push 之后自己的记账）；op 缺失或不认识的 exit 4。

重装或重置后恢复（11-10）：`pi/restore/gh-wrapper/install.sh`（幂等：原生 gh 留在 /usr/bin/gh，/usr/local/bin/gh 软链到 gh_wrapper.py，配好上面第 2 条和 credential helper；9 个 gh-app-*-enabled 开关只检查，缺了打 NEED，不创建），再跑 `pi/restore/gh-wrapper/verify.sh`（wrapper 软链、`gh api user`=praise-qa[bot]、credential username=x-access-token，任一不过退出 1）。

## 调用 Pi：全机器人并行派任务（10-27）

任何 bot 随时都能派一个或多个 Pi 任务，入口 `bin/pi-dispatch`（`pi_dispatch.py`）。每个任务是单独的后台进程，走 `lib.pi`（沙箱、环境白名单、按档位选模型），带 pstack。
**内存门**：每启动一个之前都等 `prwatch.headroom_mb()` ≥ `ADMIT_FREE_MB` + 这个任务的峰值（自由任务按 `PI_DISPATCH_PEAK_MB`，默认 1536；工单按学到的修复峰值）；prwatch 派修复时也把这些任务算进去。不设固定上限。`--max-wait`（默认 7200 秒）内一直没放行的就不启动，返回码 3。

```bash
P=$PANOPTES_DIR/pi/bin/pi-dispatch
$P --caller <你的bot名> --prompt "任务说明" --repo /workspace/<仓库> [--ref origin/main] [--tier work]   # 新工作树 + 新分支 dispatch/<caller>-<id>
$P --caller <你的bot名> --prompt "只读问题" --cwd /workspace/<目录> --tier quick                        # 只读，不建工作树
$P --caller <你的bot名> --tasks tasks.jsonl   # 每行 {"prompt","cwd"|"repo","ref","name","tier","write","web","timeout"}，多个并行
$P --caller praise-pr qa:1188 qa:1190:abcd1234 revise:1257                                            # 工单模式：转给 run.sh prfix
$P --status [--caller <名>]
```

结果：`$PI_STATE/out/dispatch/<caller>/<id>.json`（status、text、cwd、branch）；日志 `out/logs/pi-dispatch-<caller>-<日期>.log`、每个任务 `out/logs/pi-dispatch/<caller>-<id>.log`。
工作树在 `/workspace/pi-work/wt/dispatch/` 下，带 `.pi-owned.json`，任务结束后由 janitor 回收；要留的改动让模型提交到它的分支上（分支在原仓库里）。

**pstack**：Pi 线每次调用都加载 pstack（poteto 的技能包，来源 github.com/cursor/plugins 的 `pstack/skills`）。`bin/pstack_sync.py [--ref <提交>]` 把它装到 `~/.pi/agent/skills/pstack`（Pi 的全局技能目录，手动跑 `pi` 也能看到），
原版留在 `~/.pi/vendor/cursor-plugins`；装的那份只去掉 frontmatter 里的 `disable-model-invocation: true`（不然 Pi 不把技能列给模型）。`bin/pi-noskills.sh` 用 `--no-skills --skill <pstack>`：不带 `~/.claude/skills`，只带 pstack（约 13 KB 描述）。版本记在 `~/.pi/agent/skills/pstack/.pstack-source.json`。

## 模型的隔离环境

`lib.pi()` 启动模型时：环境变量只给白名单（`lib.model_env`），外面再套一层 bwrap（`lib.sandbox_prefix`）：单独的 PID 命名空间和 /proc，存密钥的目录都被遮住。

**整机只读**（10-24，Q4）：模型能改的只有下面这些，别的一律改不了（试了会得到 Read-only file system）——

| 可写 | 什么时候 |
|---|---|
| `~/.pi`（会话、用量日志）、`/workspace/mivo-qa/pi/out/tasks`（任务结果）、`~/.npm`（npx 缓存） | 每次调用（模型程序自己要写） |
| 当前工作目录 + 它所在仓库的 git 目录（`git add` / `stash` / `commit` 要写 index、objects、refs） | 只有 `write=True` 的调用（prfix、infrafix） |
| 作业指名的目录（`rw=`） | 只给那一个作业（2026-10-25 起没有作业用到） |
| `/tmp` | 在 bot 工作树里的调用：一个私有的 `/tmp`（`/workspace/pi-work/tmp/sbx-*`，调用结束就删），看不到机器上真正的 /tmp；其他调用照旧 |

改不了的包括：panoptes 部署签出（bot 自己的代码）、人的签出、别的单子的工作树、`/workspace/mivo-qa/pi` 的开关和台账、家目录。
2026-10-24 实测：mivo 工作树里 vitest、eslint、tsc、git add/stash 在沙箱内外结果一致；一次真实模型调用能在工作树里写文件，写 `$PANOPTES_DIR` 被拒。
单测 `test/test_model_env.py`（机器允许 bwrap 时会真的跑一次，按真实磁盘上的结果判断）。`PI_NO_SANDBOX=1` 只用于排查问题。

### fleet_status（11-11，只读汇总，ORG.md 第 7 条）
`bin/fleet_status.py`，由运维在 pi-fallback cron 加 `*/30 * * * * box $R fleet_status`（零模型，在 run.sh 的 LIGHT 里，低内存照跑）。写 `/workspace/fleet-standards/fleet-status.json` 和 `fleet-status.md`（`--json` / `--md` 改路径），整份写临时文件再 `os.replace`。
内容：cron 里每个 `$R` 作业最近一次 run.sh 记录（watchdog.runs）、分钟级作业最近写入、各 `out/` 目录最新产出；gh 是否指向包装脚本、`gh api user -q .login`（包装脚本本地应答，不发请求、不碰 token）、gh-app 开关；grok-usage.json 最新样本；当天 QA 报告、日报、台账、pm-daily 在不在；argus catch-up / nightly / priority 锁和 ensure-cindy.v2.lock 由谁持有（读 /proc/locks，不加锁）、run-nightly.sh 和 batch-run.sh 进程。查不到的项写 `unknown` 并说明原因。不写别的文件、不发消息、不调模型。回滚：删掉那条 cron。

### stdcheck（11-05，每小时标准检查）
`bin/stdcheck.py`，cron `:55`（`run.sh stdcheck`，零模型）。开关 `$PI_STATE/stdcheck-enabled`：没有这个文件 = 什么都不做；回滚 = 删掉它。
检查：合并后 10 分钟内开测（只算 base 为 main / integration/* / release/* 的合并，mergewatch 日志 + reports/merged 时间）、panoptes 开着的 PR ≤3（App 身份）、Pi 修复 PR 同时 ≤2、pmnudge / 日报 / 台账跑成功（run.sh 记录 + 外发台账 + out/ledger）、Mac mini review-pr 派发在动（Jasper 11-04 裁定；产品仓 REST + App 身份，最多 15 个 ready PR：有 PR 在等 review-pr（检查 / status 为 queued、pending 或没有）且 60 分钟内任何 PR 的 review-pr 都没开始或结束 = 卡住；某个 review-pr in_progress 超 60 分钟 = 卡住；没人在等 = 正常；gap owner = Jasper；不读任何心跳文件）。
不达标写 `/workspace/fleet-standards/gaps-open.json`（id `stdcheck:<检查>:<对象>`，带 owner 和 deadline，幂等）；过期未关 → `out/stdcheck/escalations.json`；同一检查连续 2 次失败 → `out/stdcheck/alerts/<检查>.json`；每日通过率 `out/stdcheck/passrate-<日期>.json`。09:00 Jasper 简报读 `stdcheck.brief_facts()`（facts.standards_check）。
