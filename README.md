# Preflight × Atlassian: Verified Fix Loop

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](LICENSE)
[![Atlassian Forge](https://img.shields.io/badge/Atlassian-Forge%20%2B%20Rovo-0052CC.svg)](atlassian-forge/manifest.yml)
[![Bitbucket Pipe](https://img.shields.io/badge/Bitbucket-Pipelines%20Pipe-2684FF.svg)](bitbucket-pipe/pipe.yml)

**Preflight** enforces a **Verified Fix Loop** across **Bitbucket Pipelines**, **Bitbucket Code Insights**, **Bitbucket Custom Merge Checks**, **Jira**, and **Atlassian Rovo**.

Every P0 Red blocker detected in a Pull Request becomes a tracked Jira work item (`Detected`). A required Bitbucket merge check blocks merging while blockers remain open. When a fix is pushed, Bitbucket Pipelines re-runs the Preflight pipe and the repository's tests, transitioning the Jira issue to **`Verified`** (and Done) only when the fingerprint is gone, tests do not fail, and no new blocker was introduced in the same file — or **`Failed`** otherwise.

---

## How It Works

Preflight turns *"I think it's fixed"* into verified proof inside the tools teams already use (Jira & Bitbucket):

1. **Checks every commit:** On every PR push, a Bitbucket Pipelines step (`bitbucket-pipe`) scans the code for P0 Red blockers (`RED-01`..`RED-05`), computes a deterministic fingerprint per finding, runs the repository's tests, posts a **Code Insights** report with line annotations, and sends the signed result to the Forge Web Trigger.
2. **Blocks the merge:** A required Bitbucket Custom Merge Check (`on-code-pushed` + `on-merge`) fails closed whenever the latest commit has open blockers, failing tests, or has not been assessed yet.
3. **Tracks each blocker in Jira:** Each new blocker creates a Jira Bug in **`Detected`** state linked to the PR. On the next commit:
   - If the fingerprint is gone, tests do not fail, and **no new blocker** appeared in the same file ➔ the issue transitions to **`Verified`** (Done) with commit evidence.
   - If the finding remains, tests fail, or a **bad fix** introduces a new blocker in the same file ➔ the issue transitions to **`Failed`**, refuses to close, and the merge stays blocked.
4. **Answers questions in Rovo:** Anyone on the team can ask **Preflight Guardian** in Rovo *"Can we ship 2.4?"*, *"Is SHOP-32 really fixed?"*, or *"What wasn't checked?"* and get an evidence-backed answer from `@forge/kvs`.

---

## Where to Find Each Part (Website vs. Jira & Bitbucket)

Preflight has two separate interfaces — **the Forge add-on does not appear on the local web dashboard (`localhost:8001`)**; it appears directly inside **Jira** and **Bitbucket** after you deploy and install it:

| Where you look | What you see | Requirement |
| :--- | :--- | :--- |
| **Jira Project Sidebar** (`Apps` / `Preflight Verified Fix Loop`) | Release gate overview, 3-state loop status, and Bitbucket Pipelines setup snippet (`jira:projectPage`) | Run `forge deploy` + `forge install --demo-site` |
| **Jira Issue View** (panel inside any Bug/Issue) | Blocker lifecycle (`Detected` / `Verified` / `Failed`), PR link, and commit proof (`jira:issuePanel`) | Run `forge deploy` + `forge install --demo-site` |
| **Atlassian Rovo Chat** (`Preflight Guardian`) | Answers *"Can we ship 2.4?"*, *"Is SHOP-32 really fixed?"*, and *"What wasn't checked?"* (`rovo:agent` & `rovo:mcp`) | Included in the Jira Forge install |
| **Bitbucket Pull Request** (Merge Checks & Code Insights) | Blocks merge until blockers are verified fixed and shows line annotations (`bitbucket:mergeCheck`) | Run `forge install -p bitbucket` on a **shared team workspace** + enable Custom Merge Checks |
| **Preflight Web Dashboard** (`http://localhost:8001` -> **Settings ⚙️** -> **Atlassian MCP & Cloud Hub**) | Solo-builder dashboard to test your Atlassian API token and scan local/cloned repos | Local or Docker web app (`backend/` + `frontend/`) |

---

## Architecture

```mermaid
flowchart LR
    PR["Bitbucket PR Push"] --> Pipe["Preflight Bitbucket Pipe\n(Python Docker Container)"]
    Pipe -->|"Code Insights Report\n& Line Annotations"| BB["Bitbucket PR UI"]
    Pipe -->|"HMAC-SHA256 Signed\nReport + Fingerprints"| WT["Forge Web Trigger\n(pipe-webtrigger-fn)"]
    WT --> KVS["Forge KVS Storage\n(@forge/kvs)"]
    WT -->|"Create / Verify / Fail\nWork Items + Evidence"| Jira["Jira Project & Issue Panel\n(Detected / Verified / Failed)"]
    KVS --> MC["Bitbucket Custom Merge Check\n(on-code-pushed + on-merge)"]
    KVS --> Rovo["Rovo Agent & MCP\n(assess_release, verify_issue, explain_unchecked_scope)"]
```

### Core Components
1. **Bitbucket Pipe ([`bitbucket-pipe/`](bitbucket-pipe/)):**
   - Scans repository code for P0 Red-tier defects (`RED-01`..`RED-05`) and computes deterministic per-finding fingerprints.
   - Executes the repository's test suite (`passed`, `failed`, or `not_tested` when no suite exists).
   - Posts a **Bitbucket Code Insights** report with line-level annotations via the local Pipelines proxy.
   - Sends the commit-keyed payload signed with `X-Preflight-Signature` (HMAC-SHA256) to the Forge Web Trigger.
2. **Atlassian Forge App ([`atlassian-forge/`](atlassian-forge/)):**
   - **`webtrigger` (`preflight-pipe-intake`):** Fails closed if `PREFLIGHT_WEBHOOK_SECRET` is unset or invalid, deduplicates by `commit_hash`, stores results in `@forge/kvs`, and updates Jira work items.
   - **`bitbucket:mergeCheck` (`preflight-verified-merge-check`):** Triggers on `on-code-pushed` and `on-merge`, blocking merges until the latest commit has 0 open Red blockers and passing tests.
   - **`jira:projectPage` & `jira:issuePanel`:** Displays release gate status, the 3-state blocker lifecycle (`Detected` / `Verified` / `Failed`), and the Pipelines setup snippet.
   - **`rovo:agent` & `rovo:mcp`:** Exposes `assess_release`, `verify_issue`, and `explain_unchecked_scope` backed by `@forge/kvs`, paired with an open-source [`skill.md`](atlassian-forge/skill.md) for third-party AI agents (Cursor, Claude Code, Antigravity).
3. **Demo Target ([`demo-shop-api/`](demo-shop-api/)):**
   - Self-contained Python repo demonstrating `Detected` ➔ `Verified` (good fix) ➔ `Failed` (bad fix adding SQL injection in the same file) ➔ `Verified` (clean fix).

---

## Setup & Deployment

### 1. Provision Codegeist Dev Site & Deploy the Forge App
You can run the guided script ([`provision-and-deploy.ps1`](atlassian-forge/scripts/provision-and-deploy.ps1) on Windows or [`provision-and-deploy.sh`](atlassian-forge/scripts/provision-and-deploy.sh) on macOS/Linux), or run the steps manually:
```bash
cd atlassian-forge
npm install
npm test
forge login
forge site provision                   # Provisions 90-day Jira, Confluence, JSM & Rovo Enterprise dev site
forge lint
forge register
forge deploy
# Install into both Jira and Bitbucket:
forge install --demo-site              # Jira (reuses active demo site)
forge install -p bitbucket             # Bitbucket (enter a shared team workspace URL; personal workspaces do not support Forge apps)
```
Set the shared webhook secret in your Forge environment:
```bash
forge variables set PREFLIGHT_WEBHOOK_SECRET <your-random-secret>
```

### 2. Configure Bitbucket Pipelines
1. Enable **Custom Merge Checks** in Bitbucket Workspace Settings and mark **Preflight Verified Fix Loop Gate** as required.
2. Add two secured repository/workspace Pipelines variables:
   - `PREFLIGHT_WEBTRIGGER_URL` (from your Forge installation)
   - `PREFLIGHT_WEBHOOK_SECRET` (matching your Forge variable)
3. Add the pipe step **after** your dependency install step in `bitbucket-pipelines.yml`:
```yaml
- pipe: docker://preflightdev/bitbucket-pipe:1.0.0
  variables:
    PREFLIGHT_WEBTRIGGER_URL: $PREFLIGHT_WEBTRIGGER_URL
    PREFLIGHT_WEBHOOK_SECRET: $PREFLIGHT_WEBHOOK_SECRET
    JIRA_PROJECT_KEY: "SHOP"
    FIX_VERSION: "2.4"
```

---

## Verification & Benchmarks

- **Forge TypeScript Suite (`cd atlassian-forge && npm test`):** Builds with `tsc` and runs unit/integration tests covering HMAC verification, fail-closed merge checks, `@forge/kvs` boundaries, and the 3-minute demo scenario, plus a synthetic benchmark of **32 labelled single-line cases** (100.0% precision, 93.3% recall, 96.6% F1 on those 32 synthetic cases).
- **Bitbucket Pipe & Backend Suite (`pytest`):** Validates Red-tier scanning, deterministic fingerprinting, Code Insights payloads, HMAC signing, and retry behavior.
