#!/usr/bin/env bash
# panoptes — (re)install everything a QA run needs on CindyCloud (Ubuntu, ubuntu user) or another Linux host.
# Idempotent: safe to re-run; only missing pieces are installed. Called by run-nightly.sh when self-check finds gaps.
#
#   scripts/bootstrap-box.sh            check, then install whatever is missing, then check again
#   scripts/bootstrap-box.sh --check    read-only check; prints one "missing: <item> — <why>" line per gap; exit 0 = all ok
#
# apt / dpkg lock: another apt-get / dpkg / unattended-upgrade holding the lock is waited for, not treated as a failure:
# every apt-get call passes -o DPkg::Lock::Timeout and is retried while the lock is held, up to PANOPTES_APT_LOCK_WAIT
# seconds in total (default 600). Only what is still missing after the final re-check is reported.
#
# Defaults (all configurable via env; rooted under $HOME for CindyCloud ubuntu account):
#   PANOPTES_USER        running user                     (default: $(id -un), e.g. ubuntu on CindyCloud)
#   PANOPTES_HOME        user home root                   (default: $HOME)
#   PANOPTES_CANONICAL_DIR canonical panoptes checkout    (default: $PANOPTES_HOME/panoptes)
#   QA_HOME              QA data root                     (default: $PANOPTES_HOME/mivo-qa-cindy-mivo)
#   PANOPTES_TOOLS       tools root (nvm / mise data)     (default: $PANOPTES_HOME/.local/share/panoptes/tools)
#   PANOPTES_MISE_BIN    mise executable path             (default: $PANOPTES_HOME/.local/bin/mise)
#   MISE_DATA_DIR        mise installs root (Node 26.3.0) (default: $PANOPTES_TOOLS/mise/data)
#   PANOPTES_MISE_NODE_VERSION target repo Node version   (default: 26.3.0, pinned by xindong/cindy-mivo-plugin mise.toml)
#   PANOPTES_TARGET_REPO target repo for cron timers      (default: xindong/cindy-mivo-plugin)
#   PLAYWRIGHT_BROWSERS_PATH Playwright browsers          (default: $QA_HOME/cache/ms-playwright)
#   ARGUS_VENV           ming-qa Python venv              (default: $QA_HOME/.venv)
#   PANOPTES_CHROMIUM_WRAPPER chromium launcher           (default: /usr/local/bin/chromium)
#   PANOPTES_CRON_FILE   catch-up cron file               (default: /etc/cron.d/panoptes-catch-up)
#   PANOPTES_NIGHTLY_CRON_FILE nightly cron file          (default: /etc/cron.d/panoptes-nightly)
#   PANOPTES_AUTODEPLOY_CRON_FILE auto-deploy cron file   (default: /etc/cron.d/panoptes-autodeploy)
#
# Exit codes: 0 everything present, 2 something is still missing after installing (details on stderr / stdout).
# Never prints secrets; needs network and passwordless sudo for the system part.
set -uo pipefail

PANOPTES_USER="${PANOPTES_USER:-$(id -un)}"
PANOPTES_HOME="${PANOPTES_HOME:-$HOME}"
PANOPTES_DIR="${PANOPTES_DIR:-$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")/.." && pwd)}"
QA_HOME="${QA_HOME:-$PANOPTES_HOME/mivo-qa-cindy-mivo}"
PANOPTES_TOOLS="${PANOPTES_TOOLS:-$PANOPTES_HOME/.local/share/panoptes/tools}"
export NVM_DIR="${PANOPTES_NVM_DIR:-$PANOPTES_TOOLS/nvm}"
NVM_VERSION="v0.40.3"
NODE_MAJOR=24
MISE_BIN="${PANOPTES_MISE_BIN:-$PANOPTES_HOME/.local/bin/mise}"
export MISE_DATA_DIR="${MISE_DATA_DIR:-$PANOPTES_TOOLS/mise/data}"
MISE_NODE_VERSION="${PANOPTES_MISE_NODE_VERSION:-26.3.0}"
TARGET_REPO="${PANOPTES_TARGET_REPO:-xindong/cindy-mivo-plugin}"
AGENT_SECRET_BIN="${PANOPTES_AGENT_SECRET_BIN:-/usr/local/bin/agent-secret}"
LLM_API_KEY_SECRET="${PANOPTES_LLM_API_KEY_SECRET:-LITELLM_MIVO_CHANGELOG_API_KEY}"
export PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$QA_HOME/cache/ms-playwright}"
VENV="${ARGUS_VENV:-$QA_HOME/.venv}"
WRAPPER_SRC="$PANOPTES_DIR/scripts/chromium-linux.sh"
WRAPPER="${PANOPTES_CHROMIUM_WRAPPER:-/usr/local/bin/chromium}"
APT_PKGS=(bubblewrap jq git util-linux python3 python3-venv ca-certificates curl cron)
CRON_SRC="$PANOPTES_DIR/scripts/catch-up.cron"
CRON_FILE="${PANOPTES_CRON_FILE:-/etc/cron.d/panoptes-catch-up}"
NIGHTLY_CRON_SRC="$PANOPTES_DIR/scripts/nightly.cron"
NIGHTLY_CRON_FILE="${PANOPTES_NIGHTLY_CRON_FILE:-/etc/cron.d/panoptes-nightly}"
AUTODEPLOY_CRON_SRC="$PANOPTES_DIR/scripts/autodeploy.cron"
AUTODEPLOY_CRON_FILE="${PANOPTES_AUTODEPLOY_CRON_FILE:-/etc/cron.d/panoptes-autodeploy}"
WANT_TIMER="${PANOPTES_CATCHUP_TIMER:-1}"
WANT_NIGHTLY_TIMER="${PANOPTES_NIGHTLY_TIMER:-$WANT_TIMER}"
WANT_AUTODEPLOY_TIMER="${PANOPTES_AUTODEPLOY_TIMER:-$WANT_TIMER}"
# Shared host-wide files (chromium wrapper, optional system Node, /etc/cron.d/*) are only installed / overwritten
# from the canonical checkout; a run from a git worktree skips them (else it would re-point them).
CANONICAL_DIR="${PANOPTES_CANONICAL_DIR:-$PANOPTES_HOME/panoptes}"
is_canonical() { [[ "$(readlink -f "$PANOPTES_DIR")" == "$(readlink -f "$CANONICAL_DIR")" ]]; }
secret_names_for_cron() {
  # Note: GITHUB_PACKAGES_READ_TOKEN is intentionally NOT injected into the outer cron/argus process;
  # argus/src/runner.mjs invokes `agent-secret run GITHUB_PACKAGES_READ_TOKEN -- ...` ONLY for the setup install step.
  printf '%s' "GITHUB_PRAISE_QA_APP_ID GITHUB_PRAISE_QA_APP_KEY LITELLM_CINDY_BASE_URL $LLM_API_KEY_SECRET"
}
render_cron_template() {
  local src="$1"
  local secret_names mise_bin_dir
  secret_names="$(secret_names_for_cron)"
  mise_bin_dir="$(dirname "$MISE_BIN")"
  sed \
    -e "s#@USER@#$PANOPTES_USER#g" \
    -e "s#@PANOPTES_HOME@#$PANOPTES_HOME#g" \
    -e "s#@PANOPTES_TOOLS@#$PANOPTES_TOOLS#g" \
    -e "s#@QA_HOME@#$QA_HOME#g" \
    -e "s#@PANOPTES_DIR@#$PANOPTES_DIR#g" \
    -e "s#@TARGET_REPO@#$TARGET_REPO#g" \
    -e "s#@AGENT_SECRET_BIN@#$AGENT_SECRET_BIN#g" \
    -e "s#@SECRET_NAMES@#$secret_names#g" \
    -e "s#@LLM_API_KEY_SECRET@#$LLM_API_KEY_SECRET#g" \
    -e "s#@MISE_DATA_DIR@#$MISE_DATA_DIR#g" \
    -e "s#@MISE_BIN@#$MISE_BIN#g" \
    -e "s#@MISE_BIN_DIR@#$mise_bin_dir#g" \
    "$src"
}
render_cron() { render_cron_template "$CRON_SRC"; }
render_nightly_cron() { render_cron_template "$NIGHTLY_CRON_SRC"; }
render_autodeploy_cron() { render_cron_template "$AUTODEPLOY_CRON_SRC"; }
MANAGE_SYS_NODE="${PANOPTES_MANAGE_SYS_NODE:-0}"
SYS_NODE_VERSION="${PANOPTES_SYS_NODE_VERSION:-v24.22.0}"
SYS_NODE_DIR="${PANOPTES_SYS_NODE_DIR:-/opt/node}"
SYS_NODE_BIN_DIR="${PANOPTES_SYS_NODE_BIN_DIR:-/usr/local/bin}"
SYS_NODE_TOOLS=(node npm npx corepack)
CHECK_ONLY=""
[[ "${1:-}" == "--check" ]] && CHECK_ONLY=1

log() { echo "[bootstrap] $*" >&2; }

# ── apt with lock waiting ──────────────────────────────────────────────────────────────────────
APT_LOCK_WAIT="${PANOPTES_APT_LOCK_WAIT:-600}"     # total seconds to wait for a held apt/dpkg lock
APT_LOCK_POLL="${PANOPTES_APT_LOCK_POLL:-10}"      # seconds between retries
read -r -a APT_LOCK_FILES <<<"${PANOPTES_APT_LOCK_FILES:-/var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock /var/cache/apt/archives/lock}"
APT_DEADLINE=""
apt_lock_held() {   # 0 = some process holds an apt/dpkg lock file (fuser; absent fuser → assume free)
  command -v fuser >/dev/null || return 1
  local f; for f in "${APT_LOCK_FILES[@]}"; do [[ -e "$f" ]] && ${SUDO:-} fuser "$f" >/dev/null 2>&1 && return 0; done
  return 1
}
apt_remaining() { local r=$(( APT_DEADLINE - $(date +%s) )); (( r > 0 )) && echo "$r" || echo 0; }
# wait_apt_lock: poll until no apt/dpkg lock is held or the shared deadline passes; 0 = free
wait_apt_lock() {
  [[ -n "$APT_DEADLINE" ]] || APT_DEADLINE=$(( $(date +%s) + APT_LOCK_WAIT ))
  local said=""
  while apt_lock_held; do
    (( $(apt_remaining) > 0 )) || { log "apt/dpkg lock still held after ${APT_LOCK_WAIT}s"; return 1; }
    [[ -n "$said" ]] || { log "apt/dpkg lock held by another process; waiting up to $(apt_remaining)s"; said=1; }
    sleep "$APT_LOCK_POLL"
  done
  return 0
}
# apt_get <args…>: apt-get with DPkg::Lock::Timeout, retried while the failure is a held lock (until the deadline)
apt_get() {
  [[ -n "$APT_DEADLINE" ]] || APT_DEADLINE=$(( $(date +%s) + APT_LOCK_WAIT ))
  local out rc
  while :; do
    wait_apt_lock || true
    out=$($SUDO env DEBIAN_FRONTEND=noninteractive "${APT_GET:-apt-get}" -o "DPkg::Lock::Timeout=$(apt_remaining)" "$@" 2>&1); rc=$?
    (( rc == 0 )) && return 0
    if grep -Eqi 'could not get lock|unable to acquire the dpkg|unable to lock|is another process using it|lock-frontend' <<<"$out" \
       && (( $(apt_remaining) > 0 )); then
      log "apt-get $1: lock held, retrying in ${APT_LOCK_POLL}s ($(apt_remaining)s left)"
      sleep "$APT_LOCK_POLL"; continue
    fi
    printf '%s\n' "$out" | tail -20 >&2
    return "$rc"
  done
}
# Vixie cron (Ubuntu cron 3.0pl1) rejects the entire /etc/cron.d/* file if any command field exceeds 998 characters.
CRON_CMD_MAX_LEN=998
cron_cmd_too_long() {
  local line cmd len
  while IFS= read -r line; do
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# || "$line" =~ ^[[:space:]]*[A-Za-z_][A-Za-z0-9_]*= ]] && continue
    # /etc/cron.d/* schedule line: 5 time fields + user field + command field
    if [[ "$line" =~ ^[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+(.*)$ ]]; then
      cmd="${BASH_REMATCH[1]}"
      len=${#cmd}
      if (( len > CRON_CMD_MAX_LEN )); then
        printf '%d' "$len"
        return 0
      fi
    fi
  done
  return 1
}
install_cron_file() {
  local label="$1" src="$2" dst="$3" rendered bad_len
  is_canonical || { log "not the canonical checkout ($PANOPTES_DIR != $CANONICAL_DIR): skipping $dst"; return 0; }
  mkdir -p "$QA_HOME/argus-root/logs"
  rendered="$(render_cron_template "$src")" || return 1
  if bad_len="$(cron_cmd_too_long <<<"$rendered")"; then
    log "$label: command field is ${bad_len} chars (exceeds Vixie cron limit ${CRON_CMD_MAX_LEN}); refusing to install $dst"
    return 1
  fi
  log "$label → $dst"
  printf '%s\n' "$rendered" | ${SUDO:-} tee "$dst.tmp" >/dev/null \
    && ${SUDO:-} chmod 644 "$dst.tmp" \
    && ${SUDO:-} mv "$dst.tmp" "$dst"
}
install_catchup_timer() { install_cron_file "catch-up timer" "$CRON_SRC" "$CRON_FILE"; }
install_nightly_timer() { install_cron_file "nightly timer" "$NIGHTLY_CRON_SRC" "$NIGHTLY_CRON_FILE"; }
install_autodeploy_timer() { install_cron_file "auto-deploy timer" "$AUTODEPLOY_CRON_SRC" "$AUTODEPLOY_CRON_FILE"; }
[[ -n "${PANOPTES_BOOTSTRAP_LIB:-}" ]] && return 0 2>/dev/null   # sourced by tests: functions only
unset NPM_CONFIG_PREFIX npm_config_prefix

# Optional system Node (/opt/node + /usr/local/bin links), only when PANOPTES_MANAGE_SYS_NODE=1.
install_system_node() {
  local name="node-$SYS_NODE_VERSION-linux-x64" base="https://nodejs.org/dist/$SYS_NODE_VERSION" tmp t
  if [[ "$("$SYS_NODE_DIR/bin/node" --version 2>/dev/null)" != "$SYS_NODE_VERSION" ]]; then
    tmp=$(mktemp -d "${TMPDIR:-/tmp}/sysnode-XXXXXX") || return 1
    if ! curl -fsSL --retry 3 -o "$tmp/$name.tar.gz" "$base/$name.tar.gz" \
       || ! curl -fsSL --retry 3 -o "$tmp/SHASUMS256.txt" "$base/SHASUMS256.txt" \
       || ! (cd "$tmp" && grep " $name.tar.gz\$" SHASUMS256.txt | sha256sum -c --status) \
       || ! tar -xzf "$tmp/$name.tar.gz" -C "$tmp"; then
      log "system Node: download / checksum / extract failed"; rm -rf "$tmp"; return 1
    fi
    $SUDO rm -rf "$SYS_NODE_DIR.old" && { [[ ! -e "$SYS_NODE_DIR" ]] || $SUDO mv "$SYS_NODE_DIR" "$SYS_NODE_DIR.old"; } \
      && $SUDO mv "$tmp/$name" "$SYS_NODE_DIR" && $SUDO rm -rf "$SYS_NODE_DIR.old" || { rm -rf "$tmp"; return 1; }
    rm -rf "$tmp"
  fi
  for t in "${SYS_NODE_TOOLS[@]}"; do $SUDO ln -sfn "$SYS_NODE_DIR/bin/$t" "$SYS_NODE_BIN_DIR/$t" || return 1; done
  [[ "$("$SYS_NODE_BIN_DIR/node" --version 2>/dev/null)" == "$SYS_NODE_VERSION" ]]
}

# Argus runtime Node (>= 24): accept nvm if installed, or host Node >= 24 already on PATH (CindyCloud ships Node 24).
load_node() {
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then
    # shellcheck disable=SC1091
    . "$NVM_DIR/nvm.sh" --no-use >/dev/null 2>&1 || return 1
    nvm use --silent "$NODE_MAJOR" >/dev/null 2>&1 || return 1
  fi
  command -v node >/dev/null 2>&1 \
    && node -e "process.exit(Number(process.versions.node.split('.')[0]) >= $NODE_MAJOR ? 0 : 1)" 2>/dev/null
}

find_mise() {
  if [[ -x "$MISE_BIN" ]]; then printf '%s\n' "$MISE_BIN"; return 0; fi
  command -v mise 2>/dev/null && return 0
  return 1
}

check_mise_node() {
  local m
  m="$(find_mise)" || return 1
  if [[ -x "$MISE_DATA_DIR/installs/node/$MISE_NODE_VERSION/bin/node" ]]; then return 0; fi
  MISE_DATA_DIR="$MISE_DATA_DIR" "$m" where "node@$MISE_NODE_VERSION" >/dev/null 2>&1
}

install_gh_cli() {
  if command -v gh >/dev/null 2>&1; then return 0; fi
  local keyring="/usr/share/keyrings/githubcli-archive-keyring.gpg"
  local list="/etc/apt/sources.list.d/github-cli.list"
  $SUDO mkdir -p -m 755 /usr/share/keyrings || return 1
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | $SUDO tee "$keyring" >/dev/null || return 1
  $SUDO chmod go+r "$keyring" || return 1
  echo "deb [arch=$(dpkg --print-architecture) signed-by=$keyring] https://cli.github.com/packages stable main" \
    | $SUDO tee "$list" >/dev/null || return 1
  apt_get update -qq >/dev/null && apt_get install -y -qq gh >/dev/null
}

install_bwrap_apparmor() {
  local profile="/etc/apparmor.d/bwrap"
  [[ -d /etc/apparmor.d ]] || return 1
  cat <<'EOF' | $SUDO tee "$profile" >/dev/null
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
EOF
  $SUDO apparmor_parser -r "$profile" >/dev/null 2>&1 || return 1
  bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid true 2>/dev/null
}

# Each check prints "missing: <item> — <reason>" and returns 1 when something is missing.
check_all() {
  local bad=0 p
  for p in "${APT_PKGS[@]}"; do
    dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q 'install ok installed' || { echo "missing: apt:$p"; bad=1; }
  done
  if ! command -v bwrap >/dev/null 2>&1; then
    echo "missing: bwrap — bubblewrap not on PATH"; bad=1
  elif [[ "${PANOPTES_SKIP_BWRAP_PROBE:-0}" != "1" ]] \
       && ! bwrap --ro-bind / / --dev /dev --proc /proc --unshare-pid true 2>/dev/null; then
    echo "missing: bwrap-userns — bwrap unprivileged userns blocked (Ubuntu AppArmor needs /etc/apparmor.d/bwrap)"; bad=1
  fi
  command -v gh >/dev/null 2>&1 || { echo "missing: gh — GitHub CLI (gh) not on PATH"; bad=1; }
  if ! find_mise >/dev/null; then
    echo "missing: mise — mise not installed ($MISE_BIN or PATH; required by target repo mise.toml)"; bad=1
    echo "missing: node-$MISE_NODE_VERSION — Node $MISE_NODE_VERSION not installed in mise (MISE_DATA_DIR=$MISE_DATA_DIR)"; bad=1
  elif ! check_mise_node; then
    echo "missing: node-$MISE_NODE_VERSION — Node $MISE_NODE_VERSION not installed in mise (MISE_DATA_DIR=$MISE_DATA_DIR)"; bad=1
  fi
  local shared=1; is_canonical || shared=0
  if (( shared )); then
    cmp -s "$WRAPPER_SRC" "$WRAPPER" || { echo "missing: chromium-wrapper — $WRAPPER differs from scripts/chromium-linux.sh"; bad=1; }
  fi
  if [[ "$MANAGE_SYS_NODE" == "1" ]] && (( shared )); then
    local t ok_links=1
    [[ "$("$SYS_NODE_DIR/bin/node" --version 2>/dev/null)" == "$SYS_NODE_VERSION" ]] || ok_links=0
    for t in "${SYS_NODE_TOOLS[@]}"; do
      [[ "$(readlink "$SYS_NODE_BIN_DIR/$t" 2>/dev/null)" == "$SYS_NODE_DIR/bin/$t" && -e "$SYS_NODE_BIN_DIR/$t" ]] || ok_links=0
    done
    (( ok_links )) || { echo "missing: system-node — $SYS_NODE_DIR not Node $SYS_NODE_VERSION or $SYS_NODE_BIN_DIR/{${SYS_NODE_TOOLS[*]}} links absent"; bad=1; }
  fi
  load_node || { echo "missing: node$NODE_MAJOR — no Node >= $NODE_MAJOR on PATH or under $NVM_DIR"; bad=1; }
  if [[ ! -f "$PANOPTES_DIR/argus/node_modules/.package-lock.json" ]] \
     || [[ "$PANOPTES_DIR/argus/package-lock.json" -nt "$PANOPTES_DIR/argus/node_modules/.package-lock.json" ]]; then
    echo "missing: argus-npm — argus/node_modules absent or older than package-lock.json"; bad=1
  fi
  if ! (compgen -G "$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-*/INSTALLATION_COMPLETE" >/dev/null \
        && compgen -G "$PLAYWRIGHT_BROWSERS_PATH/chromium-*/INSTALLATION_COMPLETE" >/dev/null); then
    echo "missing: chromium — Playwright chromium browsers absent in $PLAYWRIGHT_BROWSERS_PATH"; bad=1
  fi
  local shell_bin
  shell_bin=$(compgen -G "$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-*/chrome-*/chrome-headless-shell" | sort | tail -1)
  if [[ -n "$shell_bin" ]] && ldd "$shell_bin" 2>/dev/null | grep -q 'not found'; then
    echo "missing: playwright-deps — system libraries for Playwright's chromium"; bad=1
  fi
  "$VENV/bin/python" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null \
    || { echo "missing: venv — $VENV"; bad=1; }
  [[ -d "$QA_HOME/argus-root/logs" ]] \
    || { echo "missing: qa-logs — $QA_HOME/argus-root/logs absent (required for cron log redirection)"; bad=1; }
  if (( shared )); then
    local bad_len
    if [[ "$WANT_TIMER" != 0 ]]; then
      { [[ -f "$CRON_SRC" ]] && cmp -s <(render_cron) "$CRON_FILE"; } || { echo "missing: catch-up-timer — $CRON_FILE absent or differs from scripts/catch-up.cron"; bad=1; }
      if [[ -f "$CRON_SRC" ]] && bad_len="$(render_cron | cron_cmd_too_long)"; then
        echo "missing: catch-up-timer-length — rendered command field is ${bad_len} chars (> ${CRON_CMD_MAX_LEN} cron limit)"; bad=1
      fi
    fi
    if [[ "$WANT_NIGHTLY_TIMER" != 0 ]]; then
      { [[ -f "$NIGHTLY_CRON_SRC" ]] && cmp -s <(render_nightly_cron) "$NIGHTLY_CRON_FILE"; } || { echo "missing: nightly-timer — $NIGHTLY_CRON_FILE absent or differs from scripts/nightly.cron"; bad=1; }
      if [[ -f "$NIGHTLY_CRON_SRC" ]] && bad_len="$(render_nightly_cron | cron_cmd_too_long)"; then
        echo "missing: nightly-timer-length — rendered command field is ${bad_len} chars (> ${CRON_CMD_MAX_LEN} cron limit)"; bad=1
      fi
    fi
    if [[ "$WANT_AUTODEPLOY_TIMER" != 0 ]]; then
      { [[ -f "$AUTODEPLOY_CRON_SRC" ]] && cmp -s <(render_autodeploy_cron) "$AUTODEPLOY_CRON_FILE"; } || { echo "missing: autodeploy-timer — $AUTODEPLOY_CRON_FILE absent or differs from scripts/autodeploy.cron"; bad=1; }
      if [[ -f "$AUTODEPLOY_CRON_SRC" ]] && bad_len="$(render_autodeploy_cron | cron_cmd_too_long)"; then
        echo "missing: autodeploy-timer-length — rendered command field is ${bad_len} chars (> ${CRON_CMD_MAX_LEN} cron limit)"; bad=1
      fi
    fi
    if [[ "$WANT_TIMER" != 0 || "$WANT_NIGHTLY_TIMER" != 0 || "$WANT_AUTODEPLOY_TIMER" != 0 ]]; then
      pgrep -x cron >/dev/null || { echo "missing: cron-daemon — cron is not running"; bad=1; }
    fi
  fi
  return $bad
}

if [[ -n "$CHECK_ONLY" ]]; then
  is_canonical || log "not the canonical checkout ($PANOPTES_DIR != $CANONICAL_DIR): skipping shared system files (chromium wrapper, $CRON_FILE)"
  check_all; exit $(( $? ? 2 : 0 ))
fi

# One bootstrap at a time (two runs noticing the same gap would otherwise race apt / npm)
mkdir -p "$PANOPTES_TOOLS" "$QA_HOME/cache" "$QA_HOME/argus-root/logs"
exec 7>"$PANOPTES_TOOLS/.bootstrap.lock"
flock -w 1800 7 || { log "another bootstrap is still running after 30 min"; exit 2; }

is_canonical || log "worktree run ($PANOPTES_DIR, canonical $CANONICAL_DIR): skipping shared system files (chromium wrapper, $CRON_FILE)"
MISSING=$(check_all) && { log "everything present"; exit 0; }
log "missing before install:"; printf '%s\n' "$MISSING" | sed 's/^/[bootstrap]   /' >&2
FAILED=()
SUDO=""; [[ $(id -u) -ne 0 ]] && SUDO="sudo -n"
# exact item match ("chromium" must not match "chromium-wrapper"); "apt" matches every "apt:<pkg>"
has() { grep -Eq "^missing: $1([: ]|\$)" <<<"$MISSING"; }

if has apt || has bwrap; then
  log "apt: installing ${APT_PKGS[*]}"
  if apt_get update -qq >/dev/null \
     && apt_get install -y -qq --no-install-recommends "${APT_PKGS[@]}" >/dev/null; then :
  else FAILED+=("apt install (needs passwordless sudo + network)"); fi
fi
if has bwrap-userns; then
  log "configuring AppArmor profile for bwrap unprivileged userns"
  install_bwrap_apparmor || FAILED+=("bwrap AppArmor profile")
fi
if has gh; then
  log "installing GitHub CLI (gh)"
  install_gh_cli || FAILED+=("gh cli install")
fi
if has mise; then
  log "installing mise → $MISE_BIN"
  mkdir -p "$(dirname "$MISE_BIN")" "$MISE_DATA_DIR"
  if curl -fsSL https://mise.run | MISE_INSTALL_PATH="$MISE_BIN" sh >/dev/null 2>&1; then :
  else FAILED+=("mise install"); fi
fi
if has "node-$MISE_NODE_VERSION" || has mise; then
  if m="$(find_mise)"; then
    log "mise: installing Node $MISE_NODE_VERSION → $MISE_DATA_DIR"
    mkdir -p "$MISE_DATA_DIR"
    MISE_DATA_DIR="$MISE_DATA_DIR" "$m" install "node@$MISE_NODE_VERSION" >/dev/null 2>&1 || FAILED+=("mise install node@$MISE_NODE_VERSION")
  else FAILED+=("mise unavailable for node@$MISE_NODE_VERSION"); fi
fi
if has system-node; then
  log "system Node $SYS_NODE_VERSION → $SYS_NODE_DIR (+ links in $SYS_NODE_BIN_DIR)"
  install_system_node || FAILED+=("system Node $SYS_NODE_VERSION")
fi
if has "node$NODE_MAJOR"; then
  if [[ ! -s "$NVM_DIR/nvm.sh" ]]; then
    log "nvm $NVM_VERSION → $NVM_DIR"
    rm -rf "$NVM_DIR.partial"
    git clone -q -c advice.detachedHead=false --depth 1 --branch "$NVM_VERSION" https://github.com/nvm-sh/nvm.git "$NVM_DIR.partial" \
      && mv "$NVM_DIR.partial" "$NVM_DIR" || FAILED+=("nvm clone")
  fi
  # shellcheck disable=SC1091
  if [[ -s "$NVM_DIR/nvm.sh" ]] && . "$NVM_DIR/nvm.sh" --no-use >/dev/null 2>&1; then
    log "Node $NODE_MAJOR via nvm"
    nvm install "$NODE_MAJOR" >/dev/null 2>&1 && nvm alias default "$NODE_MAJOR" >/dev/null || FAILED+=("nvm install $NODE_MAJOR")
  fi
fi
if load_node; then
  if has argus-npm; then
    log "npm ci (argus)"
    (cd "$PANOPTES_DIR/argus" && npm ci --no-audit --no-fund --loglevel=error >/dev/null) || FAILED+=("npm ci in argus")
  fi
  if has chromium || has playwright-deps; then
    PW="$PANOPTES_DIR/argus/node_modules/.bin/playwright"
    if [[ -x "$PW" ]]; then
      log "Playwright chromium → $PLAYWRIGHT_BROWSERS_PATH"
      "$PW" install chromium >/dev/null 2>&1 || FAILED+=("playwright install chromium")
      log "Playwright system deps (apt)"
      # install-deps runs apt-get itself (no lock timeout): wait for the lock first, retry while it is held
      until wait_apt_lock || true
            $SUDO env "PATH=$PATH" PLAYWRIGHT_BROWSERS_PATH="$PLAYWRIGHT_BROWSERS_PATH" "$PW" install-deps chromium >/dev/null 2>&1; do
        if apt_lock_held && (( $(apt_remaining) > 0 )); then continue; fi
        FAILED+=("playwright install-deps chromium"); break
      done
    else FAILED+=("playwright CLI missing (argus npm ci failed?)"); fi
  fi
else FAILED+=("Node $NODE_MAJOR unavailable, skipped npm / Playwright"); fi
if has chromium-wrapper; then
  $SUDO install -m 755 "$WRAPPER_SRC" "$WRAPPER" || FAILED+=("chromium wrapper install")
fi
if has catch-up-timer; then
  install_catchup_timer || FAILED+=("catch-up timer install")
fi
if has nightly-timer; then
  install_nightly_timer || FAILED+=("nightly timer install")
fi
if has autodeploy-timer; then
  install_autodeploy_timer || FAILED+=("auto-deploy timer install")
fi
if has cron-daemon || has catch-up-timer || has nightly-timer || has autodeploy-timer; then
  if ! pgrep -x cron >/dev/null; then
    log "starting cron"
    ($SUDO systemctl start cron 2>/dev/null || $SUDO cron) || FAILED+=("start cron")
  fi
fi
if has venv; then
  log "python venv → $VENV"
  python3 -m venv --clear "$VENV" >/dev/null 2>&1 || FAILED+=("python venv")
fi

if LEFT=$(check_all); then
  log "done: everything present"; exit 0
fi
log "still missing after install:"; printf '%s\n' "$LEFT" | sed 's/^/[bootstrap]   /' >&2
(( ${#FAILED[@]} )) && log "failed steps: ${FAILED[*]}"
printf '%s\n' "$LEFT"
exit 2
