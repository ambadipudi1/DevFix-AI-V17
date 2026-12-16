import React, { useState } from 'react';
import {
  Bot,
  Terminal,
  ShieldCheck,
  CheckCircle2,
  Layers,
  Workflow,
  Wrench,
  Users,
  Compass,
  Search,
  RotateCw,
  Server,
  FileCode,
  FolderTree,
  BookOpen,
  Shield,
  Zap,
  Cpu,
  Activity,
  FolderGit2,
  TrendingUp,
  Flame,
  GitBranch,
  Box,
  Copy,
  Check,
  ExternalLink,
  Cloud,
  ArrowRight,
} from 'lucide-react';

export const AboutPage: React.FC = () => {
  const [activeArchTab, setActiveArchTab] = useState<'system' | 'cicd' | 'predictive' | 'agents' | 'files'>('system');
  const [copiedSection, setCopiedSection] = useState<string | null>(null);

  const handleCopy = (text: string, id: string) => {
    navigator.clipboard.writeText(text);
    setCopiedSection(id);
    setTimeout(() => setCopiedSection(null), 2000);
  };

  const systemArchAscii = `+---------------------------------------------------------------------------------------+
|                               DEVELOPER CLIENTS & AGENTS                              |
|         Browser UI (React 19 + Tailwind CSS)  |  External MCP Clients (Claude, Cursor)|
+-------------------------------------------+-------------------------------------------+
                                            | HTTP / JSON-RPC / SSE
                                            v
+---------------------------------------------------------------------------------------+
|                        API GATEWAY & SECURITY PERIMETER LAYER                         |
|  * Helmet HTTP Headers & Strict CORS Allowlist                                        |
|  * Sliding-Window IP Rate Limiters (General: 200/min, Analysis: 30/min, Auth: 10/min) |
|  * Request Tracing & Correlation IDs (X-Request-Id)                                   |
|  * JWT Authentication & RBAC Middleware                                               |
|  * Active Health Gate Probes (/api/health, /api/health/dependencies)                  |
+-------------------------------------------+-------------------------------------------+
                                            | Verified Requests
                                            v
+---------------------------------------------------------------------------------------+
|                       AUTONOMOUS MULTI-AGENT REASONING CORE                           |
|                                                                                       |
|  +---------------------------------------------------------------------------------+  |
|  |                           PREDICTION & ORCHESTRATION                            |  |
|  |        Manager Agent (Stage 3)        |     Prediction Manager Agent (Stage 10) |  |
|  +--------------------------+---------------------------------------+--------------+  |
|                             |                                       |                 |
|             +---------------+---------------+       +---------------+---------------+ |
|             v                               v       v                               v |
|    +------------------+           +------------------+    +------------------+        |
|    |  Analyzer Agent  |           |   Fixer Agent    |    | Trend Analyzer   |        |
|    | (Static/AST/Bug) |           | (Surgical Patch) |    | (30-day Drift)   |        |
|    +--------+---------+           +--------+---------+    +--------+---------+        |
|             |                              |                       |                  |
|             v                              v                       v                  |
|    +------------------+           +------------------+    +------------------+        |
|    |   Tester Agent   |           |  Reviewer Agent  |    | Risk Agents      |        |
|    | (Sandbox E2E/Reg)|           | (Quality Guard)  |    |(Quality/Sec/Dep) |        |
|    +------------------+           +------------------+    +--------+---------+        |
|                                                                    v                  |
|                                                           +------------------+        |
|                                                           |Preventive Planner|        |
|                                                           +------------------+        |
+-------------------------------------------+-------------------------------------------+
                                            |
                    +-----------------------+-----------------------+
                    v                                               v
+---------------------------------------+       +---------------------------------------+
|      MODEL CONTEXT PROTOCOL (MCP)     |       |    HYBRID MODEL ROUTING CONTROLLER    |
|       STANDARDIZED TOOL REGISTRY      |       |                                       |
|  * 1. inspect_project                 |       |  +---------------------------------+  |
|  * 2. read_project_file               |       |  | User Override / Model Selection |  |
|  * 3. search_project                  |       |  +----------------+----------------+  |
|  * 4. run_code                        |       |                   |                   |
|  * 5. run_tests                       |       |       +-----------+-----------+       |
|  * 6. generate_diff                   |       |       v           v           v       |
|  * 7. apply_patch                     |       |  +---------+ +---------+ +---------+  |
|  * 8. git_status                      |       |  | Gemini  | | Local   | | Rule    |  |
|  * 9. git_diff                        |       |  | 2.5     | |Transf.  | | Based   |  |
|  * 10. search_documentation           |       |  | Flash   | | (CPU)   | | Static  |  |
|  * 11. get_repository_history         |       |  +---------+ +---------+ +---------+  |
|  * 12. get_test_history               |       +---------------------------------------+
|  * 13. get_build_history              |
|  * 14. get_security_history           |
|  * 15. get_dependency_history         |
|  * 16. get_performance_history        |
|  * 17. get_change_hotspots            |
|  * 18. get_maintenance_history        |
+-------------------+-------------------+
                    |
                    v
+---------------------------------------------------------------------------------------+
|                        EXECUTION RUNTIME & LOCAL DATA LAYER                           |
|  * Isolated Process Sandbox (Memory Capped, Watchdog SIGKILL Timers)                  |
|  * Python 3.10 Virtual Environment (/opt/venv) with PyTorch CPU & NumPy               |
|  * SQLite / Encrypted JSON Data Store (data/devfix.json, schemas, telemetry)          |
|  * Structured JSON File System Logger (logs/devfix.log)                               |
+---------------------------------------------------------------------------------------+`;

  const cicdArchAscii = `+---------------------------------------------------------------------------------------+
|                         DEVELOPER COMMITS & CODE REPOSITORIES                         |
|               Local Workspace  --->  git push origin main                             |
|                                          |                                            |
|                                          v                                            |
|               GitHub Repository: vani17ambadipudi-sys/DevFix.ai                       |
+------------------------------------------+--------------------------------------------+
                                           | GitHub Webhook Trigger
                                           v
+---------------------------------------------------------------------------------------+
|                  GITHUB ACTIONS CI VALIDATION PIPELINE (.github/workflows/ci.yml)     |
|                                                                                       |
|  Stage 01: actions/checkout@v4                                                        |
|  Stage 02: actions/setup-node@v4 (Node.js 22 + npm cache)                             |
|  Stage 03: actions/setup-python@v5 (Python 3.10 + pip cache)                          |
|  Stage 04: npm ci (Deterministic package-lock.json verification)                      |
|  Stage 05: pip install -r requirements.txt (PyTorch CPU, NumPy, Matplotlib)          |
|  Stage 06: npm run lint (TypeScript ESLint AST rules)                                 |
|  Stage 07: npm run typecheck (tsc --noEmit compilation check)                         |
|  Stage 08: npm run test:unit (12 Unit Test Suites)                                     |
|  Stage 09: npm run test:integration (4 Integration Suites: E2E, Failures, Hotspots)   |
|  Stage 10: npm run build:frontend (Vite optimized React 19 bundle)                    |
|  Stage 11: npm run build:backend (esbuild production server bundle)                    |
|  Stage 12: docker build -t devfix-ai:ci . (Multi-Stage PEP 668 Container Validation)  |
+------------------------------------------+--------------------------------------------+
                                           |
                        +------------------+------------------+
                        | All 12 Stages Pass (100% Verified)  |
                        +------------------+------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
|               STAGE 2: CONTINUOUS DEPLOYMENT GATEWAY (Render Production)              |
|                                                                                       |
|  1. Check Secrets Guard: [ -n "$RENDER_DEPLOY_HOOK_URL" ]                             |
|  2. Dispatch Webhook: curl -s -S -X POST "$RENDER_DEPLOY_HOOK_URL"                    |
|  3. Render Cloud Webhook Acknowledged & Container Rollout Triggered                   |
|                                                                                       |
|     +---------------------------------------------------------------------------+     |
|     |                      RENDER CLOUD RUNTIME (Oregon Region)                 |     |
|     |  * Docker Image Pull & Layer Cache                                        |     |
|     |  * Multi-stage Container Execution (non-root devfixuser:1001)             |     |
|     |  * /opt/venv Python Environment with Torch CPU                            |     |
|     |  * Application Bound to Port 3000                                         |     |
|     +-------------------------------------+-------------------------------------+     |
|                                           |                                           |
|  4. Post-Deploy Health Check Probe:       |                                           |
|     curl -f https://devfix-ai-a7av.onrender.com/api/health                            |
|     Polls every 10s up to 240s until HTTP 200 OK verified                             |
|                                                                                       |
|  5. Operations Dashboard Sync:                                                        |
|     DevFix AI UI automatically streams workflow duration, commit SHA, and stages matrix|
+---------------------------------------------------------------------------------------+`;

  const predictiveArchAscii = `+---------------------------------------------------------------------------------------+
|                     EVIDENCE-FIRST PREDICTIVE MAINTENANCE PIPELINE                    |
+---------------------------------------------------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| 1. OBSERVATION LAYER                                                                  |
|    Recorded 8 test failures in src/payments module over the observation window.       |
+---------------------------------------------------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| 2. MEASURED EVIDENCE LAYER                                                            |
|    Database telemetry records 8 failing test executions out of 20 runs over the past  |
|    30 days (40% failure frequency). Hotspot churn frequency: 14 commits in 28 days.  |
+---------------------------------------------------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| 3. AI INTERPRETATION LAYER                                                            |
|    The payments module exhibits elevated defect density and risk of regression during |
|    high-throughput billing cycles due to timeout race conditions in gateway clients.  |
+---------------------------------------------------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| 4. UNCERTAINTY & LIMITATIONS LAYER                                                    |
|    Historical telemetry is bounded to the past 30 days; tests may not exercise 100% of|
|    all localized branches or third-party bank error codes.                            |
+---------------------------------------------------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| 5. ACTIONABLE RECOMMENDATION LAYER                                                    |
|    Expand automated regression tests targeting payment gateway timeout handling and  |
|    currency float precision. Refactor retry loop into exponential backoff with jitter.|
+---------------------------------------------------------------------------------------+
                                           |
                                           v
+---------------------------------------------------------------------------------------+
| DEVELOPER APPROVAL GATE: [Accept Recommendation]  --->  Generates Patch Diff          |
+---------------------------------------------------------------------------------------+`;

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-10 animate-fadeIn font-sans">
      {/* Hero Section */}
      <div className="text-center max-w-3xl mx-auto mb-10">
        <div className="inline-flex items-center gap-2 px-3.5 py-1 rounded-full bg-indigo-950/90 border border-indigo-500/60 text-indigo-300 font-mono text-xs font-semibold uppercase tracking-wider mb-4 shadow-lg shadow-indigo-900/20">
          <GitBranch className="w-3.5 h-3.5 text-indigo-400" />
          <span>CURRENT STAGE: STAGE 11 (CONTINUOUS INTEGRATION &amp; CLOUD DEPLOYMENT)</span>
        </div>
        <h1 className="text-3xl sm:text-4xl font-extrabold text-slate-100 tracking-tight font-mono mb-4">
          DevFix AI Platform Architecture
        </h1>
        <p className="text-base sm:text-lg text-slate-300 leading-relaxed font-sans">
          From reactive single-snippet debugging to an enterprise-grade{' '}
          <span className="text-indigo-400 font-semibold font-mono">Predictive Software Engineering Platform</span>{' '}
          with 10 autonomous agents, an 18-tool MCP server, custom Transformer models, and automated 12-stage Render cloud deployment.
        </p>
      </div>

      {/* Production Connected Banner */}
      <div className="bg-[#111726] border border-indigo-500/40 rounded-2xl p-5 mb-10 flex flex-col md:flex-row md:items-center justify-between gap-4 text-xs font-mono">
        <div className="flex flex-wrap items-center gap-4">
          <div className="flex items-center gap-2">
            <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse"></span>
            <span className="text-slate-400">Target Repository:</span>
            <a
              href="https://github.com/vani17ambadipudi-sys/DevFix.ai"
              target="_blank"
              rel="noopener noreferrer"
              className="font-bold text-indigo-300 hover:text-indigo-200 flex items-center gap-1 transition"
            >
              vani17ambadipudi-sys/DevFix.ai
              <ExternalLink className="w-3 h-3 text-indigo-400" />
            </a>
          </div>
          <div className="h-4 w-px bg-slate-700 hidden sm:block"></div>
          <div className="flex items-center gap-1.5 text-slate-400">
            <Cloud className="w-3.5 h-3.5 text-cyan-400" />
            <span>Render Production:</span>
            <a
              href="https://devfix-ai-a7av.onrender.com"
              target="_blank"
              rel="noopener noreferrer"
              className="text-cyan-300 hover:underline"
            >
              devfix-ai-a7av.onrender.com
            </a>
          </div>
          <div className="h-4 w-px bg-slate-700 hidden sm:block"></div>
          <div className="flex items-center gap-1.5 text-slate-400">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
            <span>Test Suites:</span>
            <span className="text-emerald-400 font-bold">16/16 Passed (100%)</span>
          </div>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* SECTION 1: INTERACTIVE ARCHITECTURE DIAGRAMS & BLUEPRINTS */}
      {/* ========================================================================= */}
      <div className="bg-[#101728] border border-slate-800 rounded-2xl p-6 sm:p-8 mb-12 shadow-2xl space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-xl font-bold font-mono text-white flex items-center gap-2.5">
              <Layers className="w-5 h-5 text-indigo-400" />
              Technical Architecture Diagrams &amp; Data Flow Blueprints
            </h2>
            <p className="text-xs text-slate-400 mt-1">
              Select any architecture view to inspect system layers, protocols, and data pathways.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => {
                const text =
                  activeArchTab === 'system'
                    ? systemArchAscii
                    : activeArchTab === 'cicd'
                    ? cicdArchAscii
                    : predictiveArchAscii;
                handleCopy(text, activeArchTab);
              }}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-300 rounded-xl text-xs font-mono transition"
            >
              {copiedSection === activeArchTab ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span>{copiedSection === activeArchTab ? 'Copied Diagram!' : 'Copy Diagram'}</span>
            </button>
          </div>
        </div>

        {/* Architecture Navigation Tabs */}
        <div className="flex flex-wrap gap-2 pt-1">
          {[
            { id: 'system', label: '1. Full-Stack System Architecture', icon: Server },
            { id: 'cicd', label: '2. CI/CD & Render Cloud Pipeline', icon: GitBranch },
            { id: 'predictive', label: '3. 5-Layer Evidence-First Model', icon: TrendingUp },
            { id: 'agents', label: '4. Autonomous Multi-Agent Hierarchy', icon: Users },
            { id: 'files', label: '5. Complete Codebase Reference', icon: FileCode },
          ].map((tab) => {
            const Icon = tab.icon;
            const isActive = activeArchTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveArchTab(tab.id as any)}
                className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-xs font-mono font-medium transition ${
                  isActive
                    ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30 font-semibold'
                    : 'bg-[#0b0f17] text-slate-400 hover:text-slate-200 border border-slate-800'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        {/* View 1: Full System Architecture */}
        {activeArchTab === 'system' && (
          <div className="space-y-4 animate-fadeIn">
            <div className="p-4 bg-black/60 border border-slate-800/80 rounded-xl overflow-x-auto font-mono text-[11px] leading-relaxed text-indigo-200">
              <pre>{systemArchAscii}</pre>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs text-slate-300">
              <div className="p-3.5 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-1">
                <span className="font-bold text-indigo-400 flex items-center gap-1.5">
                  <ShieldCheck className="w-4 h-4" /> Gateway Security Perimeter
                </span>
                <p className="text-[11px] text-slate-400">
                  Sliding-window IP rate limiters, JWT authorization middleware, Helmet headers, and CORS allowlisting protect every endpoint.
                </p>
              </div>
              <div className="p-3.5 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-1">
                <span className="font-bold text-cyan-400 flex items-center gap-1.5">
                  <Cpu className="w-4 h-4" /> Hybrid Model Routing
                </span>
                <p className="text-[11px] text-slate-400">
                  Defaults to deterministic static analysis with zero API key requirements, or routes to configured Gemini when explicitly enabled; the standalone Transformer Lab runs separately for education.
                </p>
              </div>
              <div className="p-3.5 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-1">
                <span className="font-bold text-emerald-400 flex items-center gap-1.5">
                  <Server className="w-4 h-4" /> 18 Standardized MCP Tools
                </span>
                <p className="text-[11px] text-slate-400">
                  Model Context Protocol exposes project inspection, surgical diff patching, sandbox execution, and historical telemetry.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* View 2: CI/CD Pipeline Architecture */}
        {activeArchTab === 'cicd' && (
          <div className="space-y-4 animate-fadeIn">
            <div className="p-4 bg-black/60 border border-slate-800/80 rounded-xl overflow-x-auto font-mono text-[11px] leading-relaxed text-cyan-200">
              <pre>{cicdArchAscii}</pre>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs text-slate-300">
              <div className="p-3.5 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-1">
                <span className="font-bold text-cyan-400 flex items-center gap-1.5">
                  <GitBranch className="w-4 h-4" /> 12 Deterministic CI Stages
                </span>
                <p className="text-[11px] text-slate-400">
                  Node 22, Python 3.10 venv, ESLint, TypeScript compiler, 16 test suites, Vite frontend build, esbuild backend, and Docker validation.
                </p>
              </div>
              <div className="p-3.5 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-1">
                <span className="font-bold text-amber-400 flex items-center gap-1.5">
                  <Box className="w-4 h-4" /> PEP 668 Docker Container
                </span>
                <p className="text-[11px] text-slate-400">
                  Multi-stage build isolating Python dependencies in /opt/venv, running as unprivileged devfixuser (UID 1001) with curl HEALTHCHECK.
                </p>
              </div>
              <div className="p-3.5 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-1">
                <span className="font-bold text-emerald-400 flex items-center gap-1.5">
                  <Cloud className="w-4 h-4" /> Render CD &amp; Live Verification
                </span>
                <p className="text-[11px] text-slate-400">
                  Dispatches webhook to Render upon successful merge to main, probing /api/health every 10s until 200 OK confirms zero-downtime rollout.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* View 3: Predictive Maintenance Architecture */}
        {activeArchTab === 'predictive' && (
          <div className="space-y-4 animate-fadeIn">
            <div className="p-4 bg-black/60 border border-slate-800/80 rounded-xl overflow-x-auto font-mono text-[11px] leading-relaxed text-emerald-200">
              <pre>{predictiveArchAscii}</pre>
            </div>
            <div className="p-4 bg-[#0b0f17] border border-slate-800 rounded-xl text-xs space-y-2">
              <span className="font-bold text-emerald-400">The 5-Layer Evidence Chain Explained</span>
              <p className="text-slate-400 text-[11px] leading-relaxed">
                Rather than treating AI predictions as black-box mandates, DevFix AI strictly separates raw observations from empirical database measurements, model interpretations, acknowledged confidence limits, and human-verifiable maintenance diffs.
              </p>
            </div>
          </div>
        )}

        {/* View 4: Autonomous Multi-Agent Hierarchy */}
        {activeArchTab === 'agents' && (
          <div className="space-y-3 animate-fadeIn">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
              {[
                { name: 'Manager Agent', role: 'Orchestrator', desc: 'Directs debugging sessions, manages agent message schemas and consensus.' },
                { name: 'Analyzer Agent', role: 'Diagnostics', desc: 'Performs AST inspections, syntax validation, and exception stack traces.' },
                { name: 'Fixer Agent', role: 'Patch Synthesis', desc: 'Generates minimal, surgical code diffs respecting project boundaries.' },
                { name: 'Tester Agent', role: 'Sandbox Verification', desc: 'Executes patched code in sandboxed subshell and runs test suites.' },
                { name: 'Reviewer Agent', role: 'Quality Audit', desc: 'Verifies zero regressions, audits style adherence, and guarantees safety.' },
                { name: 'Pipeline Auditor Agent', role: 'CI Verification', desc: 'Validates all 12 stages of the GitHub Actions build pipeline.' },
                { name: 'Comm Auditor Agent', role: 'Schema Integrity', desc: 'Enforces structured JSON contracts between cooperating agents.' },
                { name: 'Model Router Agent', role: 'Latency Optimization', desc: 'Decides between Gemini Cloud, Local Transformer, and Static Fallback.' },
                { name: 'Error Specialist Agent', role: 'Resilience Fallback', desc: 'Traps API rate limits or network failures and switches to local engine.' },
                { name: 'Autonomous Validator', role: 'Health Self-Probe', desc: 'Runs end-to-end multi-agent self-correction and health probes.' },
                { name: 'Trend Analyzer Agent', role: 'Predictive Ops', desc: 'Analyzes 30-day failure frequencies and performance degradation.' },
                { name: 'Preventive Planner', role: 'Maintenance Plans', desc: 'Formulates prioritized preventive maintenance tasks with diffs.' },
              ].map((agent, idx) => (
                <div key={idx} className="p-3.5 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-white font-mono">{agent.name}</span>
                    <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800">
                      {agent.role}
                    </span>
                  </div>
                  <p className="text-[11px] text-slate-400">{agent.desc}</p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* View 5: Complete Codebase Directory Reference */}
        {activeArchTab === 'files' && (
          <div className="space-y-4 animate-fadeIn text-xs">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 font-mono text-[11px]">
              <div className="p-4 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-2">
                <span className="font-bold text-indigo-300">Backend &amp; Services Architecture</span>
                <div className="space-y-1 text-slate-400">
                  <div><code className="text-cyan-400">server.ts</code> — Express gateway, rate limiters, proxy routes</div>
                  <div><code className="text-cyan-400">server/services/cicdService.ts</code> — GitHub Actions &amp; Render telemetry</div>
                  <div><code className="text-cyan-400">server/routes/cicdRoutes.ts</code> — /status, /simulate-local-ci, /health-check</div>
                  <div><code className="text-cyan-400">server/services/mcpServer.ts</code> — 18 Model Context Protocol tools</div>
                  <div><code className="text-cyan-400">server/services/modelRouter.ts</code> — Hybrid model routing controller</div>
                  <div><code className="text-cyan-400">server/database/db.ts</code> — Telemetry store &amp; sample seed generator</div>
                </div>
              </div>

              <div className="p-4 bg-[#0b0f17] border border-slate-800 rounded-xl space-y-2">
                <span className="font-bold text-cyan-300">Frontend &amp; Deployment Architecture</span>
                <div className="space-y-1 text-slate-400">
                  <div><code className="text-cyan-400">src/components/CicdDashboardSection.tsx</code> — Real-time CI/CD operations UI</div>
                  <div><code className="text-cyan-400">src/pages/PredictiveDashboardPage.tsx</code> — Stage 10 predictive ops UI</div>
                  <div><code className="text-cyan-400">src/pages/TransformerLabPage.tsx</code> — Stage 5 custom Transformer trainer</div>
                  <div><code className="text-cyan-400">.github/workflows/ci.yml</code> — 12-stage CI + Render CD pipeline</div>
                  <div><code className="text-cyan-400">Dockerfile</code> — Multi-stage PEP 668 compliant container</div>
                  <div><code className="text-cyan-400">render.yaml</code> — Render Blueprint infrastructure spec</div>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ========================================================================= */}
      {/* SECTION 2: 11 EVOLUTIONARY STAGES ROADMAP */}
      {/* ========================================================================= */}
      <div className="mb-14">
        <h2 className="text-xl font-bold font-mono text-slate-200 mb-6 flex items-center gap-2">
          <Workflow className="w-5 h-5 text-purple-400" />
          Evolutionary Roadmap (Stages 1 through 11)
        </h2>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {/* Stage 1 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-slate-800 flex items-center justify-center text-slate-400 mb-2">
                <Bot className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 1</h4>
              <p className="text-[10px] text-slate-400 font-mono mb-2">Single Agent</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Static Analysis</div>
                <div>• Explanations</div>
                <div>• Bug Fixes</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 2 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-slate-800 flex items-center justify-center text-slate-400 mb-2">
                <Wrench className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 2</h4>
              <p className="text-[10px] text-slate-400 font-mono mb-2">Agent + Execution</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Subprocess Sandbox</div>
                <div>• stdout/stderr Feedback</div>
                <div>• Self-Correction</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 3 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-purple-950/50 flex items-center justify-center text-purple-400 mb-2">
                <Users className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 3</h4>
              <p className="text-[10px] text-purple-400 font-mono mb-2">5-Agent System</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Manager (Orchestrator)</div>
                <div>• Analyzer / Fixer</div>
                <div>• Tester / Reviewer</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 4 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-emerald-500/20 flex items-center justify-center text-emerald-400 mb-2">
                <Server className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 4</h4>
              <p className="text-[10px] text-emerald-400 font-mono mb-2">Multi-Agent + MCP</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Standardized Protocol</div>
                <div>• 4 Developer Tools</div>
                <div>• Real-time Audit</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 5 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-purple-500/20 flex items-center justify-center text-purple-400 mb-2">
                <Zap className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 5</h4>
              <p className="text-[10px] text-purple-400 font-mono mb-2">Transformer Lab</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Built from Scratch</div>
                <div>• PyTorch CPU Training</div>
                <div>• Causal Self-Attention</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 6 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-cyan-500/20 flex items-center justify-center text-cyan-400 mb-2">
                <Cpu className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 6</h4>
              <p className="text-[10px] text-cyan-400 font-mono mb-2">Hybrid Routing</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Multi-tier Router</div>
                <div>• Gemini &harr; Local Model</div>
                <div>• Offline Determinism</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 7 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-emerald-500/20 flex items-center justify-center text-emerald-400 mb-2">
                <Activity className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 7</h4>
              <p className="text-[10px] text-emerald-400 font-mono mb-2">Production Ops</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Tiered Rate Limiting</div>
                <div>• JWT Auth Middleware</div>
                <div>• Request Tracing</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 8 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-cyan-500/20 flex items-center justify-center text-cyan-400 mb-2">
                <FolderGit2 className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 8</h4>
              <p className="text-[10px] text-cyan-400 font-mono mb-2">Repository Eng.</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Multi-file Ingestion</div>
                <div>• Bug Reproduction</div>
                <div>• 0-Regression Checks</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 9 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-80">
            <div>
              <div className="w-7 h-7 rounded bg-amber-500/20 flex items-center justify-center text-amber-400 mb-2">
                <Flame className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-200 text-xs">Stage 9</h4>
              <p className="text-[10px] text-amber-400 font-mono mb-2">Continuous Maint.</p>
              <div className="text-[10px] font-mono text-slate-400 space-y-0.5">
                <div>• Signal Monitoring</div>
                <div>• Change Hotspots</div>
                <div>• Test Run History</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-slate-500 mt-3 pt-2 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 10 */}
          <div className="bg-[#0f1422] border border-slate-800 rounded-xl p-3.5 flex flex-col justify-between opacity-90">
            <div>
              <div className="w-7 h-7 rounded bg-indigo-500/20 flex items-center justify-center text-indigo-400 mb-2">
                <TrendingUp className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-100 text-xs">Stage 10</h4>
              <p className="text-[10px] text-indigo-400 font-mono mb-2">Predictive Eng.</p>
              <div className="text-[10px] font-mono text-slate-300 space-y-0.5">
                <div>• Trend Analysis</div>
                <div>• Evidence Correlation</div>
                <div>• Preventive Actions</div>
              </div>
            </div>
            <span className="text-[10px] font-mono text-indigo-400 font-semibold mt-3 pt-1 border-t border-slate-800">
              ✓ Verified
            </span>
          </div>

          {/* Stage 11 */}
          <div className="bg-[#111726] border-2 border-cyan-500 rounded-xl p-3.5 flex flex-col justify-between shadow-xl shadow-cyan-950/40 relative sm:col-span-2">
            <div className="absolute -top-2 left-2">
              <span className="px-1.5 py-0.2 rounded-full bg-cyan-500 text-slate-950 font-mono text-[8px] font-bold tracking-wider uppercase">
                ACTIVE &amp; DEPLOYED
              </span>
            </div>
            <div>
              <div className="w-7 h-7 rounded bg-cyan-500/20 flex items-center justify-center text-cyan-400 mb-2 mt-1">
                <GitBranch className="w-3.5 h-3.5" />
              </div>
              <h4 className="font-mono font-bold text-slate-100 text-xs">Stage 11</h4>
              <p className="text-[10px] text-cyan-400 font-mono mb-2">CI/CD &amp; Cloud Deployment</p>
              <div className="text-[10px] font-mono text-slate-300 space-y-0.5">
                <div>• 12-Stage GitHub Actions Pipeline (.github/workflows/ci.yml)</div>
                <div>• PEP 668 Virtualenv Multi-Stage Container (/Dockerfile)</div>
                <div>• Automated Render Continuous Delivery &amp; Live /api/health Probes</div>
              </div>
            </div>
            <span className="text-[9px] font-mono text-cyan-300 font-bold mt-3 pt-1 border-t border-slate-800 flex items-center gap-1">
              ● Live on Render: devfix-ai-a7av.onrender.com
            </span>
          </div>
        </div>
      </div>
    </div>
  );
};
