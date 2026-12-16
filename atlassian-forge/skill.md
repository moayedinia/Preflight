---
name: preflight-verified-fix-loop
description: Use Preflight's Atlassian Forge Rovo MCP tools to check Jira Fix Version release readiness, verify whether a blocker Jira issue is truly fixed with commit proof, and inspect scan scope boundaries.
---

# Preflight Verified Fix Loop — Atlassian Rovo MCP Skill

Connect your AI coding assistant (Cursor, Claude Code, Windsurf, or Antigravity) to **Preflight Guardian** via Atlassian's `rovo:mcp` module.

## Available MCP Tools

1. **`assess_release`**
   - **Purpose:** Answers *"Can we ship `<versionId>`?"* by reading the `@forge/kvs` Verified Fix Loop store.
   - **Inputs:**
     - `versionId` (required): Jira Fix Version name or ID (e.g., `"2.4"`).
     - `projectKey` (optional): Jira Project Key (e.g., `"SHOP"`).
   - **Returns:** Shipping verdict (`READY` / `BLOCKED`), count of verified vs. open/failed blockers, and unverified scope notes.

2. **`verify_issue`**
   - **Purpose:** Answers *"Is `<issueKey>` really fixed?"* with commit hash and fingerprint proof.
   - **Inputs:**
     - `issueKey` (required): Jira issue key (e.g., `"SHOP-32"`).
   - **Returns:** Current lifecycle state (`Detected`, `Verified`, or `Failed`), verified commit hash, and evidence reason.

3. **`explain_unchecked_scope`**
   - **Purpose:** Answers *"What wasn't checked?"* transparently.
   - **Inputs:** None.
   - **Returns:** Lists what the Bitbucket Pipe verified (Red P0 blockers, repo unit tests, same-file regression checks) vs. what was intentionally left out (runtime browser Playwright probes, Orange/Yellow advisory checks).

## Typical Agent Workflow

1. Before pushing a fix for a Jira blocker (e.g., `SHOP-32`), call `verify_issue` to see the exact failing file, line, and reason.
2. Apply the minimal fix in the codebase without introducing a new Red blocker in the same file.
3. Push to the Bitbucket PR so Bitbucket Pipelines runs the Preflight pipe (`bitbucket-pipe/pipe.py`).
4. Call `verify_issue` again to confirm `SHOP-32` transitioned to **`Verified`**, then call `assess_release` to confirm the Fix Version is ready to ship.
