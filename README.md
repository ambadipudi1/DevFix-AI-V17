# DevFix AI — Autonomous Predictive Software Engineering & CI/CD Platform

DevFix AI is an autonomous, repository-level software engineering, predictive maintenance, and continuous delivery platform. It has evolved from a single-agent reactive debugger into an enterprise-grade **Autonomous Predictive Software Engineering System** featuring 10 specialized AI agents, an 18-tool Model Context Protocol (MCP) server, a custom PyTorch decoder-only Transformer built from scratch, and a 12-stage deterministic CI/CD pipeline deploying live to Render.

> **CURRENT STAGE: STAGE 11 (CONTINUOUS INTEGRATION & CLOUD DEPLOYMENT ORCHESTRATION)**  
> **Evolutionary Scope:** Stages 1 through 11 fully implemented, operational, and verified across 16 automated test suites (100% pass rate).  
> **Repository:** `vani17ambadipudi-sys/DevFix.ai`  
> **Production Live Service:** `https://devfix-ai-a7av.onrender.com`  
> **Production Health Check:** `https://devfix-ai-a7av.onrender.com/api/health`

---

## 1. Complete System Architecture Diagram

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                DEVELOPER CLIENTS & AGENTS                              │
│         Browser UI (React 19 + Tailwind CSS)  │  External MCP Clients (Claude, Cursor) │
└───────────────────────────────────────────┬────────────────────────────────────────────┘
                                            │ HTTP / JSON-RPC / SSE
                                            ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                        API GATEWAY & SECURITY PERIMETER LAYER                          │
│  ├── Helmet HTTP Headers & Strict CORS Allowlist                                       │
│  ├── Sliding-Window IP Rate Limiters (General: 200/min, Analysis: 30/min, Auth: 10/min) │
│  ├── Request Tracing & Correlation IDs (X-Request-Id)                                  │
│  ├── JWT Authentication & RBAC Middleware                                              │
│  └── Active Health Gate Probes (/api/health, /api/health/dependencies)                  │
└───────────────────────────────────────────┬────────────────────────────────────────────┘
                                            │ Verified Requests
                                            ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                       AUTONOMOUS MULTI-AGENT REASONING CORE                            │
│                                                                                        │
│  ┌──────────────────────────────────────────────────────────────────────────────────┐  │
│  │                            PREDICTION & ORCHESTRATION                            │  │
│  │        Manager Agent (Stage 3)        │      Prediction Manager Agent (Stage 10) │  │
│  └──────────────────────────┬───────────────────────────────────────┬───────────────┘  │
│                             │                                       │                  │
│             ┌───────────────┴───────────────┐       ┌───────────────┴───────────────┐  │
│             ▼                               ▼       ▼                               ▼  │
│    ┌──────────────────┐           ┌──────────────────┐    ┌──────────────────┐         │
│    │  Analyzer Agent  │           │   Fixer Agent    │    │ Trend Analyzer   │         │
│    │ (Static/AST/Bug) │           │ (Surgical Patch) │    │ (30-day Drift)   │         │
│    └────────┬─────────┘           └────────┬─────────┘    └────────┬─────────┘         │
│             │                              │                       │                   │
│             ▼                              ▼                       ▼                   │
│    ┌──────────────────┐           ┌──────────────────┐    ┌──────────────────┐         │
│    │   Tester Agent   │           │  Reviewer Agent  │    │ Risk Agents      │         │
│    │ (Sandbox E2E/Reg)│           │ (Quality Guard)  │    │(Quality/Sec/Dep) │         │
│    └──────────────────┘           └──────────────────┘    └────────┬─────────┘         │
│                                                                    ▼                   │
│                                                           ┌──────────────────┐         │
│                                                           │Preventive Planner│         │
│                                                           └──────────────────┘         │
└───────────────────────────────────────────┬────────────────────────────────────────────┘
                                            │
                    ┌───────────────────────┴───────────────────────┐
                    ▼                                               ▼
┌───────────────────────────────────────┐       ┌────────────────────────────────────────┐
│      MODEL CONTEXT PROTOCOL (MCP)     │       │    HYBRID MODEL ROUTING CONTROLLER     │
│       STANDARDIZED TOOL REGISTRY      │       │                                        │
│  ├── 1. inspect_project               │       │  ┌──────────────────────────────────┐  │
│  ├── 2. read_project_file             │       │  │ User Override / Model Preference │  │
│  ├── 3. search_project                │       │  └──────────────────┬───────────────┘  │
│  ├── 4. run_code                      │       │                     │                  │
│  ├── 5. run_tests                     │       │         ┌───────────┼───────────┐      │
│  ├── 6. generate_diff                 │       │         ▼           ▼           ▼      │
│  ├── 7. apply_patch                   │       │    ┌─────────┐ ┌─────────┐ ┌─────────┐ │
│  ├── 8. git_status                    │       │    │ Gemini  │ │ Local   │ │ Rule    │ │
│  ├── 9. git_diff                      │       │    │ 2.5 Flash│ │Transf. │ │ Based   │ │
│  ├── 10. search_documentation         │       │    │ (Cloud) │ │ (CPU)   │ │ Static  │ │
│  ├── 11. get_repository_history       │       │    └─────────┘ └─────────┘ └─────────┘ │
│  ├── 12. get_test_history             │       └────────────────────────────────────────┘
│  ├── 13. get_build_history            │
│  ├── 14. get_security_history         │
│  ├── 15. get_dependency_history       │
│  ├── 16. get_performance_history      │
│  ├── 17. get_change_hotspots          │
│  └── 18. get_maintenance_history      │
└───────────────────┬───────────────────┘
                    │
                    ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                        EXECUTION RUNTIME & LOCAL DATA LAYER                            │
│  ├── Isolated Process Sandbox (Memory Capped, Watchdog SIGKILL Timers)                 │
│  ├── Python 3.10 Virtual Environment (/opt/venv) with PyTorch CPU & NumPy              │
│  ├── SQLite / Encrypted JSON Data Store (data/devfix.json, schemas, telemetry)         │
│  └── Structured Structured JSON File System Logger (logs/devfix.log)                   │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. CI/CD & Production Cloud Deployment Architecture

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                         DEVELOPER COMMITS & CODE REPOSITORIES                          │
│               Local Workspace  ───>  git push origin main                              │
│                                          │                                             │
│                                          ▼                                             │
│               GitHub Repository: vani17ambadipudi-sys/DevFix.ai                        │
└──────────────────────────────────────────┬─────────────────────────────────────────────┘
                                           │ GitHub Webhook Trigger
                                           ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                   GITHUB ACTIONS CI VALIDATION PIPELINE (.github/workflows/ci.yml)     │
│                                                                                        │
│  Stage 01: actions/checkout@v4                                                         │
│  Stage 02: actions/setup-node@v4 (Node.js 22 + npm cache)                              │
│  Stage 03: actions/setup-python@v5 (Python 3.10 + pip cache)                           │
│  Stage 04: npm ci (Deterministic package-lock.json verification)                       │
│  Stage 05: pip install -r requirements.txt (PyTorch CPU, NumPy, Matplotlib)           │
│  Stage 06: npm run lint (TypeScript ESLint AST rules)                                  │
│  Stage 07: npm run typecheck (tsc --noEmit compilation check)                          │
│  Stage 08: npm run test:unit (12 Unit Test Suites)                                      │
│  Stage 09: npm run test:integration (4 Integration Suites: E2E, Failures, Hotspots)    │
│  Stage 10: npm run build:frontend (Vite optimized React 19 bundle)                     │
│  Stage 11: npm run build:backend (esbuild production server bundle)                     │
│  Stage 12: docker build -t devfix-ai:ci . (Multi-Stage PEP 668 Container Validation)   │
└──────────────────────────────────────────┬─────────────────────────────────────────────┘
                                           │
                        ┌──────────────────┴──────────────────┐
                        │ All 12 Stages Pass (100% Verified)  │
                        └──────────────────┬──────────────────┘
                                           │
                                           ▼
┌────────────────────────────────────────────────────────────────────────────────────────┐
│               STAGE 2: CONTINUOUS DEPLOYMENT GATEWAY (Render Production)               │
│                                                                                        │
│  1. Check Secrets Guard: [ -n "$RENDER_DEPLOY_HOOK_URL" ]                              │
│  2. Dispatch Webhook: curl -s -S -X POST "$RENDER_DEPLOY_HOOK_URL"                     │
│  3. Render Cloud Webhook Acknowledged & Container Rollout Triggered                    │
│                                                                                        │
│     ┌───────────────────────────────────────────────────────────────────────────┐      │
│     │                      RENDER CLOUD RUNTIME (Oregon Region)                 │      │
│     │  ├── Docker Image Pull & Layer Cache                                      │      │
│     │  ├── Multi-stage Container Execution (non-root devfixuser:1001)           │      │
│     │  ├── /opt/venv Python Environment with Torch CPU                          │      │
│     │  └── Application Bound to Port 3000                                       │      │
│     └─────────────────────────────────────┬─────────────────────────────────────┘      │
│                                           │                                            │
│  4. Post-Deploy Health Check Probe:       │                                            │
│     curl -f https://devfix-ai-a7av.onrender.com/api/health                             │
│     Polls every 10s up to 240s until HTTP 200 OK verified                              │
│                                                                                        │
│  5. Operations Dashboard Sync:                                                         │
│     DevFix AI UI automatically streams workflow duration, commit SHA, and stages matrix│
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Evidence-First 5-Layer Model (Stage 10 Predictive Engineering)

Every risk assessment and preventive recommendation provides complete evidentiary traceability:

```text
┌────────────────────────────────────────────────────────────────────────────────────────┐
│ 1. OBSERVATION                                                                         │
│    Recorded 8 test failures in src/payments module over the observation window.        │
├────────────────────────────────────────────────────────────────────────────────────────┤
│ 2. MEASURED EVIDENCE                                                                   │
│    Database telemetry records 8 failing test executions out of 20 runs over the past   │
│    30 days (40% failure frequency). Hotspot churn frequency: 14 commits in 28 days.   │
├────────────────────────────────────────────────────────────────────────────────────────┤
│ 3. AI INTERPRETATION                                                                   │
│    The payments module exhibits elevated defect density and risk of regression during  │
│    high-throughput billing cycles due to timeout race conditions in gateway clients.   │
├────────────────────────────────────────────────────────────────────────────────────────┤
│ 4. UNCERTAINTY & LIMITATIONS                                                           │
│    Historical telemetry is bounded to the past 30 days; tests may not exercise 100% of │
│    all localized branches or third-party bank error codes.                             │
├────────────────────────────────────────────────────────────────────────────────────────┤
│ 5. ACTIONABLE RECOMMENDATION                                                           │
│    Expand automated regression tests targeting payment gateway timeout handling and   │
│    currency float precision. Refactor retry loop into exponential backoff with jitter. │
└────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Specialized Autonomous Agent Layer

| Agent | Responsibility | Core Method / Tool | Primary Artifact |
|:---|:---|:---|:---|
| **Manager Agent** | High-level orchestration, session state, strategy planning. | `orchestrate()` | `DebugSession` |
| **Analyzer Agent** | Static syntax analysis, AST inspection, exception root cause. | `analyzeCode()` | `AnalysisResult` |
| **Fixer Agent** | Generates surgical, minimal code modifications with diffs. | `generateFix()` | `FixResult` |
| **Tester Agent** | Executes code inside isolated sandbox, runs test suites. | `verifyFix()` | `TestResult` |
| **Reviewer Agent** | Audits code quality, verifies zero regressions, enforces safety. | `reviewFix()` | `ReviewResult` |
| **Pipeline Auditor Agent** | Audits all 12 CI stages, checks build tool contracts and flags. | `auditPipeline()` | `AuditReport` |
| **Comm Auditor Agent** | Validates structured payload contracts between all agents. | `validatePayload()` | `CommValidation` |
| **Model Router Agent** | Evaluates model latency, user preference, and offline safety. | `routeModel()` | `RoutingDecision` |
| **Error Specialist Agent** | Traps rate limits and network drops; activates local fallback. | `handleError()` | `FallbackState` |
| **Autonomous Validator Agent** | Runs end-to-end multi-agent self-correction and health probes. | `runValidation()` | `ValidationSummary` |
| **Trend Analyzer Agent** | Analyzes 4-week failure trajectories and performance drift. | `analyzeTrends()` | `TrendAnalysisResult`|
| **Quality Risk Agent** | Analyzes test failure frequency, churn, and cyclomatic complexity.| `assessQualityRisk()` | `QualityRiskAssessment` |
| **Security Risk Agent** | Audits static analysis warnings, timing attacks, CORS advisories. | `assessSecurityRisk()` | `SecurityRiskAssessment` |
| **Dependency Risk Agent** | Evaluates dependency age, published CVEs, and lockfile drifts. | `assessDependencyRisk()`| `DependencyRiskAssessment`|
| **Preventive Planner Agent** | Formulates prioritized preventive maintenance tasks with diffs. | `generatePlan()` | `PreventiveRecommendation[]` |

---

## 5. Model Context Protocol (MCP) Tools Registry (18 Tools)

The Model Context Protocol Server exposes 18 standardized tools supporting full workspace inspection, code modification, repository engineering, and predictive telemetry:

1. `inspect_project`: Multi-file directory and manifest tree inspector.
2. `read_project_file`: Traversal-safe file reader preventing path escapes.
3. `search_project`: Symbol and keyword search across permitted workspace files.
4. `run_code`: Subprocess execution sandbox with watchdog timers.
5. `run_tests`: Executes allowlisted test suites (`npm test`, `pytest`, `cargo test`, `go test`).
6. `generate_diff`: Generates standard unified diff comparing original vs patched workspace.
7. `apply_patch`: Writes surgical modifications inside workspace boundaries.
8. `git_status`: Safe read-only inspection of git status.
9. `git_diff`: Safe read-only inspection of uncommitted git diffs.
10. `search_documentation`: Curated language documentation and idiom search across 9 languages.
11. `get_repository_history`: Aggregated engineering telemetry overview across all dimensions.
12. `get_test_history`: Authentic recorded test execution runs and failure frequencies over time.
13. `get_build_history`: Build success rates, durations, and CI failure steps.
14. `get_security_history`: Security advisories and static analysis findings.
15. `get_dependency_history`: Package inventory, version drift, and known vulnerabilities.
16. `get_performance_history`: API durations and P95 latency measurements.
17. `get_change_hotspots`: Frequently modified modules and churn correlation scores.
18. `get_maintenance_history`: Chronological record of past bug fixes and emergency patches.

---

## 6. Evolutionary Roadmap (Stages 1 through 11)

| Stage | Name | Key Capabilities | Status |
|:---:|:---|:---|:---:|
| **Stage 1** | Single AI Agent | Static analysis, beginner-friendly explanations, bug fixes | ✓ Verified |
| **Stage 2** | Agent + Sandbox Execution | Subprocess execution, real stderr/stdout feedback, automated self-correction | ✓ Verified |
| **Stage 3** | 5-Agent Multi-Agent System | Manager, Analyzer, Fixer, Tester, and Reviewer collaboration | ✓ Verified |
| **Stage 4** | Multi-Agent + MCP Server | Standardized Model Context Protocol with 4 initial developer tools & audit | ✓ Verified |
| **Stage 5** | Transformer Lab | Custom decoder-only Transformer built and trained from scratch on CPU | ✓ Verified |
| **Stage 6** | Hybrid Model Routing | Intelligent router (Google Gemini ↔ Local Transformer ↔ Static Fallback) | ✓ Verified |
| **Stage 7** | Production Engineering | Sliding-window rate limiters, JWT authentication, request tracing, health gates | ✓ Verified |
| **Stage 8** | Repository Engineering | Multi-file scanning, bug reproduction, surgical patching, zero-regression check | ✓ Verified |
| **Stage 9** | Continuous Maintenance | Continuous quality scoring, change hotspots, test history tracking | ✓ Verified |
| **Stage 10** | Predictive Engineering | 5-layer evidence chain, 4-week trend analysis, preventive maintenance recommendations | ✓ Verified |
| **Stage 11** | **CI/CD & Cloud Orchestration** | **12-stage GitHub Actions pipeline, Render CD deploy hook, live `/api/health` probes** | **● Active & Operational** |

---

## 7. Automated Test Suite Inventory (16 Test Suites Passing)

```bash
# Run all 16 automated test suites (12 unit + 4 integration)
npm test

# Run unit tests only (12 suites)
npm run test:unit

# Run integration tests only (4 suites)
npm run test:integration
```

### Complete Test Suites Inventory:
1. `Unit: Request & Path Validator` — Language allowlists and path traversal detection.
2. `Unit: Secure Code Execution Sandbox` — Process isolation, resource limits, and language validation.
3. `Unit: Hybrid Intelligence Model Router` — Model selection, user overrides, and static fallback.
4. `Unit: MCP Server & Tool Registry` — Tool inventories, documentation queries, and input schemas.
5. `Unit: Repository Scanner & Path Safety` — Manifest parsing, framework detection, and secret exclusion.
6. `Unit: Patch System, Diffs & Checkpoints` — Checkpoints, atomic rollbacks, and unified diffs.
7. `Unit: Web Technologies Static Analysis & Linting` — HTML, CSS, JavaScript linting and DOM validation.
8. `Unit: Continuous Quality Service & Health Gates` — Automated quality score, health gates, and regression tracking.
9. `Unit: Prediction & Risk Engine` — Risk scoring, signal aggregation, confidence scoring, and unknown handling.
10. `Unit: MCP Prediction & Historical Telemetry Tools` — Phase 10 MCP tool inventory and query execution.
11. `Unit: CI/CD Pipeline & Live Health Gate Integrity` — Pipeline stage contracts, token security, and database health.
12. `Unit: Specialized Debugging Agents` — Pipeline, Communication, Router, Error Specialist, and Autonomous Validation agents.
13. `Integration: Single-Snippet E2E Pipeline` — End-to-end off-by-one verification.
14. `Integration: Failure Modes & Watchdog Timeouts` — Infinite loop watchdog `SIGKILL` termination.
15. `Integration: Autonomous Repository Workflow` — Full Section 38 repository workflow (reproduction to approval).
16. `Integration: Predictive Workflow & Recommendation Decisions` — End-to-end predictive pipeline and recommendation transitions.

---

## 8. Deployment Runbook for GitHub & Render

### Step 1: Push Code to GitHub
```bash
git init
git add .
git commit -m "feat: complete DevFix AI platform"
git branch -M main
git remote add origin https://github.com/vani17ambadipudi-sys/DevFix.ai.git
git push -u origin main
```

### Step 2: Configure Render Cloud Web Service
1. Open the [Render Dashboard](https://dashboard.render.com).
2. Create a new **Web Service** or use **Blueprint** pointing to `render.yaml`.
3. Select repository `vani17ambadipudi-sys/DevFix.ai`.
4. Runtime: **Docker** (uses `/Dockerfile`).
5. Health Check Path: `/api/health`.

### Step 3: Add Deploy Hook Secret to GitHub Actions
1. On Render, go to your service **Settings** $\rightarrow$ scroll to **Deploy Hook** $\rightarrow$ copy the hook URL:
   `https://api.render.com/deploy/srv-xxxx?key=yyyy`
2. In your GitHub repository:
   Navigate to `https://github.com/vani17ambadipudi-sys/DevFix.ai/settings/secrets/actions`
3. Click **New repository secret**:
   - **Name**: `RENDER_DEPLOY_HOOK_URL`
   - **Value**: Paste the Render Deploy Hook URL.

### Step 4: Verification
Every push to `main` will automatically trigger the 12 CI stages in `.github/workflows/ci.yml`. Once verified, GitHub Actions dispatches the webhook to Render and verifies `https://devfix-ai-a7av.onrender.com/api/health` until 200 OK.

---

## 9. Local Installation & Development

```bash
# 1. Deterministic dependency install
npm ci

# 2. Run TypeScript compiler and ESLint
npm run lint
npm run typecheck

# 3. Run all test suites
npm test

# 4. Build frontend and backend production bundles
npm run build:frontend
npm run build:backend

# 5. Start dev server on port 3000
npm run dev

# 6. Verify health endpoint
curl -s http://localhost:3000/api/health
```

Navigate to `http://localhost:3000` to access the full interactive interface:
- **Workspace**: Single-snippet reactive debugging and agent collaboration.
- **Repository Debugger**: Full repository multi-file scanning, bug reproduction, and surgical diffs.
- **Quality & Predictive Ops**: Continuous signals, historical telemetry, and preventive recommendations.
- **Transformer Lab**: Custom decoder-only Transformer training and attention head visualization.
- **Telemetry & CI/CD**: Live GitHub Actions workflow status, pre-flight pipeline simulator, and health checks.
- **About**: Evolution roadmap, architecture blueprints, and engineering specifications.
