import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

os.environ["TESTING"] = "1"
os.environ["MOCK_LLM"] = "1"

from fastapi.testclient import TestClient

from app.core import security
from app.main import app


class TestGitHubPush(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.bare_remote = Path(self.tmpdir.name) / "remote.git"
        self.seed_work = Path(self.tmpdir.name) / "seed"
        self.repo_name = "push_test_repo"
        self.target_dir = security.ALLOWED_REPO_DIR / self.repo_name
        if self.target_dir.exists():
            shutil.rmtree(self.target_dir, ignore_errors=True)

        # Create bare remote & initial commit
        subprocess.run(["git", "init", "--bare", str(self.bare_remote)], check=True, capture_output=True)
        subprocess.run(["git", "clone", str(self.bare_remote), str(self.seed_work)], check=True, capture_output=True)
        (self.seed_work / "app.py").write_text("print('buggy')\n", encoding="utf-8")
        subprocess.run(["git", "add", "-A"], cwd=str(self.seed_work), check=True, capture_output=True)
        subprocess.run(
            ["git", "-c", "user.name=Init", "-c", "user.email=init@test.local", "commit", "-m", "initial"],
            cwd=str(self.seed_work),
            check=True,
            capture_output=True,
        )
        subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=str(self.seed_work), check=True, capture_output=True)

        # Clone into sandboxed workspace
        subprocess.run(["git", "clone", "--branch", "main", str(self.bare_remote), str(self.target_dir)], check=True, capture_output=True)

    def tearDown(self):
        if self.target_dir.exists():
            shutil.rmtree(self.target_dir, ignore_errors=True)
        self.tmpdir.cleanup()

    def test_git_status_and_push_commits_to_remote(self):
        # Simulate an automated Preflight fix on disk
        (self.target_dir / "app.py").write_text("print('fixed')\n", encoding="utf-8")

        with patch("app.core.security.ALLOW_UNAUTHENTICATED", True), \
             patch("app.main.authorize_repo", return_value=self.repo_name):
            client = TestClient(app)

            st_res = client.get(f"/api/v1/repos/{self.repo_name}/git/status")
            self.assertEqual(st_res.status_code, 200)
            st_data = st_res.json()
            self.assertTrue(st_data["is_git_repo"])
            self.assertEqual(st_data["branch"], "main")
            self.assertEqual(st_data["changed_count"], 1)
            self.assertEqual(st_data["changed_files"][0]["path"], "app.py")

            # Local filesystem remote is rejected by sanitize_git_url in production
            blocked_res = client.post(
                f"/api/v1/repos/{self.repo_name}/git/push",
                json={"commit_message": "fix: automated preflight patch", "branch": "main"},
            )
            self.assertEqual(blocked_res.status_code, 400)

            with patch("app.core.cloner.sanitize_git_url", side_effect=lambda url, token=None: url):
                push_res = client.post(
                    f"/api/v1/repos/{self.repo_name}/git/push",
                    json={"commit_message": "fix: automated preflight patch", "branch": "main"},
                )
            self.assertEqual(push_res.status_code, 200)
            push_data = push_res.json()
            self.assertEqual(push_data["status"], "success")
            self.assertTrue(push_data["committed"])
            self.assertEqual(push_data["branch"], "main")

        # Verify the commit actually landed in the bare remote
        log_proc = subprocess.run(
            ["git", "log", "main", "-1", "--pretty=%s"],
            cwd=str(self.bare_remote),
            check=True,
            capture_output=True,
            text=True,
        )
        self.assertEqual(log_proc.stdout.strip(), "fix: automated preflight patch")


if __name__ == "__main__":
    unittest.main()
