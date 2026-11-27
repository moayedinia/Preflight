import os
import unittest
from unittest.mock import patch, MagicMock

os.environ["TESTING"] = "1"
os.environ["MOCK_LLM"] = "1"

from app.core.atlassian_mcp import (
    get_atlassian_config,
    set_atlassian_config,
    test_atlassian_connection as probe_atlassian_connection,
    fetch_jira_version_issues,
    fetch_bitbucket_pr_diff,
    audit_bitbucket_pr_with_preflight,
    post_bitbucket_pr_comment,
    publish_confluence_report
)


class TestAtlassianMcpIntegration(unittest.TestCase):
    def setUp(self):
        # Reset config to clean testing state
        set_atlassian_config(
            site_url="https://test-company.atlassian.net",
            user_email="tester@test-company.com",
            api_token="test-api-token-secret-123456",
            mcp_url="https://mcp.atlassian.com/v2/mcp"
        )

    def test_get_and_set_atlassian_config(self):
        cfg = get_atlassian_config()
        self.assertEqual(cfg["site_url"], "https://test-company.atlassian.net")
        self.assertEqual(cfg["user_email"], "tester@test-company.com")
        self.assertTrue(cfg["has_token"])
        self.assertTrue(cfg["is_configured"])
        self.assertNotIn("test-api-token-secret-123456", cfg["masked_token"])
        self.assertIn("...", cfg["masked_token"])

    def test_test_atlassian_connection_test_mode(self):
        connected, msg, meta = probe_atlassian_connection()
        self.assertTrue(connected)
        self.assertIn("connected", msg.lower())
        self.assertIn("Jira", meta.get("supported_products", []))
        self.assertIn("Bitbucket", meta.get("supported_products", []))

    def test_fetch_jira_version_issues(self):
        issues = fetch_jira_version_issues("PROJ", "Release 2.4")
        self.assertIsInstance(issues, list)
        self.assertGreater(len(issues), 0)
        first = issues[0]
        self.assertIn("key", first)
        self.assertIn("summary", first)
        self.assertIn("status", first)

    def test_fetch_bitbucket_pr_diff(self):
        diff = fetch_bitbucket_pr_diff("my-workspace", "my-repo", "42")
        self.assertIn("diff --git", diff)

    def test_audit_bitbucket_pr_with_preflight(self):
        res = audit_bitbucket_pr_with_preflight("my-workspace", "my-repo", "42")
        self.assertEqual(res["workspace"], "my-workspace")
        self.assertEqual(res["repo_slug"], "my-repo")
        self.assertEqual(res["pull_request_id"], "42")
        self.assertIn("readiness_score", res)
        self.assertIn("verdict_state", res)
        self.assertIn("defects", res)
        self.assertGreater(res["findings_count"], 0)

    def test_post_bitbucket_pr_comment(self):
        res = post_bitbucket_pr_comment("my-workspace", "my-repo", "42", "Preflight audit passed.")
        self.assertEqual(res["status"], "success")
        self.assertTrue(res["posted"])

    def test_publish_confluence_report(self):
        res = publish_confluence_report("DEV", "Release 2.4 Readiness", "# Report\nScore: 95")
        self.assertEqual(res["status"], "success")
        self.assertTrue(res["published"])
        self.assertIn("pages", res["url"])

    def test_fastapi_atlassian_endpoints(self):
        from fastapi.testclient import TestClient
        from app.main import app

        with patch("app.core.security.ALLOW_UNAUTHENTICATED", True):
            client = TestClient(app)

            # 1. GET /api/v1/atlassian/config
            res_cfg = client.get("/api/v1/atlassian/config")
            self.assertEqual(res_cfg.status_code, 200)
            self.assertTrue(res_cfg.json()["is_configured"])

            # 2. POST /api/v1/atlassian/config
            res_up = client.post("/api/v1/atlassian/config", json={
                "site_url": "https://custom-site.atlassian.net",
                "user_email": "lead@company.com",
                "api_token": "token-998877",
                "mcp_url": "https://mcp.atlassian.com/v2/mcp"
            })
            self.assertEqual(res_up.status_code, 200)
            self.assertEqual(res_up.json()["config"]["site_url"], "https://custom-site.atlassian.net")

            # 3. POST /api/v1/atlassian/test
            res_test = client.post("/api/v1/atlassian/test")
            self.assertEqual(res_test.status_code, 200)
            self.assertTrue(res_test.json()["connected"])

            # 4. POST /api/v1/atlassian/audit-pr
            res_pr = client.post("/api/v1/atlassian/audit-pr", json={
                "workspace": "team-ws",
                "repo_slug": "api-repo",
                "pull_request_id": "10",
                "post_comment": False
            })
            self.assertEqual(res_pr.status_code, 200)
            self.assertEqual(res_pr.json()["pull_request_id"], "10")

            # 5. POST /api/v1/atlassian/audit-release
            res_rel = client.post("/api/v1/atlassian/audit-release", json={
                "project_key": "PROJ",
                "version_id": "Release 3.0"
            })
            self.assertEqual(res_rel.status_code, 200)
            self.assertIn("issues", res_rel.json())

            # 6. POST /api/v1/atlassian/publish-confluence
            res_conf = client.post("/api/v1/atlassian/publish-confluence", json={
                "space_key": "DOCS",
                "title": "Release 3.0 Signoff",
                "markdown_content": "# Signoff\nAll green."
            })
            self.assertEqual(res_conf.status_code, 200)
            self.assertTrue(res_conf.json()["published"])

    def test_atlassian_tools_in_mcp_server(self):
        from app.mcp_server import execute_mcp_tool

        # 1. atlassian_audit_bitbucket_pr
        res_pr = execute_mcp_tool("atlassian_audit_bitbucket_pr", {
            "workspace": "test-ws",
            "repo_slug": "core-app",
            "pull_request_id": "99",
            "post_comment": False
        })
        self.assertEqual(res_pr["tool_name"], "atlassian_audit_bitbucket_pr")
        self.assertIn("Preflight Bitbucket PR Audit", res_pr["result"])

        # 2. atlassian_audit_jira_release
        res_rel = execute_mcp_tool("atlassian_audit_jira_release", {
            "project_key": "APP",
            "version_id": "v1.0"
        })
        self.assertEqual(res_rel["tool_name"], "atlassian_audit_jira_release")
        self.assertIn("Preflight Jira Release Gate", res_rel["result"])

        # 3. atlassian_publish_to_confluence
        res_conf = execute_mcp_tool("atlassian_publish_to_confluence", {
            "space_key": "ENG",
            "title": "v1.0 Report",
            "report_markdown": "Audit passed"
        })
        self.assertEqual(res_conf["tool_name"], "atlassian_publish_to_confluence")
        self.assertIn("Successfully published", res_conf["result"])


if __name__ == "__main__":
    unittest.main()
