#!/usr/bin/env python3
"""SC5 unit tests for scripts/auto-deploy.py (CindyCloud standalone auto-update + panoptes/deployed status)."""
import fcntl
import importlib.util
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(ROOT, "pi", "bin"))

spec = importlib.util.spec_from_file_location("auto_deploy", os.path.join(ROOT, "scripts", "auto-deploy.py"))
AD = importlib.util.module_from_spec(spec)
spec.loader.exec_module(AD)

import deploy_status as DS  # noqa: E402

FAKE_TOK = "ghs_" + "A" * 36


def run_git(cwd, *args):
    r = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, check=True)
    return r.stdout.strip()


class TestAutoDeploy(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="panoptes-autodeploy-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.origin = os.path.join(self.tmp, "origin.git")
        self.work = os.path.join(self.tmp, "work")
        self.author = os.path.join(self.tmp, "author")
        self.qa = os.path.join(self.tmp, "qa")
        os.makedirs(self.qa)

        subprocess.run(["git", "init", "--bare", "-b", "main", self.origin], check=True, capture_output=True)
        subprocess.run(["git", "clone", self.origin, self.author], check=True, capture_output=True)
        run_git(self.author, "config", "user.email", "test@example.com")
        run_git(self.author, "config", "user.name", "Test")
        with open(os.path.join(self.author, "a.txt"), "w") as f:
            f.write("v1\n")
        run_git(self.author, "add", "a.txt")
        run_git(self.author, "-c", "commit.gpgsign=false", "commit", "-m", "v1")
        run_git(self.author, "push", "-u", "origin", "main")
        self.sha1 = run_git(self.author, "rev-parse", "HEAD")

        subprocess.run(["git", "clone", "-b", "main", self.origin, self.work], check=True, capture_output=True)
        run_git(self.work, "config", "user.email", "test@example.com")
        run_git(self.work, "config", "user.name", "Test")

    def push_v2(self):
        with open(os.path.join(self.author, "a.txt"), "w") as f:
            f.write("v2\n")
        run_git(self.author, "add", "a.txt")
        run_git(self.author, "-c", "commit.gpgsign=false", "commit", "-m", "v2")
        run_git(self.author, "push", "origin", "main")
        return run_git(self.author, "rev-parse", "HEAD")

    def tok_info(self):
        return {"token": FAKE_TOK, "permissions": {"statuses": "write"}}

    def test_noop_when_up_to_date(self):
        published = []
        res = AD.auto_deploy(
            panoptes_dir=self.work,
            qa_home=self.qa,
            token_info_fn=self.tok_info,
            ci_runs_fn=lambda sha, tok: [{"name": "CI", "status": "completed", "conclusion": "success"}],
            publish_fn=lambda sha: published.append(sha) or (True, None),
        )
        self.assertEqual(res["action"], "noop")
        self.assertEqual(published, [])

    def test_deploys_on_green_ci_when_idle_and_publishes_status(self):
        sha2 = self.push_v2()
        posts = []

        def fake_post(url, token, payload, timeout=30):
            posts.append((url, token, payload))
            return 201

        with mock.patch.object(DS, "_post", fake_post), mock.patch.object(DS.socket, "gethostname", lambda: "cindy-cloud"):
            res = AD.auto_deploy(
                panoptes_dir=self.work,
                qa_home=self.qa,
                token_info_fn=self.tok_info,
                ci_runs_fn=lambda sha, tok: [
                    {"name": "CI", "status": "completed", "conclusion": "success"},
                    {"name": "Optional", "status": "completed", "conclusion": "skipped"},
                ],
            )
        self.assertEqual(res["action"], "deployed")
        self.assertEqual(res["old_sha"], self.sha1)
        self.assertEqual(res["new_sha"], sha2)
        self.assertTrue(res["status_published"])
        self.assertEqual(run_git(self.work, "rev-parse", "HEAD"), sha2)
        self.assertEqual(len(posts), 1)
        url, token, payload = posts[0]
        self.assertTrue(url.endswith(f"/repos/PraiseZhu/panoptes/statuses/{sha2}"))
        self.assertEqual(token, FAKE_TOK)
        self.assertEqual(payload["context"], "panoptes/deployed")
        self.assertEqual(payload["state"], "success")
        self.assertIn("cindy-cloud", payload["description"])
        log_file = os.path.join(self.qa, "argus-root", "logs", "auto-deploy.log")
        self.assertTrue(os.path.exists(log_file))
        with open(log_file, encoding="utf-8") as log_fh:
            self.assertNotIn(FAKE_TOK, log_fh.read())

    def test_skips_when_ci_not_green(self):
        self.push_v2()
        for bad_runs in (
            [],
            [{"name": "CI", "status": "in_progress", "conclusion": None}],
            [{"name": "CI", "status": "completed", "conclusion": "failure"}],
            [{"name": "CI", "status": "completed", "conclusion": "skipped"}],
        ):
            res = AD.auto_deploy(
                panoptes_dir=self.work,
                qa_home=self.qa,
                token_info_fn=self.tok_info,
                ci_runs_fn=lambda sha, tok, runs=bad_runs: runs,
                publish_fn=lambda sha: self.fail("must not publish when CI not green"),
            )
            self.assertEqual(res["action"], "skip", bad_runs)
            self.assertTrue(res["reason"].startswith("ci_not_green:"), res)
            self.assertEqual(run_git(self.work, "rev-parse", "HEAD"), self.sha1)

    def test_skips_when_qa_lock_held(self):
        self.push_v2()
        lock_dir = os.path.join(self.qa, "argus-root")
        os.makedirs(lock_dir, exist_ok=True)
        for lock_name in ("nightly.lock", "catch-up.lock"):
            with open(os.path.join(lock_dir, lock_name), "a") as fh:
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
                try:
                    res = AD.auto_deploy(
                        panoptes_dir=self.work,
                        qa_home=self.qa,
                        token_info_fn=self.tok_info,
                        ci_runs_fn=lambda sha, tok: [{"name": "CI", "status": "completed", "conclusion": "success"}],
                        publish_fn=lambda sha: self.fail("must not publish while lock held"),
                    )
                finally:
                    fcntl.flock(fh, fcntl.LOCK_UN)
            self.assertEqual(res["action"], "skip")
            self.assertEqual(res["reason"], f"qa_busy:{lock_name}")
            self.assertEqual(run_git(self.work, "rev-parse", "HEAD"), self.sha1)

    def test_skips_when_dirty_or_not_on_main(self):
        self.push_v2()
        with open(os.path.join(self.work, "a.txt"), "w") as f:
            f.write("dirty\n")
        res = AD.auto_deploy(panoptes_dir=self.work, qa_home=self.qa, token_info_fn=self.tok_info)
        self.assertEqual(res["action"], "skip")
        self.assertEqual(res["reason"], "dirty_tree")

        run_git(self.work, "checkout", "--", "a.txt")
        run_git(self.work, "checkout", "-b", "other")
        res = AD.auto_deploy(panoptes_dir=self.work, qa_home=self.qa, token_info_fn=self.tok_info)
        self.assertEqual(res["action"], "skip")
        self.assertTrue(res["reason"].startswith("not_on_main:"))

    def test_retries_once_and_invalidates_token_on_401(self):
        sha2 = self.push_v2()
        invalidated = []
        calls = {"tok": 0, "runs": 0}

        def get_tok():
            calls["tok"] += 1
            return {"token": f"{FAKE_TOK}_{calls['tok']}", "permissions": {"statuses": "write"}}

        def get_runs(sha, tok):
            calls["runs"] += 1
            if calls["runs"] == 1:
                raise urllib.error.HTTPError("https://api.github.com/...", 401, "Unauthorized", {}, None)
            return [{"name": "CI", "status": "completed", "conclusion": "success"}]

        with mock.patch.object(AD.ghtoken, "invalidate", lambda repo: invalidated.append(repo)):
            res = AD.auto_deploy(
                panoptes_dir=self.work,
                qa_home=self.qa,
                token_info_fn=get_tok,
                ci_runs_fn=get_runs,
                publish_fn=lambda sha: (True, None),
            )
        self.assertEqual(res["action"], "deployed")
        self.assertEqual(res["new_sha"], sha2)
        self.assertEqual(invalidated, ["PraiseZhu/panoptes"])
        self.assertEqual(calls, {"tok": 2, "runs": 2})

    def test_fast_forwards_only_to_verified_sha_even_if_origin_main_advances(self):
        sha2 = self.push_v2()
        published = []

        def ci_runs_with_concurrent_origin_advance(sha, tok):
            self.assertEqual(sha, sha2)
            # Simulate an overlapping `git fetch` advancing origin/main to an unverified sha3
            with open(os.path.join(self.author, "a.txt"), "w") as f:
                f.write("v3-unverified\n")
            run_git(self.author, "add", "a.txt")
            run_git(self.author, "-c", "commit.gpgsign=false", "commit", "-m", "v3-unverified")
            run_git(self.author, "push", "origin", "main")
            run_git(self.work, "fetch", "-q", "origin", "main")
            return [{"name": "CI", "status": "completed", "conclusion": "success"}]

        res = AD.auto_deploy(
            panoptes_dir=self.work,
            qa_home=self.qa,
            token_info_fn=self.tok_info,
            ci_runs_fn=ci_runs_with_concurrent_origin_advance,
            publish_fn=lambda sha: published.append(sha) or (True, None),
        )
        sha3 = run_git(self.work, "rev-parse", "origin/main")
        self.assertNotEqual(sha2, sha3)
        self.assertEqual(res["action"], "deployed")
        self.assertEqual(res["new_sha"], sha2)
        self.assertEqual(run_git(self.work, "rev-parse", "HEAD"), sha2, "must NOT fast-forward to unverified origin/main sha3")
        self.assertEqual(published, [sha2])

    def test_skips_when_another_auto_deploy_holds_deploy_lock(self):
        self.push_v2()
        lock_dir = os.path.join(self.qa, "argus-root")
        os.makedirs(lock_dir, exist_ok=True)
        with open(os.path.join(lock_dir, "auto-deploy.lock"), "a") as fh:
            fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
            try:
                res = AD.auto_deploy(
                    panoptes_dir=self.work,
                    qa_home=self.qa,
                    token_info_fn=self.tok_info,
                    ci_runs_fn=lambda sha, tok: self.fail("must not query CI while deploy lock held"),
                    publish_fn=lambda sha: self.fail("must not publish while deploy lock held"),
                )
            finally:
                fcntl.flock(fh, fcntl.LOCK_UN)
        self.assertEqual(res["action"], "skip")
        self.assertEqual(res["reason"], "deploy_busy")
        self.assertEqual(run_git(self.work, "rev-parse", "HEAD"), self.sha1)


if __name__ == "__main__":
    unittest.main()
