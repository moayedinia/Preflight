# Preflight × Atlassian: Verified Fix Loop

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](LICENSE)
[![Atlassian Forge](https://img.shields.io/badge/Atlassian-Forge%20%2B%20Rovo-0052CC.svg)](atlassian-forge/manifest.yml)
[![Bitbucket Pipe](https://img.shields.io/badge/Bitbucket-Pipelines%20Pipe-2684FF.svg)](bitbucket-pipe/pipe.yml)

**Preflight** enforces a **Verified Fix Loop** across **Bitbucket Pipelines**, **Bitbucket Code Insights**, **Jira**, and **Atlassian Rovo**.

> **Current status:** the Forge app runs in **Jira and Rovo**. The Bitbucket merge check is built and covered by automated tests, but it is **not active in this version**, so Preflight reports blockers without stopping a merge in Bitbucket. Its configuration is kept in [`manifest.full.yml`](atlassian-forge/manifest.full.yml).

Every P0 Red blocker detected in a Pull Request becomes a tracked Jira work item (`Detected`). When a fix is pushed, Bitbucket Pipelines re-runs the Preflight pipe and the repository's tests, transitioning the Jira issue to **`Verified`** (and Done) only when the fingerprint is gone, tests do not fail, and no new blocker was introduced in the same file — or **`Failed`** otherwise.

---

## How It Works

Preflight turns *"I think it's fixed"* into verified proof inside the tools teams already use (Jira & Bitbucket):

1. **Checks every commit:** On every PR push, a Bitbucket Pipelines step (`bitbucket-pipe`) scans the code for P0 Red blockers (`RED-01`..`RED-05`), computes a deterministic fingerprint per finding, runs the repository's tests, posts a **Code Insights** report with line annotations, and sends the signed result to the Forge Web Trigger.
2. **Tracks each blocker in Jira:** Each new blocker creates a Jira Bug in **`Detected`** state linked to the PR. On the next commit:
   - If the fingerprint is gone, tests do not fail, and **no new blocker** appeared in the same file ➔ the issue transitions to **`Verified`** (Done) with commit evidence.
   - If the finding remains, tests fail, or a **bad fix** introduces a new blocker in the same file ➔ the issue transitions to **`Failed`**, and refuses to close.
3. **Answers questions in Rovo:** Anyone on the team can ask **Preflight Guardian** in Rovo *"Can we ship 2.4?"*, *"Is SHOP-32 really fixed?"*, or *"What wasn't checked?"* and get an evidence-backed answer from `@forge/kvs`.

**Planned next:** a required Bitbucket Custom Merge Check (`on-code-pushed` + `on-merge`) that fails closed whenever the latest commit has open blockers, failing tests, or has not been assessed yet.

---

## Where to Find Each Part (Website vs. Jira & Bitbucket)

Preflight has two separate interfaces — **the Forge add-on does not appear on the local web dashboard (`localhost:8001`)**; it appears directly inside **Jira** after you deploy and install it. Scan results also appear on the Bitbucket pull request, posted by the pipe:

| Where you look | What you see | Requirement |
| :--- | :--- | :--- |
| **Jira Project Page** (open a project → **More** tab → **Preflight Verified Fix Loop**) | Release gate overview, 3-state loop status, this site's webhook address, and the Bitbucket Pipelines setup snippet (`jira:projectPage`) | Run `forge deploy` + `forge install --demo-site` |
| **Jira Issue View** (panel inside any Bug/Issue) | Blocker lifecycle (`Detected` / `Verified` / `Failed`), PR link, and commit proof (`jira:issuePanel`) | Run `forge deploy` + `forge install --demo-site` |
| **Atlassian Rovo Chat** (`Preflight Guardian`) | Answers *"Can we ship 2.4?"*, *"Is SHOP-32 really fixed?"*, and *"What wasn't checked?"* (`rovo:agent` & `rovo:mcp`) | Included in the Jira Forge install |
| **Bitbucket Pull Request** (Code Insights) | Scan report with line annotations | Add the Preflight pipe to `bitbucket-pipelines.yml` |
| **Bitbucket Merge Check** | *Not active in this version.* Will block merging until blockers are verified fixed (`bitbucket:mergeCheck`) | Planned |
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
    KVS -.->|"Planned"| MC["Bitbucket Custom Merge Check\n(not active yet)"]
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
   - **`bitbucket:mergeCheck` (`preflight-verified-merge-check`) — not active in this version:** The handler is implemented and tested, but the module is only declared in [`manifest.full.yml`](atlassian-forge/manifest.full.yml). Once enabled, it will block merges until the latest commit has 0 open Red blockers and passing tests.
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
forge install --demo-site              # Jira (reuses active demo site)
```
Set the shared webhook secret in your Forge environment:
```bash
forge variables set PREFLIGHT_WEBHOOK_SECRET <your-random-secret>
```

### 2. Try it without Bitbucket (3 clicks)
Open a Jira project → **More** → **Preflight Verified Fix Loop** → **Try with sample data**. The three buttons send a sample scan report through the same fix loop the pipeline uses: the first creates a sample ticket (Detected), the second marks it Failed, the third marks it Verified. No webhook address or secret is needed. The project needs one unreleased release (**Project → Releases**).

### 3. Configure Bitbucket Pipelines
1. Add two secured repository/workspace Pipelines variables:
   - `PREFLIGHT_WEBTRIGGER_URL` (copy it from the Preflight page in Jira: open a project → **More** → **Preflight Verified Fix Loop**)
   - `PREFLIGHT_WEBHOOK_SECRET` (matching your Forge variable)
2. Add these lines to the `script` of a pull request step in `bitbucket-pipelines.yml`, **after** your dependency install step. The step needs Python 3 (for example `image: python:3.11-slim`). It downloads the pipe from this repository at a fixed commit, and Bitbucket passes in the two variables above:
```yaml
# Install your project's dependencies first, so its tests can run
- pip install --quiet requests pytest
- python -c "from urllib.request import urlretrieve; urlretrieve('https://raw.githubusercontent.com/moayedinia/Preflight/ba7ffcb22489e7c7554493534e21f1f87f3e88a7/bitbucket-pipe/pipe.py', '/tmp/preflight_pipe.py')"
- export JIRA_PROJECT_KEY="SHOP"
- export FIX_VERSION="2.4"
- python /tmp/preflight_pipe.py
```

---

## Verification & Benchmarks

- **Forge TypeScript Suite (`cd atlassian-forge && npm test`):** Type-checks with `tsc` and runs unit/integration tests covering HMAC verification, the fail-closed merge check logic (not active in this version), `@forge/kvs` boundaries, and the 3-minute demo scenario, plus a synthetic benchmark of **32 labelled single-line cases** (100.0% precision, 93.3% recall, 96.6% F1 on those 32 synthetic cases).
- **Bitbucket Pipe & Backend Suite (`pytest`):** Validates Red-tier scanning, deterministic fingerprinting, Code Insights payloads, HMAC signing, and retry behavior.
