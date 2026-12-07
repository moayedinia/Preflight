import os
import tempfile
import unittest
from pathlib import Path

os.environ["TESTING"] = "1"
os.environ["MOCK_LLM"] = "1"

from fastapi.testclient import TestClient

from app.core import auth, database
from app.core.llm import get_llm_config, normalize_llm_base_url, set_llm_config
from app.main import app


class TestJudgeAccount(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.orig_db_path = database.DB_PATH
        database.DB_PATH = Path(self.tmpdir.name) / "test_judge.db"
        database.init_db()
        # Reset LLM config before test
        set_llm_config("https://api.openai.com/v1", "gpt-4o-mini", "")

    def tearDown(self):
        database.DB_PATH = self.orig_db_path
        self.tmpdir.cleanup()

    def test_normalize_openrouter_chat_completions_url(self):
        self.assertEqual(
            normalize_llm_base_url("https://openrouter.ai/api/v1/chat/completions"),
            "https://openrouter.ai/api/v1",
        )

    def test_judge_account_seed_and_login_applies_openrouter_defaults(self):
        from unittest.mock import patch
        client = TestClient(app)
        with patch.object(auth, "JUDGE_PASSWORD", "TestOnlyStrongPass!2026"), \
             patch.object(auth, "JUDGE_LLM_API_KEY", "test-openrouter-key-for-unit-test"):
            created = auth.ensure_judge_account()
            self.assertEqual(created["username"], "judge")

            # Idempotent second call
            second = auth.ensure_judge_account()
            self.assertEqual(second["username"], "judge")

            res = client.post(
                "/api/v1/auth/login",
                json={"username": "judge", "password": "TestOnlyStrongPass!2026"},
            )
        self.assertEqual(res.status_code, 200)
        self.assertEqual(res.json()["user"]["username"], "judge")

        cfg = get_llm_config()
        self.assertEqual(cfg["base_url"], "https://openrouter.ai/api/v1")
        self.assertEqual(cfg["model"], "deepseek/deepseek-v4.1-flash")
        self.assertEqual(cfg["api_key"], "test-openrouter-key-for-unit-test")


if __name__ == "__main__":
    unittest.main()
