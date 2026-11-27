# 🚀 Preflight — Launch Readiness & Autonomous Code Quality Auditor for Apps Built with AI

[![License: MIT](https://img.shields.io/badge/License-MIT-emerald.svg)](LICENSE)
[![Docker Ready](https://img.shields.io/badge/Docker-Review%20Stack-2496ED.svg?logo=docker&logoColor=white)](docker-compose.yml)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.110+-009688.svg?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com)
[![Python 3.11+](https://img.shields.io/badge/python-3.11+-blue.svg)](https://www.python.org/)
[![Custom API](https://img.shields.io/badge/AI%20Engine-Custom%20API-007BFC.svg)](#)
[![Eval Benchmarks](https://img.shields.io/badge/Eval%20Benchmarks-100%25%20Passed-brightgreen.svg)](eval/run.mjs)

**Preflight** is an autonomous code quality gate and security auditor engineered specifically for apps created with AI coding assistants (**Cursor**, **Claude**, **Lovable**, **Bolt.new**, **v0**, **Windsurf**).

Before you ship to production, Preflight analyzes the imported repository, performs a read-only Preflight Code Review, scores code quality against an authoritative severity rubric, applies **1-click automated on-disk fixes**, and lets you **download your fixed, production-ready codebase as a ZIP archive**.

---

## 🏗️ Read-Only Review Architecture

The stack has two long-lived services (`api` and `frontend`) plus a one-shot `repo_permissions` bootstrap service. Imported repository files are reviewed; they are never installed, built, or executed by Preflight in this phase.

```mermaid
flowchart TD
    User["👨‍💻 Developer / Vibe Coder"] -->|HTTP / Web Dashboard| WebUI["🌐 Preflight Dashboard (Port 8001 / Nginx)"]
    WebUI -->|REST API + Bearer / Cookie| API["⚡ Preflight API Engine (Port 8000 / FastAPI)"]

    subgraph "Preflight System"
        API --> SQLite["💾 SQLite & Migrations (/app/data/preflight.db)"]
        API --> TaskMgr["⚙️ In-Process Task Manager (ThreadPoolExecutor)"]
        API --> Cloner["📦 Git Cloner & Zip Slip Safe Extractor"]
    end

    subgraph "AI Inference Engine"
        API --> CustomInference["🧠 Custom API Inference Engine\nDefault: gpt-4o-mini"]
    end

```

---

## 🏆 Atlassian Codegeist 2026: Merged Route A & Route B Architecture

Preflight combines **Route A ("Win" - Release Check on Jira & Rovo Agent)** and **Route B ("Visibility" - Atlassian Remote MCP for Claude Code & Cursor)** into a unified, zero-thin-wrapper enterprise solution.

```mermaid
flowchart LR
    subgraph "Jira Release Gate (Route A)"
        PM["PM / Tech Lead"] -->|Inspects Fix Version| Panel["Jira Release Panel\n(jira:releasePage)"]
        Panel --> Rovo["Preflight AI Guardian\n(rovo:agent)"]
    end

    subgraph "Forge Native Engine (TypeScript)"
        Panel & Rovo --> RulesEngine["Rules Engine\n• Two-Person Review\n• Passing CI\n• 0 P0 Red Defects"]
        RulesEngine --> Registry["13 Canonical Defects\n(Red, Orange, Yellow)"]
    end

    subgraph "Developer Inner Loop (Route B)"
        Dev["Developer in Cursor / Claude Code"] -->|Scan PR Diff| RemoteMCP["Atlassian MCP\n(rovo:mcp)"]
        RemoteMCP --> RulesEngine
    end

    subgraph "Deep Analysis Cloud"
        RulesEngine -.->|Optional Deep AST & Patches| CustomAPI["Custom API Inference\n(gpt-4o-mini)"]
    end
```

### Highlights for Judges:
- **Zero-Thin-Wrapper Native Engine:** Defect registry, mathematical scoring, commit trailer scanners, and release rule policies are implemented natively in TypeScript inside Atlassian Forge (`atlassian-forge/src/engine/`).
- **Verified Benchmark Parity:** 32 labelled test cases evaluated at **100% Precision**, **93.3% Recall**, and **96.6% F1-Score**.
- **Jira Release Check (`jira:releasePage`):** Validates the "Two-Person Rule" for AI code (`RULE-TWO-APPROVERS`), checks CI status (`RULE-PASSING-CI`), and delivers a crisp shipping verdict (`🟢 READY TO SHIP`, `🟡 LAUNCH WITH CARE`, `🔴 BLOCKED`).
- **Atlassian Remote MCP (`rovo:mcp`):** Exposes 4 native actions (`assess_release`, `scan_pr`, `explain_rule_failure`, `get_repair_prompt`) directly to Claude Code and Cursor.

---

## 🌟 Key Capabilities

### 1. 🛡️ 3-Tier Preflight Auditor (13 Canonical Defects)
The auditor scans repositories against an authoritative catalog of 13 canonical defects commonly introduced by LLM code generators:

| Tier | Severity | Description & Rules Checked |
| :--- | :--- | :--- |
| 🔴 **Red (P0)** | **Critical Blocker** *(Strictly blocks shipping)* | • Leaked API keys & secrets (OpenAI, Stripe, AWS, GitHub)<br>• Unprotected administrative endpoints<br>• SQL/NoSQL injection vulnerabilities<br>• Hardcoded fallback credentials<br>• Dead primary user actions<br>• Missing critical dependencies |
| 🟠 **Orange (P1)** | **UX & Operational Hazard** *(High risk)* | • Missing loading states on async actions (prevents double-billing)<br>• Un-debounced search & filter inputs<br>• Unbounded text fields & missing input constraints<br>• Missing error boundaries on critical data routes |
| 🟡 **Yellow (P2/P3)** | **Code Hygiene & Polish** *(Maintainability)* | • Stray `console.log` / debug dump statements in production<br>• Missing route documentation / API docs<br>• Basic accessibility violations & missing labels |

- **1-Click AI Fix Prompts & Auto-Fix:** Every finding comes with a precision repair prompt ready to paste into Cursor or Lovable, plus an automated 1-click on-disk patch applicator (`/api/v1/preflight/fix-bug`).
- **Autonomous Scored Set:** Only reproducible, verified findings deduct points. Unconfirmed issues do not penalize the overall readiness score.

---

### 2. 🔎 Read-Only Preflight Code Review
Preflight's Code Review reads the imported repository and reports P0–P3 findings with actionable remediation guidance. It does not install dependencies, build the project, execute commands, launch browser automation, or create Docker containers.

- **AI-assisted review:** Uses configured Custom API inference when enabled.
- **Deterministic fallback:** Uses bounded static analysis when inference is unavailable.
- **No code execution:** Review operates only on the files already imported for the authenticated user.

---

### 3. 🌐 Official Atlassian Remote MCP Server & Cloud Hub
Preflight integrates directly with the official [Atlassian Remote MCP Server](https://github.com/atlassian/atlassian-mcp-server) hosted at https://mcp.atlassian.com/v2/mcp and Atlassian Cloud APIs (Jira, Bitbucket, Confluence):
- **Jira Cloud:** Automated Fix Version & issue audit for release gates (/api/v1/atlassian/audit-release).
- **Bitbucket Cloud:** Pull Request diff scanning with ISO-25010 readiness scoring, AI trailer detection, and automated review comments (/api/v1/atlassian/audit-pr).
- **Confluence Cloud:** 1-Click publishing of release readiness audits and architectural quality reports directly to Confluence spaces (/api/v1/atlassian/publish-confluence).
- **Agent Interoperability:** Exposes tlassian_audit_bitbucket_pr, tlassian_audit_jira_release, and tlassian_publish_to_confluence to external AI agents in Cursor, Claude Desktop, and Claude Code.

---

### 4. 📦 1-Click Codebase Export (Production-Ready ZIP)
Once you audit and apply automated AI fixes to your project, you can download the entire updated, production-ready codebase:
- **Download Project Button:** Positioned directly beside the *Import Project* button in the top navigation bar.
- **In-Memory Streaming:** Handled via `GET /api/v1/repos/{repo_name}/download` with zero disk overhead.
- **Clean Workspace:** Automatically excludes `.git`, `__pycache__`, `.pytest_cache`, and OS artifacts (`.DS_Store`), leaving your codebase clean and ready for deployment.

---

### 5. 🧠 Flexible Custom API Inference
Preflight is engineered natively for any OpenAI-compatible **Custom API**:
- **Configurable Endpoint:** `CUSTOM_API_BASE_URL` or `LLM_BASE_URL` (default: `https://api.openai.com/v1` or your custom gateway).
- **Default Flagship Model:** `gpt-4o-mini` (or your custom model).
- **Dynamic Catalog Discovery:** Queries `/v1/models` on startup to automatically discover and list available models from your custom API.
- **Connection Probing:** Active connection validation verifies endpoint reachability, auth, and token latency before audits run.

---

### 6. 🔐 User Accounts & Repository Ownership
- **Account Security:** Username and Argon2id password hashing. Sessions are carried in `HttpOnly`, `SameSite=Lax` cookies with strict `X-CSRF-Token` validation.
- **Repository Isolation:** Each imported repository is owned strictly by the authenticated user and recorded in SQLite.
- **One-Time Recovery Keys:** Account recovery via unique recovery keys without unverified email dependencies.
- **Resilient SQLite:** Automatic migrations with resilient `/tmp/preflight.db` fallback if filesystem permissions are restricted.

---

## 🚀 Quick Start with Docker

### Prerequisites
- [Docker](https://docs.docker.com/get-docker/) & [Docker Compose v2](https://docs.docker.com/compose/)
- Git

### 1. Clone & Configure
```bash
git clone https://github.com/mohamadreza1368/Vultr_Hackathon.git
cd Vultr_Hackathon

# Copy sample environment configuration
cp .env.example .env
```

### 2. Configure Your Custom API Key (Optional but Recommended)
Open `.env` and add your Custom API configuration:
```env
CUSTOM_API_KEY=your_custom_api_key_here
LLM_BASE_URL=https://api.openai.com/v1
LLM_MODEL=gpt-4o-mini
```

### 3. Launch the Stack
```bash
docker compose up -d --build
```

`repo_permissions` runs once before the API and runner. It gives UID 1000 ownership of the bind-mounted `repos` and `data` directories so Git imports work without making them world-writable. Run the command again after updating an existing deployment.

### 4. Open the Dashboard
Navigate to **`http://localhost:8001`** (or `http://localhost:3000`) in your browser.

| Service | Port / Address | Description |
| :--- | :--- | :--- |
| **Preflight Dashboard** | `http://localhost:8001` | Full Web UI with Code Review & Code Fixer |
| **Preflight API** | `http://localhost:8000` | REST API Engine |
| **Interactive Docs** | `http://localhost:8000/docs` | Swagger / OpenAPI Explorer |
| **Health Check** | `http://localhost:8000/api/v1/health` | Service & Database Health |

---

## 🏁 Competition Tester Access

Use this pre-created demo account to evaluate the complete Preflight workflow during the competition:

| Field | Value |
| :--- | :--- |
| **Username** | `Judge` |
| **Password** | `@pasword654321` |
| **API key** | `6YFRKHIOA43LA667Q56ZTOT7UNXNNKV2JS6Q` |

> **Demo environment only:** These credentials are provided exclusively for competition evaluation. Do not reuse them in a production deployment. For your own deployment, create a separate account and configure your own Custom API key in `.env`.

---

## 📡 API Reference Overview

### Core Audit & Code Quality Endpoints
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/v1/preflight/audit` | Executes full 3-Tier Preflight Auditor (Red, Orange, Yellow). |
| `POST` | `/api/v1/preflight/fix-bug` | Applies automated on-disk fix for a reported defect. |
| `GET` | `/api/v1/review/preflight-report-download` | Generates pure Markdown audit report. |
| `POST` | `/api/v1/analyze/code` | Single snippet AST analysis and AST symbol extraction. |

### Repository Management & Export
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/v1/repos` | Lists repositories owned by the authenticated user with metrics & languages. |
| `GET` | `/api/v1/repos/{repo_name}` | Summary statistics for a specific repository. |
| `GET` | `/api/v1/repos/{repo_name}/download` | **Streams the full project codebase as a `.zip` archive.** |
| `POST` | `/api/v1/repos/{repo_name}/reindex` | Re-indexes repository with active parser. |
| `DELETE` | `/api/v1/repos/{repo_name}` | Deletes repository and cleans up disk files. |

### Ingestion & Background Tasks
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/v1/ingest/git` | Clones and indexes a remote Git repository in background. |
| `POST` | `/api/v1/ingest/upload` | Safely extracts and indexes an uploaded ZIP archive. |
| `GET` | `/api/v1/tasks/{task_id}` | Polls progress (percentage, file count, status) of background jobs. |

### Read-Only Preflight Code Review
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/v1/review/preflight-code` | Runs a read-only P0–P3 code review for an owned repository. |
| `GET` | `/api/v1/review/preflight-code/download` | Downloads the latest code-review report. |

### Authentication & Accounts
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/v1/auth/signup` | Registers new user account and returns one-time recovery key. |
| `POST` | `/api/v1/auth/login` | Authenticates user and issues `HttpOnly` session cookie. |
| `POST` | `/api/v1/auth/logout` | Revokes active session. |
| `GET` | `/api/v1/auth/me` | Returns current user details and CSRF token. |
| `POST` | `/api/v1/auth/password/forgot` | Validates username + recovery key and issues reset token. |
| `POST` | `/api/v1/auth/password/reset` | Resets password and regenerates recovery key. |

---

## 🧪 Evaluation Suite & Tests

Preflight is validated through both an automated unit test suite and an autonomous defect evaluation benchmark:

### 1. Pytest Test Suite
```bash
# Set environment and run complete test suite
pytest backend/tests/test_preflight.py \
       backend/tests/test_skills.py \
       backend/tests/test_download_project.py -v
```

### 2. Autonomous Defect Evaluation Benchmark
```bash
node eval/run.mjs
```
**Benchmark Output:**
```
=== Preflight Autonomous Evaluation Suite ===
API Base: http://localhost:8000
Registry: defects/registry.json

✔ Loaded 13 canonical defects from registry (v4.0.0).
  - 🔴 Red (P0 - Blocker): 6
  - 🟠 Orange (P1 - High Hazard): 4
  - 🟡 Yellow (P2/P3 - Maintainability): 3
✔ [PASS] Clean Repository (Zero Defects): score=100, verdict=ready
✔ [PASS] Single Red Defect (Leaked Secret): score=86, verdict=not_ready
✔ [PASS] Single Orange Defect (Double Submit): score=93, verdict=launch_with_care
✔ [PASS] Unconfirmed Findings Do Not Deduct: score=100, verdict=ready

=== Evaluation Summary ===
✔ All 4 evaluation benchmarks PASSED.
```

---

## ⚙️ Environment Configuration Reference (`.env`)

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | Custom API or OpenAI-compatible endpoint. |
| `LLM_MODEL` | `deepseek-v4.1-flash-1017` | Primary AI model ID for audits and repair prompt generation. |
| `CUSTOM_API_KEY` | *(empty)* | Primary API key for Custom API endpoint. |
| `LLM_API_KEY` | *(empty)* | Fallback API key for Custom API endpoint. |
| `ALLOWED_REPO_DIR` | `/app/repos` | Isolated storage root for imported user repositories. |
| `PREFLIGHT_DB_PATH` | `/app/data/preflight.db` | SQLite database path with automatic fallback to `/tmp`. |
| `WEB_PORT` | `8001` | Exposed web dashboard HTTP port. |

---

## 📄 License

Preflight is open-source software licensed under the [MIT License](LICENSE).
