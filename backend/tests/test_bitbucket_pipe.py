import hashlib
import hmac
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, MagicMock

PIPE_PATH = Path(__file__).resolve().parents[2] / "bitbucket-pipe" / "pipe.py"
spec = importlib.util.spec_from_file_location("preflight_pipe", str(PIPE_PATH))
pipe = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pipe)


class TestBitbucketPipe(unittest.TestCase):
    def test_scan_detects_red_blockers_and_fingerprints(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            (Path(tmpdir) / "config.py").write_text(
                'STRIPE_API_KEY = "sk_live_1234567890abcdef1234"\n',
                encoding="utf-8",
            )
            (Path(tmpdir) / "routes.py").write_text(
                '@app.post("/admin/refund")\ndef admin_refund():\n    return {"ok": True}\n',
                encoding="utf-8",
            )

            findings = pipe.scan_repository_red_tier(tmpdir)
            ids = {f["defect_id"] for f in findings}
            self.assertIn("RED-01", ids)
            self.assertIn("RED-02", ids)
            for f in findings:
                self.assertEqual(len(f["fingerprint"]), 16)
                self.assertEqual(f["tier"], "red")

            # Deterministic fingerprint check
            findings_again = pipe.scan_repository_red_tier(tmpdir)
            self.assertEqual(
                [f["fingerprint"] for f in findings],
                [f["fingerprint"] for f in findings_again],
            )

    def test_auth_guarded_admin_route_is_not_flagged(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            (Path(tmpdir) / "routes.py").write_text(
                '@app.post("/admin/refund")\ndef admin_refund(user=Depends(require_admin)):\n    return {"ok": True}\n',
                encoding="utf-8",
            )
            findings = pipe.scan_repository_red_tier(tmpdir)
            self.assertEqual(len(findings), 0)

    def test_sql_injection_detected_in_bad_fix(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            (Path(tmpdir) / "routes.py").write_text(
                '@app.post("/admin/refund")\ndef admin_refund(user=Depends(require_admin)):\n'
                '    cursor.execute(f"SELECT * FROM refunds WHERE id={order_id}")\n',
                encoding="utf-8",
            )
            findings = pipe.scan_repository_red_tier(tmpdir)
            self.assertEqual(len(findings), 1)
            self.assertEqual(findings[0]["defect_id"], "RED-03")
            self.assertEqual(findings[0]["file"], "routes.py")

    def test_code_insights_payload_and_annotations(self):
        findings = [
            {
                "defect_id": "RED-01",
                "rule": "Leaked API keys",
                "file": "config.py",
                "line": 1,
                "fingerprint": "abcd1234efgh5678",
                "explanation": "Hardcoded key",
                "repair_prompt": "Use env vars",
            }
        ]
        report, annotations = pipe.build_code_insights_payload(findings, True, "abc123456789")
        self.assertEqual(report["result"], "FAILED")
        self.assertEqual(len(annotations), 1)
        self.assertEqual(annotations[0]["path"], "config.py")
        self.assertEqual(annotations[0]["line"], 1)
        self.assertEqual(annotations[0]["severity"], "CRITICAL")

    def test_hmac_signature_and_retries(self):
        payload = {"commit_hash": "abc123", "findings": []}
        secret = "super-secret-key"

        mock_fail = MagicMock(ok=False, status_code=503, text="Service Unavailable")
        mock_ok = MagicMock(ok=True, status_code=200)
        mock_ok.json.return_value = {"status": "processed"}

        with patch.object(pipe.requests, "post", side_effect=[mock_fail, mock_ok]) as mock_post:
            ok, data = pipe.send_to_forge_webtrigger(
                "https://example.atlassian.net/webtrigger",
                secret,
                payload,
                max_retries=3,
                backoff_seconds=0.01,
            )
            self.assertTrue(ok)
            self.assertEqual(data["status"], "processed")
            self.assertEqual(mock_post.call_count, 2)

            # Verify HMAC header matches raw body
            _, kwargs = mock_post.call_args
            sig_header = kwargs["headers"]["X-Preflight-Signature"]
            expected = "sha256=" + hmac.new(secret.encode("utf-8"), kwargs["data"], hashlib.sha256).hexdigest()
            self.assertEqual(sig_header, expected)


if __name__ == "__main__":
    unittest.main()
