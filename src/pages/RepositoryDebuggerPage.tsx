import React, { useState, useEffect } from 'react';
import {
  FolderGit2,
  Upload,
  Play,
  RotateCw,
  CheckCircle2,
  AlertTriangle,
  FileCode,
  FolderTree,
  GitBranch,
  ShieldCheck,
  Sparkles,
  Terminal,
  Layers,
  XCircle,
  FileCheck2,
  Lock,
} from 'lucide-react';
import { authFetch, useAuthSession } from '../services/authClient';

interface Repository {
  id: string;
  name: string;
  originalPath: string;
  workspacePath: string;
  languages: string[];
  frameworks: string[];
  packageManager?: string;
  testFramework?: string;
  entryPoints: string[];
  filesCount: number;
  status: string;
  createdAt: string;
}

interface WorkflowStep {
  stage: string;
  status: 'pending' | 'running' | 'success' | 'failed';
  title: string;
  summary: string;
  timestamp?: string;
}

interface DiagnosisResult {
  repositoryId: string;
  issueId: string;
  patchId: string;
  analysis: any;
  reproduction: any;
  rootCause: any;
  plan: any;
  verification: any;
  regression: any;
  review: any;
  diffs: Array<{ file: string; unifiedDiff: string; additions: number; deletions: number }>;
  combinedDiff: string;
  status: 'proposed' | 'verified' | 'unverified' | 'failed';
  requiresDeveloperApproval: boolean;
  readOnlyMode?: boolean;
}

export const RepositoryDebuggerPage: React.FC = () => {
  const { isAuthenticated } = useAuthSession();
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<Repository | null>(null);
  const [isLoadingRepos, setIsLoadingRepos] = useState(false);
  const [isSeedingDemo, setIsSeedingDemo] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  // File Explorer State
  const [fileList, setFileList] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string | null>(null);
  const [isLoadingFile, setIsLoadingFile] = useState(false);

  // Issue & Pipeline State
  const [issueDescription, setIssueDescription] = useState(
    'Login API returns HTTP 500 when email is empty instead of returning 400 Bad Request.'
  );
  const [errorLogs, setErrorLogs] = useState(
    'Error: Database lookup requires non-empty email string.\n    at findUserByEmail (authService.js:9)\n    at handleLogin (auth.js:8)'
  );
  const [isRunningPipeline, setIsRunningPipeline] = useState(false);
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowStep[]>([]);
  const [diagnosisResult, setDiagnosisResult] = useState<DiagnosisResult | null>(null);
  const [approvalStatus, setApprovalStatus] = useState<'idle' | 'approved' | 'rejected' | 'unavailable'>('idle');
  const [approvalMessage, setApprovalMessage] = useState<string | null>(null);

  const fetchRepositories = async () => {
    if (!isAuthenticated) {
      setRepositories([]);
      setSelectedRepo(null);
      return;
    }
    setIsLoadingRepos(true);
    setStatusError(null);
    try {
      const res = await authFetch('/api/repositories');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusError(data?.error || `Failed to load repositories (${res.status})`);
        return;
      }
      if (data.success && data.data) {
        setRepositories(data.data);
        if (!selectedRepo && data.data.length > 0) {
          setSelectedRepo(data.data[0]);
        }
      }
    } catch (err: any) {
      setStatusError(err?.message || 'Failed to load repositories.');
    } finally {
      setIsLoadingRepos(false);
    }
  };

  useEffect(() => {
    fetchRepositories();
  }, [isAuthenticated]);

  useEffect(() => {
    if (!selectedRepo || !isAuthenticated) return;
    const fetchFiles = async () => {
      try {
        const res = await authFetch(`/api/repositories/${selectedRepo.id}/files`);
        const data = await res.json().catch(() => ({}));
        if (data.success && data.data?.files) {
          setFileList(data.data.files);
          if (data.data.files.length > 0) {
            loadFileContent(selectedRepo.id, data.data.files[0]);
          }
        }
      } catch (err: any) {
        setStatusError(err?.message || 'Failed to load repository files.');
      }
    };
    fetchFiles();
  }, [selectedRepo, isAuthenticated]);

  const loadFileContent = async (repoId: string, filePath: string) => {
    setSelectedFile(filePath);
    setIsLoadingFile(true);
    try {
      const res = await authFetch(`/api/repositories/${repoId}/file?path=${encodeURIComponent(filePath)}`);
      const data = await res.json().catch(() => ({}));
      if (data.success && data.data?.content !== undefined) {
        setFileContent(data.data.content);
      }
    } catch (err: any) {
      setStatusError(err?.message || 'Failed to load file content.');
    } finally {
      setIsLoadingFile(false);
    }
  };

  const handleSeedDemoRepo = async () => {
    setIsSeedingDemo(true);
    setStatusError(null);
    try {
      const res = await authFetch('/api/repositories/seed-demo', { method: 'POST' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        setStatusError(data?.error?.message || data?.error || `Failed to load demo repository (${res.status})`);
        return;
      }
      if (data.data) {
        setSelectedRepo(data.data);
        fetchRepositories();
      }
    } catch (err: any) {
      setStatusError(err?.message || 'Failed to load demo repository.');
    } finally {
      setIsSeedingDemo(false);
    }
  };

  const handleZipUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setStatusError(null);

    const reader = new FileReader();
    reader.onload = async () => {
      const base64 = (reader.result as string).split(',')[1];
      try {
        const res = await authFetch('/api/repositories/import-zip', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            zipBase64: base64,
            name: file.name.replace(/\.zip$/i, ''),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success && data.data) {
          setSelectedRepo(data.data);
          fetchRepositories();
        } else {
          setStatusError('Upload failed: ' + (data?.error?.message || data?.error || `HTTP ${res.status}`));
        }
      } catch (err: any) {
        setStatusError('Upload failed: ' + err.message);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleStartDiagnosis = async () => {
    if (!selectedRepo) return;
    setIsRunningPipeline(true);
    setDiagnosisResult(null);
    setApprovalStatus('idle');
    setApprovalMessage(null);
    setStatusError(null);

    const initialSteps: WorkflowStep[] = [
      { stage: 'understand', status: 'pending', title: 'Repository Analyst', summary: 'Indexing repo architecture and dependencies' },
      { stage: 'reproduce', status: 'pending', title: 'Bug Reproducer', summary: 'Checking reproduction script execution policy' },
      { stage: 'analyze', status: 'pending', title: 'Root Cause Analyzer', summary: 'Pinpointing code logic error with evidence' },
      { stage: 'plan', status: 'pending', title: 'Patch Planner', summary: 'Formulating structured patch operations' },
      { stage: 'patch', status: 'pending', title: 'Patch Generator', summary: 'Generating candidate patch in isolated workspace' },
      { stage: 'test', status: 'pending', title: 'Test Engineer', summary: 'Evaluating reproduction verification' },
      { stage: 'regression', status: 'pending', title: 'Regression Checker', summary: 'Auditing existing test suite for regressions' },
      { stage: 'review', status: 'pending', title: 'Code Reviewer', summary: 'Reviewing unified diff and verification evidence' },
    ];
    setActiveWorkflow(initialSteps);

    try {
      const response = await authFetch(`/api/repositories/${selectedRepo.id}/diagnose-stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ issueDescription, errorLogs }),
      });

      if (!response.ok) {
        const errJson = await response.json().catch(() => ({}));
        setStatusError(errJson?.error?.message || errJson?.error || `Diagnosis failed (${response.status})`);
        return;
      }

      const reader = response.body?.getReader();
      const decoder = new TextDecoder();
      if (!reader) return;

      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const jsonStr = line.slice(6);
            try {
              const parsed = JSON.parse(jsonStr);

              if (parsed.type === 'progress' && parsed.event) {
                const ev = parsed.event;
                setActiveWorkflow((prev) =>
                  prev.map((step) =>
                    step.stage === ev.stage
                      ? {
                          ...step,
                          status: ev.status,
                          title: ev.title,
                          summary: ev.summary,
                          timestamp: ev.timestamp,
                        }
                      : step
                  )
                );
              } else if (parsed.type === 'result' && parsed.data) {
                setDiagnosisResult(parsed.data);
              } else if (parsed.type === 'error') {
                setStatusError('Pipeline error: ' + parsed.error);
              }
            } catch {
              // ignore partial SSE JSON
            }
          }
        }
      }
    } catch (err: any) {
      setStatusError(err?.message || 'Diagnosis stream failed.');
    } finally {
      setIsRunningPipeline(false);
    }
  };

  const handleApprovePatch = async () => {
    if (!diagnosisResult) return;
    setStatusError(null);
    try {
      const res = await authFetch(`/api/repositories/issues/${diagnosisResult.issueId}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setApprovalStatus('approved');
        setApprovalMessage(data.message);
        if (selectedRepo && selectedFile) {
          loadFileContent(selectedRepo.id, selectedFile);
        }
      } else if (data.unavailable || data.code === 'SOURCE_MUTATION_DISABLED') {
        setApprovalStatus('unavailable');
        setApprovalMessage(data.error || 'Source mutation is disabled in read-only mode.');
      } else {
        setStatusError('Approval failed: ' + (data.error || `HTTP ${res.status}`));
      }
    } catch (err: any) {
      setStatusError('Approval error: ' + err.message);
    }
  };

  const handleRejectPatch = async () => {
    if (!diagnosisResult) return;
    setStatusError(null);
    try {
      const res = await authFetch(`/api/repositories/issues/${diagnosisResult.issueId}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'Developer rejected proposed patch' }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        setApprovalStatus('rejected');
        setApprovalMessage(data.message);
        if (selectedRepo && selectedFile) {
          loadFileContent(selectedRepo.id, selectedFile);
        }
      } else {
        setStatusError('Rejection failed: ' + (data.error || `HTTP ${res.status}`));
      }
    } catch (err: any) {
      setStatusError('Rejection error: ' + err.message);
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 py-8 space-y-8 animate-fadeIn font-sans">
      {/* Header Banner */}
      <div className="bg-gradient-to-r from-[#12192c] via-[#151c32] to-[#0f1424] border border-cyan-500/30 rounded-3xl p-6 sm:p-8 shadow-2xl relative overflow-hidden">
        <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-6 relative z-10">
          <div className="space-y-3 max-w-3xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-cyan-950/80 border border-cyan-500/40 text-cyan-300 text-xs font-mono font-semibold tracking-wide">
              <FolderGit2 className="w-3.5 h-3.5" />
              Autonomous Repository Engineering
            </div>
            <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white font-sans">
              Repository Debugger &amp; Patch Engineer
            </h1>
            <p className="text-slate-300 text-sm sm:text-base leading-relaxed">
              Analyzes codebases in isolated read-only workspaces, generates surgical candidate diffs, and gates source writes behind explicit ownership and policy controls.
            </p>
          </div>

          {/* Quick Actions */}
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleSeedDemoRepo}
              disabled={isSeedingDemo || !isAuthenticated}
              className="px-4 py-2.5 bg-gradient-to-r from-cyan-600 to-indigo-600 hover:from-cyan-500 hover:to-indigo-500 text-white font-semibold rounded-xl text-xs font-mono flex items-center gap-2 shadow-lg shadow-cyan-950/50 transition-all disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {isSeedingDemo ? 'Loading...' : 'Load Auth-API Demo Repo'}
            </button>

            <label
              className={`px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-mono flex items-center gap-2 border border-slate-700 transition-all ${
                isAuthenticated ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'
              }`}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>Import ZIP</span>
              <input
                type="file"
                accept=".zip"
                disabled={!isAuthenticated}
                onChange={handleZipUpload}
                className="hidden"
              />
            </label>
          </div>
        </div>

        {/* Repository Selector Bar */}
        {selectedRepo && (
          <div className="mt-6 pt-6 border-t border-slate-800 flex flex-wrap items-center justify-between gap-4 font-mono text-xs">
            <div className="flex items-center gap-3">
              <span className="text-slate-400">Target Workspace:</span>
              <select
                value={selectedRepo.id}
                onChange={(e) => {
                  const found = repositories.find((r) => r.id === e.target.value);
                  if (found) setSelectedRepo(found);
                }}
                className="text-cyan-300 font-bold bg-[#0b0f17] px-3 py-1 rounded-lg border border-slate-800"
              >
                {repositories.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} ({r.filesCount} files)
                  </option>
                ))}
              </select>
              <span className="text-slate-500 text-[11px] hidden sm:inline">
                ({selectedRepo.languages.join(', ')})
              </span>
            </div>

            <div className="flex items-center gap-2 text-[11px] text-emerald-400 bg-emerald-950/60 px-2.5 py-1 rounded-md border border-emerald-800/40">
              <ShieldCheck className="w-3.5 h-3.5" />
              Isolated Workspace (Read-Only Source Default)
            </div>
          </div>
        )}
      </div>

      {/* Sign-in Prompt */}
      {!isAuthenticated && (
        <div className="bg-amber-950/30 border border-amber-700/50 rounded-2xl p-4 flex items-center gap-3 text-xs font-mono text-amber-200">
          <Lock className="w-4 h-4 text-amber-400 shrink-0" />
          <span>
            Sign in using the Sign In button in the top navigation bar to load, import, or diagnose private repositories.
          </span>
        </div>
      )}

      {/* Inline Status/Error Banner */}
      {statusError && (
        <div className="bg-rose-950/50 border border-rose-800 rounded-2xl p-4 flex items-center justify-between gap-3 text-xs font-mono text-rose-200">
          <div className="flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{statusError}</span>
          </div>
          <button
            type="button"
            onClick={() => setStatusError(null)}
            className="text-rose-300 hover:text-white px-2 py-0.5 rounded bg-rose-900/50"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Main Two-Column Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-4 bg-[#111726] border border-slate-800 rounded-3xl p-5 shadow-xl space-y-4 font-mono">
          <div className="flex items-center justify-between pb-3 border-b border-slate-800">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              <FolderTree className="w-4 h-4 text-cyan-400" />
              Project Explorer
            </h3>
            <span className="text-[11px] text-slate-500">
              {isLoadingRepos ? 'Loading...' : `${fileList.length} files`}
            </span>
          </div>

          <div className="max-h-60 overflow-y-auto space-y-1 text-xs pr-1">
            {fileList.map((file) => (
              <button
                key={file}
                type="button"
                onClick={() => selectedRepo && loadFileContent(selectedRepo.id, file)}
                className={`w-full text-left px-2.5 py-1.5 rounded-lg flex items-center gap-2 transition-colors ${
                  selectedFile === file
                    ? 'bg-cyan-950 text-cyan-300 border border-cyan-800 font-semibold'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40'
                }`}
              >
                <FileCode className="w-3.5 h-3.5 shrink-0 text-slate-500" />
                <span className="truncate">{file}</span>
              </button>
            ))}
          </div>

          <div className="pt-2 border-t border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span className="truncate font-semibold text-slate-300">{selectedFile || 'Select a file'}</span>
              <span>Read-only</span>
            </div>
            <pre className="bg-[#0b0f17] p-3 rounded-xl border border-slate-800 text-[11px] text-slate-300 max-h-56 overflow-auto font-mono">
              {isLoadingFile ? 'Loading content...' : fileContent || '// Select a file to inspect'}
            </pre>
          </div>
        </div>

        <div className="lg:col-span-8 space-y-6">
          <div className="bg-[#111726] border border-slate-800 rounded-3xl p-6 shadow-xl space-y-4">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold text-white flex items-center gap-2 font-mono">
                <Terminal className="w-4 h-4 text-purple-400" />
                Reported Bug Description
              </h2>
              <button
                type="button"
                onClick={() => {
                  setIssueDescription(
                    'Login API returns HTTP 500 when email is empty instead of returning 400 Bad Request.'
                  );
                  setErrorLogs(
                    'Error: Database lookup requires non-empty email string.\n    at findUserByEmail (authService.js:9)\n    at handleLogin (auth.js:8)'
                  );
                }}
                className="text-[11px] font-mono text-cyan-400 hover:text-cyan-300 transition-colors"
              >
                Reset to Auth-API Demo Bug
              </button>
            </div>

            <div className="space-y-3 font-mono text-xs">
              <div>
                <label className="text-slate-400 block mb-1">Issue Behavior / Specification:</label>
                <textarea
                  rows={2}
                  value={issueDescription}
                  onChange={(e) => setIssueDescription(e.target.value)}
                  className="w-full bg-[#0b0f17] border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-cyan-500 font-mono text-xs resize-none"
                  placeholder="Describe the bug or failure behavior..."
                />
              </div>

              <div>
                <label className="text-slate-400 block mb-1">Error Logs &amp; Stack Traces (Optional):</label>
                <textarea
                  rows={2}
                  value={errorLogs}
                  onChange={(e) => setErrorLogs(e.target.value)}
                  className="w-full bg-[#0b0f17] border border-slate-800 rounded-xl p-3 text-slate-300 focus:outline-none focus:border-cyan-500 font-mono text-xs resize-none"
                  placeholder="Paste error logs or failure stack traces..."
                />
              </div>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="button"
                onClick={handleStartDiagnosis}
                disabled={isRunningPipeline || !selectedRepo || !isAuthenticated}
                className="px-6 py-3 bg-gradient-to-r from-purple-600 via-indigo-600 to-cyan-600 hover:from-purple-500 hover:to-cyan-500 text-white font-bold rounded-xl text-xs font-mono flex items-center gap-2 shadow-lg shadow-purple-950/50 transition-all disabled:opacity-50"
              >
                {isRunningPipeline ? <RotateCw className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                {isRunningPipeline ? 'Diagnosis Pipeline Running...' : 'Run Repository Diagnosis'}
              </button>
            </div>
          </div>

          {activeWorkflow.length > 0 && (
            <div className="bg-[#111726] border border-slate-800 rounded-3xl p-6 shadow-xl space-y-4 font-mono text-xs">
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <Layers className="w-4 h-4 text-cyan-400" />
                Repository Diagnosis Workflow
              </h3>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {activeWorkflow.map((step) => (
                  <div
                    key={step.stage}
                    className={`p-3.5 rounded-xl border transition-all ${
                      step.status === 'success'
                        ? 'bg-[#0b0f17] border-emerald-800/60 text-slate-300'
                        : step.status === 'running'
                        ? 'bg-cyan-950/40 border-cyan-500 text-cyan-200 animate-pulse'
                        : step.status === 'failed'
                        ? 'bg-amber-950/40 border-amber-800 text-amber-200'
                        : 'bg-[#0b0f17]/40 border-slate-800/60 text-slate-500'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="font-bold flex items-center gap-1.5">
                        {step.status === 'success' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />}
                        {step.status === 'running' && <RotateCw className="w-3.5 h-3.5 text-cyan-400 animate-spin" />}
                        {step.status === 'failed' && <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />}
                        {step.status === 'pending' && <span className="w-2 h-2 rounded-full bg-slate-700"></span>}
                        {step.title}
                      </span>
                      {step.timestamp && <span className="text-[10px] text-slate-500">{step.timestamp}</span>}
                    </div>
                    <p className="text-[11px] leading-relaxed line-clamp-2">{step.summary}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Diagnosis Results, Diff Viewer & Honest Approval Controls */}
      {diagnosisResult && (
        <div className="bg-[#111726] border border-cyan-500/40 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6 animate-fadeIn font-mono">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-4 border-b border-slate-800">
            <div>
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-950 border border-cyan-500/40 text-cyan-300 text-xs font-semibold uppercase mb-1">
                <FileCheck2 className="w-3.5 h-3.5" />
                {diagnosisResult.status === 'unverified'
                  ? 'Candidate Patch Generated (Unverified Execution)'
                  : diagnosisResult.status === 'failed'
                  ? 'Candidate Patch Needs Review (Checks Failed)'
                  : 'Proposed Patch Ready for Review'}
              </div>
              <h2 className="text-xl font-bold text-white">
                {diagnosisResult.status === 'unverified'
                  ? 'Read-Only Diagnosis Complete'
                  : 'Verification & Review Complete'}
              </h2>
              <p className="text-slate-400 text-xs mt-1">
                {diagnosisResult.readOnlyMode
                  ? 'Source repository mutation is currently disabled by policy (read-only mode). Inspect the unified diff below.'
                  : 'No changes are applied to your original source repository until you explicitly approve.'}
              </p>
            </div>

            <div className="flex items-center gap-3">
              <span
                className={`px-3 py-1.5 rounded-lg text-xs font-bold flex items-center gap-1.5 border ${
                  diagnosisResult.regression?.unavailable
                    ? 'bg-amber-950 text-amber-300 border-amber-800'
                    : diagnosisResult.regression?.success
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                    : 'bg-rose-950 text-rose-300 border-rose-800'
                }`}
              >
                {diagnosisResult.regression?.unavailable
                  ? 'Tests Unavailable'
                  : `${diagnosisResult.regression?.regressionsDetected ?? 0} Regressions`}
              </span>
              <span className="px-3 py-1.5 rounded-lg bg-purple-950 text-purple-300 border border-purple-800 text-xs font-bold">
                Risk: {diagnosisResult.review?.riskLevel?.toUpperCase() || 'UNKNOWN'}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="bg-[#0b0f17] p-4 rounded-2xl border border-slate-800 space-y-2">
              <div className="flex justify-between items-center text-slate-400 text-[11px] uppercase">
                <span>1. Bug Reproduction Verification</span>
                <span
                  className={`font-bold ${
                    diagnosisResult.verification?.unavailable
                      ? 'text-amber-400'
                      : diagnosisResult.verification?.success
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                  }`}
                >
                  {diagnosisResult.verification?.unavailable
                    ? 'Unavailable'
                    : diagnosisResult.verification?.success
                    ? 'Verified'
                    : 'Failed'}
                </span>
              </div>
              <p className="text-slate-300 text-[11px]">{diagnosisResult.verification?.summary}</p>
              <pre className="bg-[#111726] p-2.5 rounded-lg text-[10px] text-slate-300 overflow-x-auto">
                {diagnosisResult.verification?.output || 'No subprocess output recorded'}
              </pre>
            </div>

            <div className="bg-[#0b0f17] p-4 rounded-2xl border border-slate-800 space-y-2">
              <div className="flex justify-between items-center text-slate-400 text-[11px] uppercase">
                <span>2. Regression Audit Suite</span>
                <span
                  className={`font-bold ${
                    diagnosisResult.regression?.unavailable
                      ? 'text-amber-400'
                      : diagnosisResult.regression?.success
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                  }`}
                >
                  {diagnosisResult.regression?.unavailable
                    ? 'Unavailable'
                    : diagnosisResult.regression?.success
                    ? 'Passed'
                    : 'Failed'}
                </span>
              </div>
              <p className="text-slate-300 text-[11px]">{diagnosisResult.regression?.verdict}</p>
              <pre className="bg-[#111726] p-2.5 rounded-lg text-[10px] text-cyan-300 overflow-x-auto">
                {diagnosisResult.regression?.stdout || 'No subprocess output recorded'}
              </pre>
            </div>
          </div>

          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs text-slate-400">
              <span className="font-bold text-white flex items-center gap-2">
                <FileCode className="w-4 h-4 text-cyan-400" />
                Proposed Unified Diff
              </span>
              <span>{diagnosisResult.diffs?.length || 0} file(s) changed</span>
            </div>

            <div className="bg-[#0b0f17] rounded-2xl border border-slate-800 p-4 max-h-80 overflow-auto font-mono text-xs">
              {diagnosisResult.diffs && diagnosisResult.diffs.length > 0 ? (
                diagnosisResult.diffs.map((diff, idx) => (
                  <div key={idx} className="space-y-2">
                    <div className="text-cyan-300 font-bold text-xs pb-1 border-b border-slate-800">
                      {diff.file} (+{diff.additions} / -{diff.deletions})
                    </div>
                    <pre className="text-slate-300 text-[11px] whitespace-pre">
                      {diff.unifiedDiff.split('\n').map((line, lIdx) => (
                        <div
                          key={lIdx}
                          className={`${
                            line.startsWith('+') && !line.startsWith('+++')
                              ? 'bg-emerald-950/60 text-emerald-300 px-1 rounded'
                              : line.startsWith('-') && !line.startsWith('---')
                              ? 'bg-rose-950/60 text-rose-300 px-1 rounded'
                              : line.startsWith('@@')
                              ? 'text-cyan-400 font-bold'
                              : 'text-slate-400'
                          }`}
                        >
                          {line}
                        </div>
                      ))}
                    </pre>
                  </div>
                ))
              ) : (
                <div className="text-slate-400">No diff generated.</div>
              )}
            </div>
          </div>

          <div className="bg-[#0b0f17] p-4 rounded-2xl border border-slate-800 text-xs space-y-1">
            <span className="text-slate-400 block text-[10px] uppercase">Code Reviewer Summary:</span>
            <p className="text-slate-200">{diagnosisResult.review?.summary}</p>
          </div>

          <div className="pt-4 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-4">
            {approvalStatus === 'approved' ? (
              <div className="w-full bg-emerald-950/80 border border-emerald-500 p-4 rounded-xl text-emerald-300 text-xs font-bold flex items-center gap-2">
                <CheckCircle2 className="w-5 h-5 text-emerald-400" />
                {approvalMessage || 'Patch approved by developer and applied to source repository.'}
              </div>
            ) : approvalStatus === 'rejected' ? (
              <div className="w-full bg-rose-950/80 border border-rose-500 p-4 rounded-xl text-rose-300 text-xs font-bold flex items-center gap-2">
                <XCircle className="w-5 h-5 text-rose-400" />
                {approvalMessage || 'Patch rejected. Workspace rolled back to original pre-patch state.'}
              </div>
            ) : approvalStatus === 'unavailable' ? (
              <div className="w-full bg-amber-950/80 border border-amber-600 p-4 rounded-xl text-amber-200 text-xs font-bold flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-400" />
                {approvalMessage}
              </div>
            ) : (
              <>
                <div className="text-xs text-slate-400">
                  {diagnosisResult.readOnlyMode
                    ? 'Source writes are disabled in read-only mode. You can still reject/reset the workspace.'
                    : 'Approve to write this patch to source, or Reject to discard and roll back.'}
                </div>

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={handleRejectPatch}
                    className="px-5 py-2.5 bg-rose-950 hover:bg-rose-900 text-rose-200 border border-rose-700 font-bold rounded-xl text-xs flex items-center gap-2 transition-all"
                  >
                    <XCircle className="w-4 h-4" />
                    Reject Changes
                  </button>

                  <button
                    type="button"
                    onClick={handleApprovePatch}
                    disabled={Boolean(diagnosisResult.readOnlyMode)}
                    title={diagnosisResult.readOnlyMode ? 'Disabled in read-only diagnosis mode' : undefined}
                    className="px-6 py-2.5 bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-slate-950 font-extrabold rounded-xl text-xs flex items-center gap-2 shadow-lg shadow-emerald-950/50 transition-all disabled:opacity-40"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    Approve &amp; Apply Patch
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
