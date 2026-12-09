#!/usr/bin/env bash
# panoptes — Mivo QA nightly entrypoint (Linux).
#
#   run-nightly.sh --catch-up [--wait-lock SECONDS] [--trigger catch-up|manual] [--create-issues]
#   run-nightly.sh [--trigger event|catch-up|manual] [--date YYYY-MM-DD] [--pr N ...] [--limit N]
#                  [--no-review] [--no-ai-tests] [--skip-step ID ...]
#                  [--out PATH] [--no-reuse] [--wait-lock [SECONDS]]
#                  [--pr-timeout MIN] [--deadline HH:MM | --burst-cutoff [HH:MM]] [--write-merged | --no-write-merged] [--write-open]
#                  [--no-issues | --create-issues] [--quota-pool test|production] [--fresh-review]
#
#   --catch-up    pure-script gap filler (cron-safe, quiet when there is nothing to do): list PRs merged
#                 yesterday + today (Asia/Shanghai) via gh, compare with $QA_HOME/reports/merged/PR-N.json
#                 (gap = missing, or tested_sha != merge commit), then test each gap oldest-first with
#                 --pr N --date <merge day> --write-merged --wait-lock S --no-issues --out reports/catch-up/PR-N.json.
#                 A lock timeout (exit 75) stops and retries on the next invocation; after 3 attempts a PR is
#                 given up and recorded in system_health (reports/catch-up/run-*.json and the next daily report).
#                 Only one catch-up at a time (catch-up.lock; a second one exits 0 with one '[catch-up] … skipped' line).
#                 With --create-issues (and ARGUS_ALLOW_ISSUES=1 exported) the children get --create-issues instead.
#                 Installed by scripts/bootstrap-box.sh as an hourly cron job at :07 (scripts/catch-up.cron), every Beijing hour since 10-30
#                 (odd hours skip at once when memory is low; PANOPTES_CATCHUP_GATE=even still restores the old even-hours-only gate).
#   --trigger     who started this run, recorded as run.trigger: event (on-merge trigger) | catch-up | manual.
#                 Default: manual; --catch-up defaults to catch-up (its children get --trigger catch-up).
#   --date        Asia/Shanghai calendar day to report on (default: yesterday in Shanghai)
#   --repo        target owner/repo for nightly or catch-up (default: xindong/mivo-canvas-plugin)
#   --pr N        test only these PRs (repeatable); otherwise discovery picks
#                 open PRs updated that day + PRs merged that day (all authors)
#   --limit N     test at most N discovered PRs
#   --no-review   skip the ming-qa LLM code review
#   --no-ai-tests skip AI-generated tests for uncovered applicable dimensions (env ARGUS_AITESTS=0 does the same;
#                 caps per PR: ARGUS_AITEST_MAX_CALLS (2), ARGUS_AITEST_MAX_MIN (25), ARGUS_AITEST_MAX_TESTS per call (3))
#   --skip-step ID  skip a profile step (repeatable)
#   --out PATH    write the report here instead of $QA_HOME/reports/YYYY-MM-DD.json (refuses to target a
#                 daily report file). Relative: reports/… is under $QA_HOME, anything else under the calling directory. On-merge trigger: --pr N --out $QA_HOME/reports/merged/PR-N.json
#   --no-reuse    re-test merged PRs even if reports/merged/PR-N.json exists for the same merge commit
#   --no-step-cache  run every step even if a passing result for identical inputs (tree hashes + lockfile) is cached
#   --priority    fresh-merge run (mergewatch): jumps ahead of the sequential queue and takes the single QA slot as
#                 soon as it is free, or while the slot holder is parked between PRs (scripts/qa-slot.sh)
#   --wait-lock [SECONDS]  queue behind a running instance (default 14400 = 4h) instead of exit 75
#   --pr-timeout MIN  per-PR time budget; a PR that exceeds it is stopped and reported as not-tested (P2)
#                 (env ARGUS_PR_TIMEOUT_MIN; default: no limit)
#   --burst-cutoff [HH:MM]  overnight burst cutoff (default 08:30 Asia/Shanghai): PRs still untested then are reported
#                 not-tested (not_tested_code burst-cutoff); the catch-up timer tests them later (env ARGUS_BURST_CUTOFF)
#   --deadline HH:MM  Asia/Shanghai wall-clock deadline (or ISO time); PRs not started by then are
#                 reported as not-tested (P2) and a running PR is stopped (env ARGUS_DEADLINE)
#   --write-merged / --no-write-merged  also write each merged PR that was actually tested to
#                 $QA_HOME/reports/merged/PR-N.json (same format as on-merge). Default: on without --pr, off with --pr
#   --write-open  also write every open PR of the run (tested or not, with reasons) to
#                 $QA_HOME/reports/open/PR-N.json (same per-PR format). Default: off
#   --quota-pool P  daily model-call quota pool: production | test. Default: --trigger manual → test (manual runs,
#                 drills, acceptance reruns never consume production quota), event / catch-up → production.
#                 Caps per kind and pool: ARGUS_QUOTA_{AI_TEST,JEV,AI_REVIEW,PR_SUMMARY} (50/150/70/40) and
#                 ARGUS_QUOTA_TEST_* for the test pool, or $ARGUS_ROOT/quota.json (env ARGUS_QUOTA_FILE)
#   --fresh-review  do not reuse a cached code-review verdict (commit + diff + prompt + model); review afresh
#   --no-issues   default behaviour; accepted for explicitness
#   --create-issues  OFF by default. Only acts when ARGUS_ALLOW_ISSUES=1 is also set.
#   -h, --help    print this help
#
# Environment (all optional):
#   QA_HOME            data dir: argus-root/, reports/, cache/ms-playwright, .venv   (default $HOME/mivo-qa-cindy-mivo)
#   QA_SECRETS_FILE    optional secrets env file (not needed when secrets come from agent-secret run env)
#   PANOPTES_DIR       code dir (argus/, ming-qa/)                       (default: this script's directory)
#   PANOPTES_MACHINE   machine preset (e.g. cindy-cloud: 1 shard, 2560/2048 MiB mem gate, 512 MiB swap)
#   PANOPTES_NVM_DIR   nvm with Node 24                                  (default $HOME/.local/share/panoptes/tools/nvm)
#   PANOPTES_BOOTSTRAP=0  do not auto-install missing dependencies (the self-check still runs and is reported)
#
# Self-check: every run first runs scripts/bootstrap-box.sh --check; anything missing (Node 24, mise + Node 26.3.0,
# argus npm deps, chromium + launcher, Playwright browsers / deps, bubblewrap, ming-qa venv) is installed by
# scripts/bootstrap-box.sh (log: $QA_HOME/argus-root/logs/bootstrap-*.log). What was missing / installed / still missing
# goes into the report's system_health (qa_tool_failures stage "bootstrap", env_problems). If Node 24 itself is still
# missing, a minimal report with system_health.status "failed" is written (never over an existing report) and exit code is 3.
#   ARGUS_LLM_MODEL    review/summary model                              (default deepseek/deepseek-flash:discount)
#
# Output: $QA_HOME/reports/YYYY-MM-DD.json  (logs: $QA_HOME/argus-root/logs)
# Exit codes: 0 ok/degraded, 3 pipeline failed or QA environment broken (see system_health), 1 usage/config error,
#             75 another run active / lock wait timed out, 76 skipped for low memory (below 1-shard floor after
#             PANOPTES_MEM_WAIT_S; nothing ran, catch-up retries it without counting an attempt).
set -euo pipefail
# Pin umask to 022 (QA once ran under 002: fixture dirs became 0775 → false RUNNER_OWNER_MISMATCH on mivo #1385).
# The inherited value is passed on so system_health can record it; the Node side checks the actual umask.
PANOPTES_INHERITED_UMASK="$(umask)"; export PANOPTES_INHERITED_UMASK
umask 022

PANOPTES_DIR="${PANOPTES_DIR:-$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)}"
QA_HOME="${QA_HOME:-$HOME/mivo-qa-cindy-mivo}"
SECRETS="${QA_SECRETS_FILE:-}"
if [[ "${PANOPTES_MACHINE:-}" == "cindy-cloud" ]]; then
  export PANOPTES_NORMAL_SHARDS="${PANOPTES_NORMAL_SHARDS:-1}"
  export PANOPTES_MIN_MEM_MB="${PANOPTES_MIN_MEM_MB:-2560}"
  export PANOPTES_DEGRADED_MEM_MB="${PANOPTES_DEGRADED_MEM_MB:-2048}"
  export PANOPTES_MIN_SWAP_MB="${PANOPTES_MIN_SWAP_MB:-512}"
  export PANOPTES_ODD_MIN_MEM_MB="${PANOPTES_ODD_MIN_MEM_MB:-2560}"
  export PANOPTES_ODD_MIN_SWAP_MB="${PANOPTES_ODD_MIN_SWAP_MB:-512}"
  export PANOPTES_ONMERGE_CONCURRENT="${PANOPTES_ONMERGE_CONCURRENT:-0}"
  export ARGUS_VERIFY_MODEL="${ARGUS_VERIFY_MODEL:-xiaomi/mimo-v2.6-pro}"
  if [[ -z "${PANOPTES_AGENT_SECRET_BIN:-}" && -x /usr/local/bin/agent-secret ]]; then
    export PANOPTES_AGENT_SECRET_BIN="/usr/local/bin/agent-secret"
  fi
fi

# Launch / exit lines in control.log (before any lock, on every exit path) so an interrupted or queued run is visible.
mkdir -p "$QA_HOME/argus-root/logs" 2>/dev/null || true
CONTROL_LOG="$QA_HOME/argus-root/logs/control.log"
ctl() { printf '{"t":"%s","level":"%s","msg":"%s","pid":%d,%s}\n' "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" "${3:-info}" "$1" "$$" "$2" >>"$CONTROL_LOG" 2>/dev/null || true; }
LAUNCH_ARGS="$(printf '%s ' "$@" | sed 's/[\\"]/\\&/g')"
ctl "run-nightly launch" "\"args\":\"${LAUNCH_ARGS% }\""
EXTRA_EXIT_CLEANUP=":"
# Called by the EXIT trap.
# shellcheck disable=SC2329
fleet_finish() {
  if [[ -n "${FLEET_RUN:-}" && "${FLEET_FINISHED:-0}" != 1 ]]; then
    python3 "$PANOPTES_DIR/pi/bin/qa_standard.py" finish --state "${PI_STATE:-$QA_HOME/pi}" --file "$FLEET_RUN" --rc "$1" || true
  fi
}
trap 'rc=$?; fleet_finish "$rc"; eval "$EXTRA_EXIT_CLEANUP"; ctl "run-nightly exit" "\"exitCode\":$rc"' EXIT

# --out PATH is resolved here, before the cd into argus/ (10-19: a rerun's relative --out landed in argus/reports/merged/):
# absolute stays as is; a relative path starting with reports/ is under $QA_HOME (reports/merged/PR-N.json,
# reports/catch-up/PR-N.json); any other relative path is relative to the directory the script was called from.
resolve_out() {
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    reports/*) printf '%s\n' "$QA_HOME/$1" ;;
    *) local p="$PWD/$1"; printf '%s\n' "${p//\/.\///}" ;;
  esac
}

# --wait-lock [SECONDS]: wait for the single-instance lock instead of exiting 75 (default 14400 = 4h).
# Consumed here; --out is made absolute (resolve_out), --repo is forwarded to each QA CLI entry point.
WAIT_LOCK=""
CATCH_UP=""
PRIORITY=""
TRIGGER=""
TARGET_REPO="xindong/mivo-canvas-plugin"
REPO_ARGS=()
ARGS=()
while (( $# )); do
  case "$1" in
    -h|--help)
      sed -n '2,/^set -euo/{/^set -euo/d;s/^# \{0,1\}//;p}' "${BASH_SOURCE[0]}"; exit 0 ;;
    --catch-up) CATCH_UP=1 ;;
    --priority) PRIORITY=1 ;;
    --trigger)
      [[ -n "${2:-}" ]] || { echo "--trigger needs event, catch-up or manual" >&2; exit 1; }
      TRIGGER="$2"; shift ;;
    --trigger=*) TRIGGER="${1#--trigger=}" ;;
    --wait-lock)
      WAIT_LOCK=14400
      if [[ "${2:-}" =~ ^[0-9]+$ ]]; then WAIT_LOCK="$2"; shift; fi ;;
    --wait-lock=*)
      WAIT_LOCK="${1#--wait-lock=}"
      [[ "$WAIT_LOCK" =~ ^[0-9]+$ ]] || { echo "--wait-lock needs whole seconds" >&2; exit 1; } ;;
    --repo|--repo=*)
      if [[ "$1" == --repo ]]; then TARGET_REPO="${2:-}"; else TARGET_REPO="${1#--repo=}"; fi
      [[ "$TARGET_REPO" =~ ^[[:alnum:]_.-]+/[[:alnum:]_.-]+$ ]] || { echo "--repo needs owner/repo" >&2; exit 1; }
      [[ -z "${REPO_ARGS[0]:-}" ]] || { echo "--repo can only be supplied once" >&2; exit 1; }
      [[ "$1" != --repo ]] || shift
      REPO_ARGS=(--repo "$TARGET_REPO") ;;
    --out)
      if [[ -n "${2:-}" && "$2" != --* ]]; then ARGS+=(--out "$(resolve_out "$2")"); shift; else ARGS+=("$1"); fi ;;
    --out=*) ARGS+=(--out "$(resolve_out "${1#--out=}")") ;;
    *) ARGS+=("$1") ;;
  esac
  shift
done
set -- ${ARGS[@]+"${ARGS[@]}"}
[[ -n "$TRIGGER" ]] || { [[ -n "$CATCH_UP" ]] && TRIGGER=catch-up || TRIGGER=manual; }
case "$TRIGGER" in event|catch-up|manual) ;; *) echo "--trigger must be event, catch-up or manual (got '$TRIGGER')" >&2; exit 1 ;; esac
export PANOPTES_TRIGGER="$TRIGGER"

# 11-16 (#303) drain switch ${PI_STATE:-$QA_HOME/pi}/panoptes-drain (= pi/bin/lib.py drain_file(), also read by pi/bin/run.sh): while
# it exists no QA run starts. Checked once, here, before any gate, lock, fleet manifest or report: one "[drain] … 排空中，跳过" line,
# exit 0. A run that started before the switch opened (also one queued with --wait-lock) is a running job and goes on, as on main.
# A child of a catch-up that was already running exits 76 instead, like the memory gate: argus catch-up then stops at once without
# spending one of the PR's 3 attempts. Child = no --catch-up and the parent's markers (argus runNightlyFor sets
# PANOPTES_CATCH_UP_CHILD=1; the parent run-nightly.sh exports PANOPTES_RUN_NIGHTLY), whatever --trigger it carries: mergewatch
# starts catch-up with --trigger event and the children inherit it.
DRAIN_FILE="${PI_STATE:-$QA_HOME/pi}/panoptes-drain"
drain_skip() {
  [[ -e "$DRAIN_FILE" ]] || return 0
  local rc=0
  [[ -z "$CATCH_UP" && ( -n "${PANOPTES_CATCH_UP_CHILD:-}" || -n "${PANOPTES_RUN_NIGHTLY:-}" ) ]] && rc=76
  printf '[drain] %s trigger=%s: 排空中，跳过（%s），exit %s\n' "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)" "$TRIGGER" "$DRAIN_FILE" "$rc"
  ctl "run-nightly drained" "\"exitCode\":$rc"
  exit "$rc"
}
drain_skip

# Beijing even-hour gate for the hourly catch-up cron (scripts/catch-up.cron: "7 * * * *" + PANOPTES_CATCHUP_GATE=even).
# Debian cron 3.0pl1 has no per-file time zone and the platform switches the box zone, so the hour is decided here, like pi run.sh @HH:
# only --catch-up with PANOPTES_CATCHUP_GATE=even is gated (mergewatch / outage replay / manual runs are not).
# PANOPTES_FAKE_BJ_HOUR overrides the hour for tests.
if [[ -n "$CATCH_UP" && "${PANOPTES_CATCHUP_GATE:-}" == "even" ]]; then
  BJ_HOUR="${PANOPTES_FAKE_BJ_HOUR:-$(TZ=Asia/Shanghai date +%H)}"
  if (( 10#$BJ_HOUR % 2 != 0 )); then
    printf '[catch-up] %s trigger=%s: Beijing hour %s is odd; catch-up runs on even Beijing hours only, skipped\n' "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)" "$TRIGGER" "$BJ_HOUR"
    exit 0
  fi
fi

# Hourly catch-up: runs every Beijing hour at :07. Odd-hour ticks check memory BEFORE any lock or memory wait and skip
# at once (exit 0, one line) when MemAvailable < PANOPTES_ODD_MIN_MEM_MB or SwapFree < PANOPTES_ODD_MIN_SWAP_MB;
# deferring one costs at most an hour. Even hours, event and manual runs use the normal slot memory gate.
if [[ -n "$CATCH_UP" && "$TRIGGER" == "catch-up" && -z "${PANOPTES_CATCHUP_GATE:-}" ]]; then
  BJ_HOUR="${PANOPTES_FAKE_BJ_HOUR:-$(TZ=Asia/Shanghai date +%H)}"
  if (( 10#$BJ_HOUR % 2 != 0 )); then
    MI="${PANOPTES_MEMINFO:-/proc/meminfo}"
    ODD_MEM_KB=$(awk '/^MemAvailable:/{print $2; exit}' "$MI" 2>/dev/null || true)
    ODD_SWAP_KB=$(awk '/^SwapFree:/{print $2; exit}' "$MI" 2>/dev/null || true)
    # unreadable / missing field: treat as low memory (skip, exit 0) -- never an arithmetic error, never a blind run
    [[ "$ODD_MEM_KB" =~ ^[0-9]+$ ]] && ODD_MEM_MB=$(( ODD_MEM_KB / 1024 )) || ODD_MEM_MB=unknown
    [[ "$ODD_SWAP_KB" =~ ^[0-9]+$ ]] && ODD_SWAP_MB=$(( ODD_SWAP_KB / 1024 )) || ODD_SWAP_MB=unknown
    if [[ "$ODD_MEM_MB" == unknown || "$ODD_SWAP_MB" == unknown ]] \
       || (( ODD_MEM_MB < ${PANOPTES_ODD_MIN_MEM_MB:-6144} || ODD_SWAP_MB < ${PANOPTES_ODD_MIN_SWAP_MB:-4096} )); then
      printf '[catch-up] %s trigger=%s: Beijing hour %s (odd): low memory (MemAvailable %s MiB, SwapFree %s MiB; needs >= %s / %s): skipped\n' \
        "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)" "$TRIGGER" "$BJ_HOUR" "$ODD_MEM_MB" "$ODD_SWAP_MB" "${PANOPTES_ODD_MIN_MEM_MB:-6144}" "${PANOPTES_ODD_MIN_SWAP_MB:-4096}"
      exit 0
    fi
  fi
fi

# Issue creation is OFF unless --create-issues is given AND ARGUS_ALLOW_ISSUES=1 is in the caller's env.
CREATE=""
for a in "$@"; do
  [[ "$a" == "--create-issues" ]] && CREATE=1
done
ALLOW_ISSUES=""
[[ -n "$CREATE" && "${ARGUS_ALLOW_ISSUES:-}" == "1" ]] && ALLOW_ISSUES=1
unset ARGUS_ALLOW_ISSUES || true

export ARGUS_ROOT="$QA_HOME/argus-root"
mkdir -p "$ARGUS_ROOT/logs"

# Freeze source/policy at scheduler start; an in-flight deployment cannot relabel this run.
FLEET_RUN="$(python3 "$PANOPTES_DIR/pi/bin/qa_standard.py" start --state "${PI_STATE:-$QA_HOME/pi}" --job qa --trigger "$TRIGGER")"
export PANOPTES_FLEET_MANIFEST="$FLEET_RUN"
# Catch-up is an orchestrator with no report of its own. Only its QA children
# may replace the latest report pointer; an empty/locked tick keeps it intact.
if [[ -z "$CATCH_UP" ]]; then
  cp "$FLEET_RUN" "$ARGUS_ROOT/qa-fleet-run-manifest.json"
fi


# /tmp sweep: leftover argus-* dirs older than 24 h, owned by us, not held by a live process (scripts/sweep-tmp.sh).
# Runs at every start, so the catch-up cron (run-nightly.sh --catch-up) sweeps too. PANOPTES_TMP_SWEEP=0 disables.
if [[ "${PANOPTES_TMP_SWEEP:-1}" != "0" && -x "$PANOPTES_DIR/scripts/sweep-tmp.sh" ]]; then
  "$PANOPTES_DIR/scripts/sweep-tmp.sh" --quiet >>"$ARGUS_ROOT/logs/tmp-sweep.log" 2>&1 || true
fi

# ── Self-check + bootstrap (a replaced box loses home-dir and system installs) ──────────────────
# The result is handed to the Node CLI (PANOPTES_BOOTSTRAP_STATUS) and lands in system_health.
BOOT_STATUS="$ARGUS_ROOT/bootstrap-status-$$.json"
# Leftovers of runs that were killed (or exec'ed into catch-up before 2026-10-11): remove files whose pid is gone.
for f in "$ARGUS_ROOT"/bootstrap-status-*.json; do
  [[ -e "$f" ]] || continue
  pid="${f##*/bootstrap-status-}"; pid="${pid%.json}"
  if [[ "$pid" =~ ^[0-9]+$ ]] && kill -0 "$pid" 2>/dev/null; then continue; fi
  rm -f "$f"
done
BOOT_SCRIPT="$PANOPTES_DIR/scripts/bootstrap-box.sh"
json_list() { python3 -c 'import json,sys; print(json.dumps([l for l in sys.stdin.read().splitlines() if l.strip()]))' 2>/dev/null || echo '[]'; }
MISSING_BEFORE=$("$BOOT_SCRIPT" --check 2>/dev/null) && BOOT_RAN=false || BOOT_RAN=true
MISSING_AFTER="$MISSING_BEFORE"
BOOT_LOG=""
if [[ "$BOOT_RAN" == true ]]; then
  if [[ "${PANOPTES_BOOTSTRAP:-1}" == "0" ]]; then
    BOOT_RAN=false
    echo "[panoptes] self-check: dependencies missing, auto-install disabled (PANOPTES_BOOTSTRAP=0)" >&2
  else
    BOOT_LOG="$ARGUS_ROOT/logs/bootstrap-$(date +%Y%m%dT%H%M%S).log"
    echo "[panoptes] self-check: dependencies missing, running bootstrap-box.sh (log: $BOOT_LOG)" >&2
    "$BOOT_SCRIPT" >"$BOOT_LOG" 2>&1 || true
    MISSING_AFTER=$("$BOOT_SCRIPT" --check 2>/dev/null) || true
  fi
fi
printf '{"checked_at":"%s","ran":%s,"missing_before":%s,"missing_after":%s,"log":"%s"}\n' \
  "$(date -Is)" "$BOOT_RAN" "$(json_list <<<"$MISSING_BEFORE")" "$(json_list <<<"$MISSING_AFTER")" "$BOOT_LOG" >"$BOOT_STATUS"
export PANOPTES_BOOTSTRAP_STATUS="$BOOT_STATUS"
# Single quotes on purpose: expanded later by eval in the EXIT trap.
# shellcheck disable=SC2016
EXTRA_EXIT_CLEANUP='rm -f "$BOOT_STATUS"'

# The QA environment is unusable without Node 24: record it as a QA system failure instead of a bare exit.
env_failed() {
  local why="$1" date_arg="" out_arg="" prev=""
  # catch-up has no report of its own; its children (run-nightly.sh --pr N) record the failure per PR
  [[ -n "$CATCH_UP" ]] && { echo "[panoptes] QA environment broken: $why" >&2; exit 3; }
  for a in "$@"; do
    [[ "$prev" == "--date" ]] && date_arg="$a"
    [[ "$prev" == "--out" ]] && out_arg="$a"
    prev="$a"
  done
  [[ -n "$date_arg" ]] || date_arg=$(TZ=Asia/Shanghai date -d yesterday +%F)
  local out="${out_arg:-$QA_HOME/reports/$date_arg.json}"
  [[ "$out" = /* ]] || out="$PWD/$out"
  [[ -e "$out" ]] && out="${out%.json}.env-failed-$(date +%Y%m%dT%H%M%S).json"
  mkdir -p "$(dirname "$out")"
  WHY="$why" DATE="$date_arg" OUT="$out" TARGET_REPO="$TARGET_REPO" \
  ARGS_JSON="$(printf '%s\n' "${@:2}" ${REPO_ARGS[@]+"${REPO_ARGS[@]}"} | json_list)" MISSING_JSON="$(json_list <<<"$MISSING_AFTER")" \
  BOOT_LOG="$BOOT_LOG" python3 - <<'PY' || echo "[panoptes] could not write the failure report either" >&2
import json, os, datetime
missing = json.loads(os.environ["MISSING_JSON"])
doc = {
  "schema_version": "1.0", "date": os.environ["DATE"], "repo": os.environ["TARGET_REPO"],
  "generated_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
  "run": {"id": "env-failed-" + datetime.datetime.now().strftime("%Y%m%dT%H%M%S"), "mode": "env-failed", "args": json.loads(os.environ["ARGS_JSON"])},
  "prs": [],
  "system_health": {
    "status": "failed",
    "qa_tool_failures": [{"stage": "bootstrap", "message": os.environ["WHY"], "detail": os.environ.get("BOOT_LOG") or None}],
    "env_problems": [{"message": m.removeprefix("missing: ")} for m in missing],
    "llm_errors": [], "notes": ["QA environment broken: no PR was tested; the run needs to be repeated once the box is repaired"],
  },
}
with open(os.environ["OUT"], "w") as f: json.dump(doc, f, ensure_ascii=False, indent=2)
print(f"[panoptes] QA environment broken; wrote {os.environ['OUT']}", flush=True)
PY
  echo "[panoptes] QA environment broken: $why" >&2
  exit 3
}

# Node 24 for Argus: use nvm when configured (or installed under default tools dir), else accept Node >= 24 on PATH (CindyCloud).
unset NPM_CONFIG_PREFIX npm_config_prefix
EXPLICIT_NVM_DIR="${PANOPTES_NVM_DIR:-}"
export NVM_DIR="${PANOPTES_NVM_DIR:-$HOME/.local/share/panoptes/tools/nvm}"
[[ -s "$NVM_DIR/nvm.sh" || ! -s "$HOME/.nvm/nvm.sh" ]] || NVM_DIR="$HOME/.nvm"
NODE_OK=""
# shellcheck disable=SC1091
if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  if . "$NVM_DIR/nvm.sh" --no-use >/dev/null 2>&1 && nvm use --silent 24 >/dev/null 2>&1 \
     && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
    NODE_OK=1
  fi
fi
if [[ -z "$NODE_OK" && -z "$EXPLICIT_NVM_DIR" ]] \
   && command -v node >/dev/null 2>&1 \
   && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' 2>/dev/null; then
  NODE_OK=1
fi
[[ -n "$NODE_OK" ]] || env_failed "Node 24 unavailable after bootstrap (NVM_DIR=$NVM_DIR)" "$@"

# Optional secrets file (when QA_SECRETS_FILE is set or default exists); on CindyCloud secrets are injected by `agent-secret run` into env.
if [[ -n "$SECRETS" ]]; then
  [[ -r "$SECRETS" ]] || { echo "missing secrets file $SECRETS" >&2; exit 1; }
  chmod 600 "$SECRETS" 2>/dev/null || true
  set -a
  # shellcheck source=/dev/null
  . "$SECRETS"
  set +a
elif [[ -r "$HOME/.config/mivo-qa/secrets.env" ]]; then
  SECRETS="$HOME/.config/mivo-qa/secrets.env"
  chmod 600 "$SECRETS" 2>/dev/null || true
  set -a
  # shellcheck source=/dev/null
  . "$SECRETS"
  set +a
fi

# Resolve LLM gateway env aliases (ARGUS_LLM_* / QA_LLM_* / LITELLM_CINDY_BASE_URL)
QA_LLM_BASE_URL="${QA_LLM_BASE_URL:-${ARGUS_LLM_BASE_URL:-${LITELLM_CINDY_BASE_URL:-}}}"
QA_LLM_API_KEY="${QA_LLM_API_KEY:-${ARGUS_LLM_API_KEY:-}}"
export QA_LLM_BASE_URL QA_LLM_API_KEY
for v in QA_LLM_BASE_URL QA_LLM_API_KEY; do
  [[ -n "${!v:-}" ]] || { echo "missing required variable $v (set via agent-secret run env or QA_SECRETS_FILE)" >&2; exit 1; }
done

# GitHub auth: App credentials in env (or legacy flag files) OR GITHUB_TOKEN/GH_TOKEN
PI_STATE_DIR="${PI_STATE:-$QA_HOME/pi}"
HAS_GH_APP=""
if [[ -n "${PRAISE_QA_APP_KEY:-}${GITHUB_PRAISE_QA_APP_KEY:-}${ARGUS_GH_APP_KEY:-}" ]] \
   || [[ -f "$PI_STATE_DIR/gh-app-enabled" && -f "$PI_STATE_DIR/gh-app-nightly-enabled" ]]; then
  HAS_GH_APP=1
fi
if [[ -z "$HAS_GH_APP" && -z "${GITHUB_TOKEN:-}${GH_TOKEN:-}" ]]; then
  echo "missing GitHub credentials (set GITHUB_PRAISE_QA_APP_KEY / PRAISE_QA_APP_KEY via agent-secret run or GITHUB_TOKEN)" >&2
  exit 1
fi

# Resolve Praise QA App installation tokens (when App env or flag files active); never falls back to PAT on mint failure.
# shellcheck disable=SC1091
. "$PANOPTES_DIR/scripts/gh-app-env.sh"
gh_app_env "$PANOPTES_DIR" "$PI_STATE_DIR" "$TARGET_REPO" || { [[ -n "$CATCH_UP" ]] && exit 3; exit 1; }
# Secrets cannot switch issue creation on; only the caller's env + flag can.
unset ARGUS_ALLOW_ISSUES || true
[[ -n "$ALLOW_ISSUES" ]] && export ARGUS_ALLOW_ISSUES=1

[[ -f "$PANOPTES_DIR/argus/src/cli.mjs" ]] || { echo "argus code not found under $PANOPTES_DIR/argus" >&2; exit 1; }
export ARGUS_REPORTS_DIR="$QA_HOME/reports"
[[ -n "$SECRETS" ]] && export ARGUS_SECRETS_FILE="$SECRETS"
export ARGUS_MINGQA_DIR="${ARGUS_MINGQA_DIR:-$PANOPTES_DIR/ming-qa}"
export ARGUS_PYTHON="${ARGUS_PYTHON:-$QA_HOME/.venv/bin/python}"
export ARGUS_LLM_MODEL="${ARGUS_LLM_MODEL:-deepseek/deepseek-flash:discount}"
export ARGUS_REVIEW_FALLBACK_MODEL="${ARGUS_REVIEW_FALLBACK_MODEL:-xiaomi/mimo-v2.6-pro}"
export ARGUS_VERIFY_MODEL="${ARGUS_VERIFY_MODEL:-xiaomi/mimo-v2.6-pro}"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$QA_HOME/cache/ms-playwright}"
# Make mise binary & data dir visible to runner.mjs (including inside bwrap sandbox)
MISE_BIN_DEFAULT="${PANOPTES_MISE_BIN:-$HOME/.local/bin/mise}"
if [[ -x "$MISE_BIN_DEFAULT" ]]; then
  export PANOPTES_MISE_BIN="$MISE_BIN_DEFAULT"
  MISE_BIN_DIR="$(dirname "$MISE_BIN_DEFAULT")"
  case ":$PATH:" in *":$MISE_BIN_DIR:"*) ;; *) PATH="$MISE_BIN_DIR:$PATH"; export PATH ;; esac
fi
MISE_DATA_DEFAULT="${MISE_DATA_DIR:-$HOME/.local/share/panoptes/tools/mise/data}"
[[ -d "$MISE_DATA_DEFAULT" ]] && export MISE_DATA_DIR="$MISE_DATA_DEFAULT"
# argus itself runs in Shanghai time; test subprocesses get TZ from runner.mjs testTz() (Asia/Shanghai, or an explicit PANOPTES_TEST_TZ), never from this TZ
export TZ=Asia/Shanghai
[[ -n "${PANOPTES_TEST_TZ:-}" ]] && export PANOPTES_TEST_TZ
mkdir -p "$ARGUS_ROOT/logs" "$ARGUS_REPORTS_DIR"

# Unified severity pin (argus/config/severity.md = pinned copy of PraiseZhu/Review-PR mivo/config/severity.md): compare
# with Review-PR main once per Shanghai day. Drift only raises an ALERT line in $ARGUS_ROOT/logs/severity-pin.log
# (and system_health.notes of the next report); it never blocks a run. PANOPTES_SEVERITY_PIN_CHECK=0 disables.
if [[ "${PANOPTES_SEVERITY_PIN_CHECK:-1}" != "0" && -f "$PANOPTES_DIR/scripts/check-severity-pin.mjs" ]]; then
  timeout 90 node "$PANOPTES_DIR/scripts/check-severity-pin.mjs" --once-per-day --quiet || true
fi

if [[ -n "$CATCH_UP" ]]; then
  CU_ARGS=()
  for a in "$@"; do
    case "$a" in
      --create-issues) [[ -n "$ALLOW_ISSUES" ]] && CU_ARGS+=(--create-issues) ;;
      --no-issues) ;;
      *) echo "--catch-up takes only --wait-lock, --trigger, --repo and --create-issues / --no-issues (got '$a')" >&2; exit 1 ;;
    esac
  done
  # catch-up writes no report of its own: the bootstrap status file is not needed (exec would skip the EXIT trap)
  rm -f "$BOOT_STATUS"
  # A second catch-up while one is running: nothing to add, exit 0 with one log line (stdout = catch-up-cron.log under cron)
  # so a skipped tick is visible instead of silent. The children take nightly.lock themselves.
  exec 8>"$ARGUS_ROOT/catch-up.lock"
  flock -n 8 || { printf '[catch-up] %s trigger=%s: catch-up.lock held by another catch-up; skipped\n' "$(TZ=Asia/Shanghai date +%Y-%m-%dT%H:%M:%S+08:00)" "${TRIGGER:-catch-up}"; exit 0; }
  cd "$PANOPTES_DIR/argus"
  export PANOPTES_RUN_NIGHTLY="$PANOPTES_DIR/run-nightly.sh"
  ctl "run-nightly catch-up started" "\"exitCode\":null"
  rc=0
  node --disable-warning=ExperimentalWarning src/cli.mjs catch-up --wait-lock "${WAIT_LOCK:-14400}" --trigger "$TRIGGER" ${CU_ARGS[@]+"${CU_ARGS[@]}"} ${REPO_ARGS[@]+"${REPO_ARGS[@]}"} || rc=$?
  exit "$rc"
fi

# One QA slot (scripts/qa-slot.sh): nightly.lock; --priority (fresh merge, from mergewatch) jumps the queue.
# shellcheck disable=SC1091
source "$PANOPTES_DIR/scripts/qa-slot.sh"
exec 9>"$ARGUS_ROOT/nightly.lock"
ONMERGE_PRS=(); prev=""; for a in "$@"; do [[ "$prev" == --pr ]] && ONMERGE_PRS+=("$a"); [[ "$a" == --pr=* ]] && ONMERGE_PRS+=("${a#--pr=}"); prev="$a"; done
# 11-05 slot wait logs / priority order (scripts/qa-slot.sh): who is waiting. mergewatch sets PANOPTES_SLOT_KIND=rerun on a requeue.
SLOT_ID="$( (( ${#ONMERGE_PRS[@]} == 1 )) && echo "PR-${ONMERGE_PRS[0]}" || echo "${TRIGGER}-$$")"
if [[ -n "$PRIORITY" ]]; then SLOT_KIND="${PANOPTES_SLOT_KIND:-merge}"; else SLOT_KIND="$TRIGGER"; fi
export SLOT_ID SLOT_KIND
if [[ -n "$PRIORITY" && ${#ONMERGE_PRS[@]} -eq 1 && "${PANOPTES_ONMERGE_CONCURRENT:-1}" == 1 ]]; then
  echo "[panoptes] on-merge run #${ONMERGE_PRS[0]}: per-PR lock, slot or memory-admitted concurrent run…" >&2
  slot_acquire_onmerge 9 "${ONMERGE_PRS[0]}" "${WAIT_LOCK:-14400}" || { echo "gave up waiting for the QA slot" >&2; exit 75; }
  export PANOPTES_PRIORITY=1
  [[ "$SLOT_MODE" == concurrent ]] && export ARGUS_MAX_PARALLEL=1
  ctl "run-nightly priority slot" "\"mode\":\"$SLOT_MODE\""
elif [[ -n "$PRIORITY" ]]; then
  exec 7>"$ARGUS_ROOT/priority.lock"
  echo "[panoptes] priority run: taking the QA slot as soon as it is free…" >&2
  slot_acquire_priority 9 7 "${WAIT_LOCK:-14400}" || { echo "gave up waiting for the QA slot" >&2; exit 75; }
  export PANOPTES_PRIORITY=1
  ctl "run-nightly priority slot" "\"mode\":\"$SLOT_MODE\""
elif [[ -n "$WAIT_LOCK" ]]; then
  echo "[panoptes] waiting up to ${WAIT_LOCK}s for the run lock…" >&2
  slot_acquire_normal 9 "$WAIT_LOCK" || { echo "gave up waiting for the run lock after ${WAIT_LOCK}s" >&2; exit 75; }
else
  slot_acquire_normal 9 "" || { echo "another run is active (use --wait-lock to queue)" >&2; exit 75; }
fi
# 11-04 P0 (PR-1789 catch-up 401): the App token from the gh_app_env call above was resolved before the slot wait (up to
# --wait-lock 4h); installation tokens live 1 h, so a run that queued longer started node with an expired GH_TOKEN. Re-resolve it
# now that the slot is held (ghtoken.py hands out the cached token while > 10 min is left, else mints). Same no-PAT-fallback rule.
gh_app_env "$PANOPTES_DIR" "$PI_STATE_DIR" "$TARGET_REPO" || { echo "gh app token refresh after the slot wait failed" >&2; exit 1; }

# Per-run temp dir: everything this run (and its node / git / test children) puts under TMPDIR lands in
# /tmp/argus-run-XXXXXX and is removed on exit (sandboxed runs bind their own dirs explicitly, unaffected).
RUN_TMP="$(mktemp -d "${TMPDIR:-/tmp}/argus-run-XXXXXX")"
export TMPDIR="$RUN_TMP"
# Optional dry-run exit cleanup hook when PANOPTES_QA_CLEANUP_HOOK is configured.
# Rollback: touch "$QA_HOME/qa-cleanup-hook-off" (read on every exit).
QA_CLEANUP_HOOK="${PANOPTES_QA_CLEANUP_HOOK:-}"
# called from the EXIT trap through eval "$EXTRA_EXIT_CLEANUP"
# shellcheck disable=SC2329
qa_cleanup_hook() {
  [[ -x "$QA_CLEANUP_HOOK" && ! -e "$QA_HOME/qa-cleanup-hook-off" ]] || return 0
  QA_HOOK_MODE=dryrun timeout 60 "$QA_CLEANUP_HOOK" "$RUN_TMP" "$(ps -o pgid= -p $$ | tr -d ' ')" </dev/null >/dev/null 2>&1 || true
}
# end qa_cleanup_hook
# Single quotes on purpose: expanded later by eval in the EXIT trap.
# shellcheck disable=SC2016
EXTRA_EXIT_CLEANUP='slot_release_priority; rm -f "$BOOT_STATUS"; qa_cleanup_hook; rm -rf --one-file-system "$RUN_TMP"'

cd "$PANOPTES_DIR/argus"
LOG="$ARGUS_ROOT/logs/nightly-$(date +%Y%m%dT%H%M%S).log"

# Memory gate (box: 15 GB + 8 GB swap, shared by several bots; 2026-10-14 froze from memory exhaustion).
# 电脑运维 rule (10-27), scripts/qa-slot.sh slot_mem_gate: start normally only at MemAvailable >= 8 GB AND SwapFree >= 4 GB,
# 10-28: below 8 GB but enough for fewer shards (shard <-> memory table in qa-slot.sh slot_shard_mem_mb: 2 shards 8 GB,
# 1 shard 6 GB) -> degraded at once with GATE_SHARDS (coverage round after the first round, never in parallel), no 30-min
# wait (the host balloon reclaims memory, 8 GB cannot be guaranteed). Below one shard: wait up to PANOPTES_MEM_WAIT_S
# (1800 s), still low -> skip: exit 76 without running (the slot lock is released on exit) and the next catch-up retests the PR.
# A single docs-only PR (no tests run) does not wait (10-27, #1315 waited
# 30 min while the host balloon held ~6 GB). The balloon is not subtracted: MemTotal stays 16 GB, inflated pages just look
# used, and lowering the 8 GB threshold would weaken the rule; it is only logged (slot_balloon_mb).
mem_avail_kb() { slot_mem_avail_kb; }
GATE_PRS=(); prev=""; for a in "$@"; do [[ "$prev" == --pr ]] && GATE_PRS+=("$a"); [[ "$a" == --pr=* ]] && GATE_PRS+=("${a#--pr=}"); prev="$a"; done
DOCS_CHECK=(); (( ${#GATE_PRS[@]} == 1 )) && DOCS_CHECK=(timeout 60 node --disable-warning=ExperimentalWarning src/cli.mjs docs-only --pr "${GATE_PRS[0]}" ${REPO_ARGS[@]+"${REPO_ARGS[@]}"})
slot_mem_gate ${DOCS_CHECK[@]+"${DOCS_CHECK[@]}"}
GATE_SWAP_FREE_MB=$(( $(slot_swap_free_kb || echo 0) / 1024 ))
GATE_MIN_SWAP_MB="$(slot_min_swap_mb)"
if [[ "$GATE_LOW_SWAP" == 1 ]]; then   # swap free below threshold -> alert, run by memory rules only with at most 1 shard
  swap_limit_label="${PANOPTES_MIN_SWAP_GB:-4} GiB"
  [[ -n "${PANOPTES_MIN_SWAP_MB:-}" ]] && swap_limit_label="${GATE_MIN_SWAP_MB} MiB"
  msg="ALERT SwapFree $GATE_SWAP_FREE_MB MiB < $swap_limit_label: running by memory rules only, max 1 shard (needs >= $(slot_shard_mem_mb 1) MiB available)"
  echo "[panoptes] $msg" | tee -a "$LOG" >&2; ctl "run-nightly low swap alert" "\"reason\":\"$msg\"" warn
fi
# 10-29: gate_wait_s counts the memory-gate wait of every attempt for a single-PR run (a skipped / failed attempt's 30 min used
# to vanish: #1340 reported 600 s of ~2400 s). Running total in argus-root/gate-wait/PR-N; restarts at 0 once reports/merged/PR-N.json exists.
if (( ${#GATE_PRS[@]} == 1 )); then
  GW_FILE="$ARGUS_ROOT/gate-wait/PR-${GATE_PRS[0]}"; gw_prev=0
  [[ -f "$QA_HOME/reports/merged/PR-${GATE_PRS[0]}.json" ]] || gw_prev="$(cat "$GW_FILE" 2>/dev/null || true)"
  [[ "$gw_prev" =~ ^[0-9]+$ ]] || gw_prev=0
  GATE_WAIT_S=$(( GATE_WAIT_S + gw_prev ))
  mkdir -p "${GW_FILE%/*}" && echo "$GATE_WAIT_S" > "$GW_FILE"
fi
GATE_MEM_MB=$(( $(mem_avail_kb) / 1024 ))
# nightly.mjs records gate_wait_s (SLA: queue vs pipeline) and memory_gate { mode, shards, normal_shards, mem_available_mb } per PR
export PANOPTES_GATE_WAIT_S="$GATE_WAIT_S" PANOPTES_GATE_MODE="$GATE_MODE" PANOPTES_GATE_SHARDS="$GATE_SHARDS" PANOPTES_GATE_NORMAL_SHARDS="$SLOT_NORMAL_SHARDS" PANOPTES_GATE_MEM_MB="$GATE_MEM_MB" PANOPTES_GATE_LOW_SWAP="$GATE_LOW_SWAP" PANOPTES_GATE_SWAP_FREE_MB="$GATE_SWAP_FREE_MB"
mem_now="MemAvailable $GATE_MEM_MB MiB, SwapFree $(( $(slot_swap_free_kb) / 1024 )) MiB, balloon $(slot_balloon_mb) MiB"
case "$GATE_MODE" in
  docs-only) msg="$mem_now: below gate, PR #${GATE_PRS[0]} is docs-only (no tests), not waiting"
    echo "[panoptes] $msg" | tee -a "$LOG" >&2; ctl "run-nightly memory gate skipped (docs-only)" "\"reason\":\"$msg\"" ;;
  degraded) if [[ "$GATE_LOW_SWAP" == 1 ]]; then why_t="low swap free"; why="$why_t: SwapFree $GATE_SWAP_FREE_MB MiB < $GATE_MIN_SWAP_MB MiB"
    else why_t="low memory"; why="$why_t: MemAvailable $GATE_MEM_MB MiB < ${PANOPTES_MIN_MEM_MB:-$(slot_shard_mem_mb 2)} MiB"; fi
    msg="$mem_now after ${GATE_WAIT_S}s: $why: degraded run with $GATE_SHARDS of $SLOT_NORMAL_SHARDS shards (ARGUS_UNIT_SHARDS=$GATE_SHARDS, ARGUS_MAX_PARALLEL=1)"
    export ARGUS_UNIT_SHARDS="$GATE_SHARDS" ARGUS_MAX_PARALLEL=1
    echo "[panoptes] $msg" | tee -a "$LOG" >&2; ctl "run-nightly $why_t, degraded" "\"reason\":\"$msg\"" ;;
  skip) msg="$mem_now after ${GATE_WAIT_S}s: below one shard (needs >= $(slot_shard_mem_mb 1) MiB available): not running, exit 76, next catch-up retries"
    echo "[panoptes] SKIP $msg" | tee -a "$LOG" >&2; ctl "run-nightly low memory, skipped" "\"reason\":\"$msg\""
    exit 76 ;;
  *) (( GATE_WAIT_S > 0 )) && ctl "run-nightly memory gate passed" "\"gate_wait_s\":$GATE_WAIT_S" ;;
esac
[[ -n "${PANOPTES_GATE_DRYRUN:-}" && -z "${PANOPTES_TEST:-}" ]] && { echo "[panoptes] WARNING PANOPTES_GATE_DRYRUN=$PANOPTES_GATE_DRYRUN set outside tests (PANOPTES_TEST unset): ignored, running normally" | tee -a "$LOG" >&2; ctl "run-nightly gate dryrun ignored" "\"level\":\"warn\""; unset PANOPTES_GATE_DRYRUN; }
# tests only (PANOPTES_TEST=1): stop right after the gate decision (normal / degraded print it; skip already exited 76)
[[ "${PANOPTES_GATE_DRYRUN:-}" == 1 ]] && { echo "[panoptes] gate: mode=$GATE_MODE wait=${GATE_WAIT_S}s shards=${ARGUS_UNIT_SHARDS:-auto} max_parallel=${ARGUS_MAX_PARALLEL:-auto}"; exit 0; }
echo "[panoptes] code: $PANOPTES_DIR ($(git -C "$PANOPTES_DIR" rev-parse --short HEAD 2>/dev/null || echo '?'))  data: $QA_HOME  log: $LOG" >&2
# Lower priority so the box stays responsive
rc=0
nice -n 10 node --disable-warning=ExperimentalWarning src/cli.mjs nightly "$@" ${REPO_ARGS[@]+"${REPO_ARGS[@]}"} 2> >(tee -a "$LOG" >&2) | tee -a "$LOG" "$RUN_TMP/nightly-result.json" || rc=$?
python3 "$PANOPTES_DIR/pi/bin/qa_standard.py" finish --state "${PI_STATE:-$QA_HOME/pi}" --file "$FLEET_RUN" --rc "$rc" --result "$RUN_TMP/nightly-result.json" --manifest "$ARGUS_ROOT/qa-fleet-run-manifest.json" || rc=3
FLEET_FINISHED=1
exit "$rc"
