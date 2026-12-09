#!/usr/bin/env python3
"""CindyCloud standalone auto-update for panoptes (PraiseZhu/panoptes#339).

Why a standalone script instead of pi/bin/opsdeploy.py:
  Pi line (fleet-mode, pi-call sync, pi-fallback.cron, Slack DMs) retired with the legacy QA box and is not migrated
  to CindyCloud. This script keeps only the guarded fast-forward and `panoptes/deployed` commit status.

Guards (all fail-closed):
  1. Checked-out branch is `main` and tracked working tree is clean.
  2. `git fetch origin main` succeeds and `origin/main` is strictly ahead of `HEAD`.
  3. GitHub Actions workflow runs for `origin/main` SHA are non-empty, all completed with success/skipped,
     and at least one succeeded (queried with the Praise QA App installation token from env).
  4. Both QA locks (`$QA_HOME/argus-root/catch-up.lock` and `nightly.lock`) are idle and held during
     `git merge --ff-only origin/main`.
  5. After fast-forward, publishes commit status `panoptes/deployed` on the deployed SHA via Praise QA App.
"""
import argparse
import datetime
import fcntl
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.realpath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "pi", "bin"))
import deploy_status  # noqa: E402
import ghtoken  # noqa: E402

CST = datetime.timezone(datetime.timedelta(hours=8))
DEFAULT_REPO = "PraiseZhu/panoptes"


def _now_cst():
    return datetime.datetime.now(CST)


def _git(repo_dir, *args, timeout=120):
    r = subprocess.run(
        ["git", "-C", repo_dir, *args],
        capture_output=True,
        text=True,
        timeout=timeout,
    )
    return r.returncode, (r.stdout or "").strip(), (r.stderr or "").strip()


def fetch_ci_runs(repo, sha, token, api_base=None, urlopen=urllib.request.urlopen):
    base = (api_base or ghtoken._api()).rstrip("/")
    url = f"{base}/repos/{repo}/actions/runs?head_sha={sha}&per_page=100"
    req = urllib.request.Request(
        url,
        method="GET",
        headers={
            "Authorization": f"token {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "panoptes-auto-deploy",
        },
    )
    with urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    runs = data.get("workflow_runs")
    return runs if isinstance(runs, list) else []


def ci_all_green(runs):
    if not runs:
        return False, "no_runs"
    has_success = False
    for r in runs:
        status = r.get("status")
        conclusion = r.get("conclusion")
        if status != "completed" or conclusion not in ("success", "skipped"):
            return False, f"{r.get('name') or 'run'}:{conclusion or status}"
        if conclusion == "success":
            has_success = True
    if not has_success:
        return False, "no_success_run"
    return True, "ok"


def _append_log(log_path, line):
    try:
        os.makedirs(os.path.dirname(log_path), exist_ok=True)
        ts = _now_cst().isoformat(timespec="seconds")
        with open(log_path, "a", encoding="utf-8") as fh:
            fh.write(f"[{ts}] {ghtoken.mask(line)}\n")
    except OSError:
        pass


def auto_deploy(
    panoptes_dir=None,
    qa_home=None,
    repo=None,
    *,
    git_fn=_git,
    token_info_fn=None,
    ci_runs_fn=None,
    publish_fn=None,
):
    repo_dir = panoptes_dir or os.environ.get("PANOPTES_DIR") or ROOT
    data_dir = qa_home or os.environ.get("QA_HOME") or os.path.expanduser("~/mivo-qa-cindy-mivo")
    target_repo = repo or os.environ.get("PANOPTES_DEPLOY_REPO") or DEFAULT_REPO
    log_path = os.path.join(data_dir, "argus-root", "logs", "auto-deploy.log")

    def finish(result):
        if result["action"] != "noop":
            _append_log(log_path, f"action={result['action']} reason={result.get('reason', '')}")
        return result

    lock_dir = os.path.join(data_dir, "argus-root")
    os.makedirs(lock_dir, exist_ok=True)
    deploy_lock = open(os.path.join(lock_dir, "auto-deploy.lock"), "a", encoding="utf-8")
    try:
        try:
            fcntl.flock(deploy_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return finish({"action": "skip", "reason": "deploy_busy"})

        rc, branch, err = git_fn(repo_dir, "rev-parse", "--abbrev-ref", "HEAD")
        if rc != 0 or branch != "main":
            return finish({"action": "skip", "reason": f"not_on_main:{branch or err}"})

        rc, dirty, _ = git_fn(repo_dir, "status", "--porcelain", "--untracked-files=no")
        if rc != 0 or dirty:
            return finish({"action": "skip", "reason": "dirty_tree"})

        rc, _, err = git_fn(repo_dir, "fetch", "-q", "origin", "main")
        if rc != 0:
            return finish({"action": "error", "reason": f"fetch_failed:{err[:120]}"})

        rc1, head, _ = git_fn(repo_dir, "rev-parse", "HEAD")
        rc2, target, _ = git_fn(repo_dir, "rev-parse", "origin/main")
        if rc1 != 0 or rc2 != 0 or not head or not target:
            return finish({"action": "error", "reason": "rev_parse_failed"})
        if head == target:
            return {"action": "noop", "reason": "up_to_date", "old_sha": head, "new_sha": target}

        rc, _, _ = git_fn(repo_dir, "merge-base", "--is-ancestor", "HEAD", target)
        if rc != 0:
            return finish({"action": "error", "reason": "diverged", "old_sha": head, "new_sha": target})

        get_tok = token_info_fn or (lambda: ghtoken.token_info(target_repo))
        try:
            tok_info = get_tok()
        except Exception as e:
            return finish({"action": "error", "reason": f"no_credential:{e.__class__.__name__}", "old_sha": head, "new_sha": target})

        get_runs = ci_runs_fn or (lambda sha, tok: fetch_ci_runs(target_repo, sha, tok))
        try:
            runs = get_runs(target, tok_info["token"])
        except urllib.error.HTTPError as e:
            if e.code == 401:
                try:
                    ghtoken.invalidate(target_repo)
                except Exception:
                    pass
                try:
                    tok_info = get_tok()
                    runs = get_runs(target, tok_info["token"])
                except Exception as e2:
                    return finish({"action": "error", "reason": f"ci_query_failed:{e2.__class__.__name__}", "old_sha": head, "new_sha": target})
            else:
                return finish({"action": "error", "reason": f"ci_query_failed:HTTPError_{e.code}", "old_sha": head, "new_sha": target})
        except Exception as e:
            return finish({"action": "error", "reason": f"ci_query_failed:{e.__class__.__name__}", "old_sha": head, "new_sha": target})

        ok_ci, ci_why = ci_all_green(runs)
        if not ok_ci:
            return finish({"action": "skip", "reason": f"ci_not_green:{ci_why}", "old_sha": head, "new_sha": target})

        held = []
        try:
            for lock_name in ("catch-up.lock", "nightly.lock"):
                fh = open(os.path.join(lock_dir, lock_name), "a", encoding="utf-8")
                try:
                    fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    fh.close()
                    return finish({"action": "skip", "reason": f"qa_busy:{lock_name}", "old_sha": head, "new_sha": target})
                held.append(fh)
            # Fast-forward ONLY to the exact CI-verified `target` SHA (never symbolic `origin/main`,
            # which an overlapping `git fetch` could have advanced to an unverified commit).
            rc, _, err = git_fn(repo_dir, "merge", "-q", "--ff-only", target)
            rc_after, deployed_sha, _ = git_fn(repo_dir, "rev-parse", "HEAD") if rc == 0 else (1, "", "")
        finally:
            for fh in held:
                try:
                    fh.close()
                except OSError:
                    pass

        if rc != 0:
            return finish({"action": "error", "reason": f"ff_only_failed:{err[:120]}", "old_sha": head, "new_sha": target})
        if rc_after != 0 or deployed_sha != target:
            return finish({"action": "error", "reason": f"unexpected_head:{deployed_sha or 'unknown'}!=expected:{target}", "old_sha": head, "new_sha": deployed_sha or target})

        pub = publish_fn or (lambda sha: _publish_status(target_repo, sha, tok_info))
        status_ok, status_why = pub(deployed_sha)
        res = {
            "action": "deployed",
            "old_sha": head,
            "new_sha": deployed_sha,
            "status_published": bool(status_ok),
            "status_reason": status_why,
            "reason": f"{head[:7]}->{deployed_sha[:7]} status={'ok' if status_ok else status_why}",
        }
        return finish(res)
    finally:
        try:
            deploy_lock.close()
        except OSError:
            pass


def _publish_status(target_repo, sha, tok_info):
    if target_repo == deploy_status.REPO:
        return deploy_status.publish(sha, token_info=lambda: tok_info)
    if not isinstance(sha, str) or not deploy_status.SHA_RE.match(sha):
        return False, "bad_sha"
    perms = tok_info.get("permissions") or {}
    if perms and perms.get("statuses") != "write":
        return False, "no_statuses_permission"
    payload = {"state": "success", "context": deploy_status.CONTEXT, "description": deploy_status.describe()}
    try:
        code = deploy_status._post(f"{ghtoken._api()}/repos/{target_repo}/statuses/{sha}", tok_info["token"], payload)
    except urllib.error.HTTPError as e:
        if e.code == 401:
            try:
                ghtoken.invalidate(target_repo)
            except Exception:
                pass
        return False, f"http_{e.code}"
    except (urllib.error.URLError, OSError):
        return False, "network_error"
    return (True, None) if code == 201 else (False, f"http_{code}")


def main(argv=None):
    ap = argparse.ArgumentParser(description="CindyCloud auto-deploy for panoptes (ff-only on green CI when idle)")
    ap.add_argument("--panoptes-dir", default=None)
    ap.add_argument("--qa-home", default=None)
    ap.add_argument("--repo", default=None)
    ap.add_argument("--json", action="store_true", help="print result JSON on stdout")
    args = ap.parse_args(argv)
    res = auto_deploy(panoptes_dir=args.panoptes_dir, qa_home=args.qa_home, repo=args.repo)
    if args.json:
        print(json.dumps(res, ensure_ascii=False))
    elif res["action"] != "noop":
        print(f"[auto-deploy] {res['action']}: {res.get('reason', '')}")
    return 1 if res["action"] == "error" else 0


if __name__ == "__main__":
    sys.exit(main())
