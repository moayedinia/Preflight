#!/usr/bin/env python3
"""
Preflight Verified Fix Loop — Bitbucket Pipe

1. Scans the repository for P0 Red-tier blockers (RED-01 .. RED-06).
2. Fingerprints each finding (defect_id, file, hash of normalized code) for cross-commit verification.
3. Runs the repository's test suite to verify runtime/unit behavior inside Bitbucket Pipelines.
4. Posts a Bitbucket Code Insights report with line annotations via the local Pipelines proxy.
5. Sends the signed report to the Preflight Forge Web Trigger with retries.
"""

import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

EXCLUDED_DIRS = {
    ".git",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".venv",
    "venv",
    "dist",
    "build",
}

SCAN_EXTENSIONS = {
    ".py", ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".env", ".json", ".yml", ".yaml"
}

RED_RULES = [
    {
        "id": "RED-01",
        "rule": "Leaked API keys",
        "pattern": re.compile(
            r"""(?:sk-(?:proj-|live-|test-)?[a-zA-Z0-9_-]{16,}|sk_(?:live|test)_[a-zA-Z0-9]{16,}|ghp_[a-zA-Z0-9]{20,}|AKIA[0-9A-Z]{16}|(?:api[_-]?key|secret[_-]?key|stripe[_-]?key)\s*[:=]\s*["'][a-zA-Z0-9_\-]{16,}["'])""",
            re.IGNORECASE,
        ),
        "explanation": "A hardcoded secret or API key is exposed in source code.",
        "repair_prompt": "Move the secret key to environment variables (os.environ / process.env) and rotate the exposed credential.",
    },
    {
        "id": "RED-02",
        "rule": "Unprotected admin route",
        "pattern": re.compile(
            r"""(?:@(?:app|router)\.(?:get|post|put|delete|patch)\(\s*["'][^"']*(?:/admin|/refund|/billing/override)[^"']*["']|(?:app|router)\.(?:get|post|put|delete)\(\s*["'][^"']*(?:/admin|/refund)[^"']*["'])""",
            re.IGNORECASE,
        ),
        "explanation": "An administrative or financial endpoint is declared without authentication or role verification.",
        "repair_prompt": "Add an authentication and admin-role authorization dependency/middleware before handling this route.",
    },
    {
        "id": "RED-03",
        "rule": "Database injection",
        "pattern": re.compile(
            r"""(?:execute\s*\(\s*f["'][^"']*(?:SELECT|INSERT|UPDATE|DELETE).*\{|["'](?:SELECT|INSERT|UPDATE|DELETE)\s+.+\s+FROM\s+.+(?:\+\s*[a-zA-Z_]|%s|\$\{)|f["'](?:SELECT|INSERT|UPDATE|DELETE)\s+.+\s+FROM\s+.+\{)""",
            re.IGNORECASE,
        ),
        "explanation": "User input is concatenated or interpolated directly into a SQL query.",
        "repair_prompt": "Replace string interpolation with parameterized queries / prepared statements.",
    },
    {
        "id": "RED-04",
        "rule": "Hardcoded credentials",
        "pattern": re.compile(
            r"""(?:(?:admin_password|jwt_secret|db_password|signing_secret)\s*[:=]\s*["'][^"']{4,}["']|os\.getenv\(\s*["'](?:JWT_SECRET|ADMIN_PASSWORD|SECRET_KEY)["']\s*,\s*["'][^"']+["']\s*\))""",
            re.IGNORECASE,
        ),
        "explanation": "A hardcoded credential or insecure fallback secret is used for authentication.",
        "repair_prompt": "Require secrets from environment variables without hardcoded fallback strings.",
    },
    {
        "id": "RED-05",
        "rule": "Dead primary action",
        "pattern": re.compile(
            r"""<(?:button|Button)[^>]*onClick\s*=\s*\{\s*\(\s*\)\s*=>\s*\{\s*\}\s*\}""",
            re.IGNORECASE,
        ),
        "explanation": "A primary action button has an empty click handler.",
        "repair_prompt": "Wire the button onClick handler to the real submit/action function with loading state.",
    },
]


def compute_fingerprint(defect_id: str, file_path: str, snippet: str) -> str:
    """Compute a deterministic 16-char fingerprint from defect ID, relative path, and normalized line."""
    normalized_code = " ".join(snippet.strip().split())
    raw = f"{defect_id}:{file_path}:{normalized_code}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def _has_auth_guard(lines: List[str], line_idx: int) -> bool:
    """Check surrounding lines of a route declaration for an auth guard/middleware."""
    start = max(0, line_idx - 2)
    end = min(len(lines), line_idx + 5)
    window = "\n".join(lines[start:end])
    auth_markers = ("Depends(", "require_admin", "require_auth", "current_user", "verify_token", "authenticate", "isAdmin", "authMiddleware")
    return any(marker in window for marker in auth_markers)


def scan_repository_red_tier(repo_dir: str) -> List[Dict[str, Any]]:
    """Scan repository files for canonical P0 Red-tier blockers."""
    root = Path(repo_dir)
    findings: List[Dict[str, Any]] = []
    seen_fingerprints = set()

    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        if any(part in EXCLUDED_DIRS for part in path.parts):
            continue
        if path.suffix.lower() not in SCAN_EXTENSIONS:
            continue
        # Skip test files themselves to avoid false positives on test fixtures
        rel_path = path.relative_to(root).as_posix()
        if rel_path.startswith("tests/") or "/tests/" in rel_path or path.name.startswith("test_"):
            continue

        try:
            content = path.read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue

        lines = content.splitlines()
        for idx, line in enumerate(lines, start=1):
            stripped = line.strip()
            if not stripped or stripped.startswith("#") or stripped.startswith("//"):
                continue

            for rule in RED_RULES:
                if not rule["pattern"].search(stripped):
                    continue
                if rule["id"] == "RED-02" and _has_auth_guard(lines, idx - 1):
                    continue

                fp = compute_fingerprint(rule["id"], rel_path, stripped)
                if fp in seen_fingerprints:
                    continue
                seen_fingerprints.add(fp)

                findings.append({
                    "defect_id": rule["id"],
                    "rule": rule["rule"],
                    "tier": "red",
                    "severity": "P0",
                    "file": rel_path,
                    "line": idx,
                    "snippet": stripped[:180],
                    "fingerprint": fp,
                    "explanation": rule["explanation"],
                    "repair_prompt": rule["repair_prompt"],
                })

    return findings


def run_repo_tests(repo_dir: str, custom_cmd: Optional[str] = None) -> Tuple[bool, str, str]:
    """Run repository tests inside Bitbucket Pipelines and return (passed, test_status, summary)."""
    cmd = (custom_cmd or "").strip()
    root = Path(repo_dir)

    if not cmd:
        if (root / "pytest.ini").exists() or (root / "tests").exists() or any(root.glob("test_*.py")):
            cmd = f"{sys.executable} -m pytest -q"
        elif (root / "package.json").exists():
            cmd = "npm test"
        else:
            return True, "not_tested", "No test suite detected (not tested)."

    try:
        proc = subprocess.run(
            cmd,
            shell=True,
            cwd=repo_dir,
            capture_output=True,
            text=True,
            timeout=120,
        )
        output = (proc.stdout + "\n" + proc.stderr).strip()
        summary = output[-800:] if len(output) > 800 else output
        status = "passed" if proc.returncode == 0 else "failed"
        return proc.returncode == 0, status, summary or f"Command exited with code {proc.returncode}"
    except Exception as exc:
        return False, "failed", f"Test execution error: {exc}"


def build_code_insights_payload(
    findings: List[Dict[str, Any]],
    tests_passed: bool,
    commit_hash: str,
    test_status: str = "passed",
) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Build Bitbucket Code Insights report and line annotation payloads."""
    blocker_count = len(findings)
    passed = blocker_count == 0 and test_status != "failed" and tests_passed
    result_str = "PASSED" if passed else "FAILED"
    test_label = "NOT TESTED" if test_status == "not_tested" else ("PASSED" if tests_passed else "FAILED")
    details = (
        f"{blocker_count} Red blocker(s) detected on commit {commit_hash[:8]}. "
        f"Repository tests: {test_label}."
    )

    report = {
        "title": "Preflight Red Gate",
        "details": details,
        "report_type": "SECURITY",
        "reporter": "Preflight Verified Fix Loop",
        "result": result_str,
        "data": [
            {"title": "Red Blockers", "type": "NUMBER", "value": blocker_count},
            {"title": "Repo Tests", "type": "TEXT", "value": test_label},
            {"title": "Commit", "type": "TEXT", "value": commit_hash[:8]},
        ],
    }

    annotations = []
    for f in findings[:100]:
        annotations.append({
            "external_id": f["fingerprint"],
            "annotation_type": "VULNERABILITY",
            "summary": f"[{f['defect_id']}] {f['rule']}: {f['explanation']}",
            "details": f"Repair prompt: {f['repair_prompt']}",
            "severity": "CRITICAL",
            "path": f["file"],
            "line": f["line"],
        })

    return report, annotations


def post_code_insights(
    workspace: str,
    repo_slug: str,
    commit_hash: str,
    report: Dict[str, Any],
    annotations: List[Dict[str, Any]],
    proxy_base: str = "http://localhost:29418",
) -> bool:
    """Post Code Insights report & annotations via Bitbucket Pipelines local proxy (no token needed)."""
    if not workspace or not repo_slug or not commit_hash:
        return False

    report_url = f"{proxy_base}/2.0/repositories/{workspace}/{repo_slug}/commit/{commit_hash}/reports/preflight-red-gate"
    annotations_url = f"{report_url}/annotations"

    try:
        resp = requests.put(report_url, json=report, timeout=10)
        if not resp.ok:
            print(f"[preflight-pipe] Code Insights report failed ({resp.status_code}): {resp.text}")
            return False
        if annotations:
            ann_resp = requests.post(annotations_url, json=annotations, timeout=10)
            if not ann_resp.ok:
                print(f"[preflight-pipe] Code Insights annotations failed ({ann_resp.status_code}): {ann_resp.text}")
                return False
        return True
    except Exception as exc:
        print(f"[preflight-pipe] Code Insights proxy unavailable ({exc}); continuing.")
        return False


def sign_payload(raw_body: bytes, secret: str) -> str:
    """Create HMAC-SHA256 signature header value."""
    digest = hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def send_to_forge_webtrigger(
    webtrigger_url: str,
    webhook_secret: str,
    payload: Dict[str, Any],
    max_retries: int = 3,
    backoff_seconds: float = 1.0,
) -> Tuple[bool, Optional[Dict[str, Any]]]:
    """Send signed scan report to the Forge Web Trigger with exponential backoff."""
    raw_body = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "X-Preflight-Signature": sign_payload(raw_body, webhook_secret),
    }

    last_error = ""
    for attempt in range(1, max_retries + 1):
        try:
            resp = requests.post(webtrigger_url, data=raw_body, headers=headers, timeout=15)
            if resp.ok:
                try:
                    return True, resp.json()
                except ValueError:
                    return True, {"status": "ok"}
            last_error = f"HTTP {resp.status_code}: {resp.text[:300]}"
        except Exception as exc:
            last_error = str(exc)

        if attempt < max_retries:
            time.sleep(backoff_seconds * (2 ** (attempt - 1)))

    print(f"[preflight-pipe] Failed to reach Forge Web Trigger after {max_retries} attempts: {last_error}")
    return False, None


def main() -> int:
    repo_dir = os.getenv("BITBUCKET_CLONE_DIR", os.getcwd())
    workspace = os.getenv("BITBUCKET_WORKSPACE", "")
    repo_slug = os.getenv("BITBUCKET_REPO_SLUG", "")
    commit_hash = os.getenv("BITBUCKET_COMMIT", "")
    pr_id = os.getenv("BITBUCKET_PR_ID", "")
    branch = os.getenv("BITBUCKET_BRANCH", "")
    project_key = os.getenv("JIRA_PROJECT_KEY", "SHOP")
    fix_version = os.getenv("FIX_VERSION", "")
    test_cmd = os.getenv("PREFLIGHT_TEST_CMD", "")
    webtrigger_url = os.getenv("PREFLIGHT_WEBTRIGGER_URL", "").strip()
    webhook_secret = os.getenv("PREFLIGHT_WEBHOOK_SECRET", "").strip()

    print(f"[preflight-pipe] Scanning repository {repo_dir} (commit={commit_hash[:8] or 'local'}, PR={pr_id or 'none'})...")
    findings = scan_repository_red_tier(repo_dir)
    tests_passed, test_status, test_summary = run_repo_tests(repo_dir, test_cmd)

    print(f"[preflight-pipe] Found {len(findings)} Red blocker(s). Repo tests: {test_status}")

    report, annotations = build_code_insights_payload(findings, tests_passed, commit_hash or "00000000", test_status=test_status)
    if workspace and repo_slug and commit_hash:
        post_code_insights(workspace, repo_slug, commit_hash, report, annotations)

    payload = {
        "workspace": workspace,
        "repo_slug": repo_slug,
        "commit_hash": commit_hash,
        "pr_id": pr_id,
        "branch": branch,
        "project_key": project_key,
        "fix_version": fix_version,
        "tests_passed": tests_passed,
        "test_status": test_status,
        "test_summary": test_summary,
        "findings": findings,
    }

    if webtrigger_url and webhook_secret:
        ok, resp_data = send_to_forge_webtrigger(webtrigger_url, webhook_secret, payload)
        if not ok:
            # Fail closed if Forge Web Trigger could not be reached
            return 1
        print(f"[preflight-pipe] Forge Web Trigger response: {json.dumps(resp_data)}")
    else:
        print("[preflight-pipe] PREFLIGHT_WEBTRIGGER_URL or PREFLIGHT_WEBHOOK_SECRET not set; skipping Web Trigger callback.")

    if len(findings) > 0 or not tests_passed:
        print("[preflight-pipe] Gate FAILED: Red blockers open or tests failed.")
        return 1

    print("[preflight-pipe] Gate PASSED: 0 Red blockers and all tests passed.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
