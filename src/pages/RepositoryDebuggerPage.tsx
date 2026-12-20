import {ProjectReview,GitHubInput} from '../components/ProjectReview';
import React, { useState, useEffect, useRef } from 'react';
import {
  FolderGit2,
  Upload,
  Play,
  RotateCw,
  CheckCircle2,
  AlertTriangle,
  FileCode,
  FolderTree,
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
  regression: {
    attempted: boolean;
    success: boolean;
    unavailable?: boolean;
    totalTests: number | null;
    passedTests: number | null;
    failedTests: number | null;
    skippedTests: number | null;
    regressionsDetected: number;
    executionTime: number;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    verificationStatus: 'verified' | 'failed' | 'unverified';
    verdict: string;
    suitesRun?: string[];
  };
  review: any;
  diffs: Array<{ file: string; unifiedDiff: string; additions: number; deletions: number }>;
  combinedDiff: string;
  status: 'no_candidate' | 'unverified' | 'failed' | 'verified' | 'cancelled';
  verificationStatus: 'no_candidate' | 'unverified' | 'failed' | 'verified' | 'cancelled';
  approvalStatus: 'pending' | 'approved' | 'rejected' | 'applied';
  sourceMutationAllowed: boolean;
  sourceMutationPermission: 'allowed' | 'disabled';
  approvalEligible: boolean;
  approvalIneligibilityReasons: string[];
  requiresDeveloperApproval: boolean;
  readOnlyMode?: boolean;
}

export const RepositoryDebuggerPage: React.FC = () => {
  const { isAuthenticated, user } = useAuthSession();
  const [repositories, setRepositories] = useState<Repository[]>([]);
  const [selectedRepo, setSelectedRepo] = useState<Repository | null>(null);
  const [isLoadingRepos, setIsLoadingRepos] = useState(false);
  const [isSeedingDemo, setIsSeedingDemo] = useState(false);
  const [isUploadingZip, setIsUploadingZip] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);

  // File Explorer State
  const [fileList, setFileList] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [fileContent, setFileContent] = useState<string | null>(null);
  const [isLoadingFile, setIsLoadingFile] = useState(false);

  // Issue & Pipeline State
  const [issueDescription,setIssueDescription]=useState('');
  const [errorLogs,setErrorLogs]=useState('');
  const pythonProject = !!selectedRepo && (selectedRepo.languages.some(l=>l.toLowerCase()==='python')||fileList.some(f=>f.endsWith('.py')));
  useEffect(()=>{setIssueDescription('');setErrorLogs('')},[selectedRepo?.id]);
  const [isRunningPipeline, setIsRunningPipeline] = useState(false);
  const [activeWorkflow, setActiveWorkflow] = useState<WorkflowStep[]>([]);
  const [diagnosisResult, setDiagnosisResult] = useState<DiagnosisResult | null>(null);
  const [isMutatingPatch, setIsMutatingPatch] = useState(false);
  const [approvalStatus, setApprovalStatus] = useState<'idle' | 'approved' | 'rejected' | 'unavailable'>('idle');
  const [approvalMessage, setApprovalMessage] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const runIdRef = useRef<number>(0);

  const resetDiagnosisAndFiles = () => {
    runIdRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsRunningPipeline(false);
    setActiveWorkflow([]);
    setDiagnosisResult(null);
    setApprovalStatus('idle');
    setApprovalMessage(null);
    setFileList([]);
    setSelectedFile(null);
    setFileContent(null);
    setStatusError(null);
  };

  const fetchRepositories = async () => {
    if (!isAuthenticated) {
      setRepositories([]);
      setSelectedRepo(null);
      resetDiagnosisAndFiles();
      return;
    }
    setIsLoadingRepos(true);
    setStatusError(null);
    try {
      const res = await authFetch('/api/repositories');
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusError(data?.error?.message || data?.error || `Failed to load repositories (${res.status})`);
        return;
      }
      if (data.success && Array.isArray(data.data)) {
        setRepositories(data.data);
        setSelectedRepo((prev) => {
          if (prev && data.data.some((r: Repository) => r.id === prev.id)) {
            return prev;
          }
          return data.data[0] || null;
        });
      }
    } catch (err: any) {
      setStatusError(err?.message || 'Failed to load repositories.');
    } finally {
      setIsLoadingRepos(false);
    }
  };

  useEffect(() => {
    resetDiagnosisAndFiles();
    void fetchRepositories();
    return () => {
      abortControllerRef.current?.abort();
    };
  }, [isAuthenticated, user?.id]);

  useEffect(() => {
    if (!selectedRepo || !isAuthenticated) {
      setFileList([]);
      setSelectedFile(null);
      setFileContent(null);
      return;
    }

    let cancelled = false;
    const fetchFiles = async () => {
      try {
        const res = await authFetch(`/api/repositories/${selectedRepo.id}/files`);
        const data = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) {
          setStatusError(data?.error?.message || data?.error || `Failed to list files (${res.status})`);
          return;
        }
        if (data.success && Array.isArray(data.data?.files)) {
          setFileList(data.data.files);
          if (data.data.files.length > 0) {
            void loadFileContent(selectedRepo.id, data.data.files[0]);
          } else {
            setSelectedFile(null);
            setFileContent(null);
          }
        }
      } catch (err: any) {
        if (!cancelled) {
          setStatusError(err?.message || 'Failed to load repository files.');
        }
      }
    };
    void fetchFiles();
    return () => {
      cancelled = true;
    };
  }, [selectedRepo?.id, isAuthenticated]);

  const loadFileContent = async (repoId: string, filePath: string) => {
    setSelectedFile(filePath);
    setIsLoadingFile(true);
    try {
      const res = await authFetch(`/api/repositories/${repoId}/file?path=${encodeURIComponent(filePath)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusError(data?.error?.message || data?.error || `Failed to load file (${res.status})`);
        setFileContent(null);
        return;
      }
      if (data.success && data.data?.content !== undefined) {
        setFileContent(data.data.content);
      }
    } catch (err: any) {
      setStatusError(err?.message || 'Failed to load file content.');
    } finally {
      setIsLoadingFile(false);
    }
  };

  const handleSelectRepository = (repoId: string) => {
    if (selectedRepo?.id === repoId) return;
    const found = repositories.find((r) => r.id === repoId) || null;
    resetDiagnosisAndFiles();
    setSelectedRepo(found);
  };

  const handleSeedDemoRepo = async () => {
    if (isSeedingDemo || !isAuthenticated) return;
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
        resetDiagnosisAndFiles();
        setSelectedRepo(data.data);
        await fetchRepositories();
      }
    } catch (err: any) {
      setStatusError(err?.message || 'Failed to load demo repository.');
    } finally {
      setIsSeedingDemo(false);
    }
  };

  const handleZipUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || isUploadingZip || !isAuthenticated) return;
    setStatusError(null);
    setIsUploadingZip(true);

    const reader = new FileReader();
    reader.onload = async () => {
      try {
        const resultStr = String(reader.result || '');
        const base64 = resultStr.includes(',') ? resultStr.split(',')[1] : resultStr;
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
          resetDiagnosisAndFiles();
          setSelectedRepo(data.data);
          await fetchRepositories();
        } else {
          setStatusError('Upload failed: ' + (data?.error?.message || data?.error || `HTTP ${res.status}`));
        }
      } catch (err: any) {
        setStatusError('Upload failed: ' + (err?.message || 'Network error'));
      } finally {
        setIsUploadingZip(false);
      }
    };
    reader.onerror = () => {
      setIsUploadingZip(false);
      setStatusError('Failed to read selected ZIP archive.');
    };
    reader.readAsDataURL(file);
  };

  const handleCancelDiagnosis = () => {
    runIdRef.current += 1;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    setIsRunningPipeline(false);
    setActiveWorkflow((prev) =>
      prev.map((step) =>
        step.status === 'running' ? { ...step, status: 'failed', summary: 'Cancelled by user' } : step
      )
    );
    setStatusError('Repository diagnosis cancelled by user.');
  };

  const handleStartDiagnosis = async () => {
    if (!selectedRepo || isRunningPipeline) return;
    if (!issueDescription.trim()) {
      setStatusError('Please provide an issue description before starting repository diagnosis.');
      return;
    }

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const currentRunId = ++runIdRef.current;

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
        signal: controller.signal,
      });

      if (!response.ok) {
        const errJson = await response.json().catch(() => ({}));
        if (runIdRef.current === currentRunId) {
          setStatusError(errJson?.error?.message || errJson?.error || `Diagnosis failed (${response.status})`);
        }
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        if (runIdRef.current === currentRunId) {
          setStatusError('No streaming response returned by server.');
        }
        return;
      }

      const decoder = new TextDecoder();
      let buffer = '';
      let finalResult: DiagnosisResult | null = null;
      let streamError: string | null = null;

      const processChunk = (chunkText: string) => {
        const events = chunkText.split('\n\n');
        for (const evText of events) {
          for (const rawLine of evText.split('\n')) {
            const line = rawLine.trim();
            if (!line.startsWith('data: ')) continue;
            try {
              const parsed = JSON.parse(line.slice(6));
              if (parsed.type === 'progress' && parsed.event) {
                const ev = parsed.event;
                if (runIdRef.current === currentRunId) {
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
                }
              } else if (parsed.type === 'result' && parsed.data) {
                finalResult = parsed.data;
              } else if (parsed.type === 'error') {
                streamError = parsed.error || 'Diagnosis pipeline encountered an error.';
              }
            } catch {
              // ignore malformed SSE chunk
            }
          }
        }
      };

      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            processChunk(buffer);
            buffer = '';
          }
          break;
        }

        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const part of parts) {
          processChunk(part);
        }
      }

      if (runIdRef.current !== currentRunId) return;

      if (streamError) {
        setStatusError(`Pipeline error: ${streamError}`);
        return;
      }

      if (!finalResult) {
        setStatusError('Diagnosis stream terminated before delivering a final patch result.');
        return;
      }

      setDiagnosisResult(finalResult);
    } catch (err: any) {
      if (err?.name === 'AbortError' || runIdRef.current !== currentRunId) return;
      setStatusError(err?.message || 'Diagnosis stream failed.');
    } finally {
      if (runIdRef.current === currentRunId) {
        setIsRunningPipeline(false);
      }
    }
  };

  const handleApprovePatch = async () => {
    if (!diagnosisResult || isMutatingPatch || !diagnosisResult.approvalEligible) return;
    setIsMutatingPatch(true);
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
        setDiagnosisResult((prev) =>
          prev
            ? {
                ...prev,
                approvalStatus: 'applied',
                approvalEligible: false,
              }
            : prev
        );
        if (selectedRepo && selectedFile) {
          await loadFileContent(selectedRepo.id, selectedFile);
        }
      } else if (data.unavailable || data.code === 'SOURCE_MUTATION_DISABLED') {
        setApprovalStatus('unavailable');
        setApprovalMessage(data.error || 'Source mutation is disabled in read-only mode.');
      } else {
        setStatusError('Approval failed: ' + (data?.error?.message || data?.error || `HTTP ${res.status}`));
      }
    } catch (err: any) {
      setStatusError('Approval error: ' + err.message);
    } finally {
      setIsMutatingPatch(false);
    }
  };

  const handleRejectPatch = async () => {
    if (!diagnosisResult || isMutatingPatch) return;
    setIsMutatingPatch(true);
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
        setDiagnosisResult((prev) =>
          prev
            ? {
                ...prev,
                approvalStatus: 'rejected',
                approvalEligible: false,
              }
            : prev
        );
        if (selectedRepo && selectedFile) {
          await loadFileContent(selectedRepo.id, selectedFile);
        }
      } else {
        setStatusError('Rejection failed: ' + (data?.error?.message || data?.error || `HTTP ${res.status}`));
      }
    } catch (err: any) {
      setStatusError('Rejection error: ' + err.message);
    } finally {
      setIsMutatingPatch(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto px-4 py-8 space-y-8 animate-fadeIn font-sans overflow-x-hidden">
      {/* Header Banner */}
      <div className="bg-gradient-to-r from-[#12192c] via-[#151c32] to-[#0f1424] border border-cyan-500/30 rounded-3xl p-6 sm:p-8 shadow-2xl relative overflow-hidden">
        <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-6 relative z-10">
          <div className="space-y-3 max-w-3xl min-w-0">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-cyan-950/80 border border-cyan-500/40 text-cyan-300 text-xs font-mono font-semibold tracking-wide">
              <FolderGit2 className="w-3.5 h-3.5" />
              Autonomous Repository Engineering
            </div>
            <h1 className="text-3xl sm:text-4xl font-extrabold tracking-tight text-white font-sans">
              Repository Debugger &amp; Patch Engineer
            </h1>
            <p className="text-slate-300 text-sm sm:text-base leading-relaxed">
              Analyzes codebases in isolated read-only workspaces, generates surgical candidate diffs, and gates source writes behind explicit ownership, verification evidence, and policy controls.
            </p>
          </div>

          {/* Quick Actions */}
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={handleSeedDemoRepo}
              disabled={isSeedingDemo || !isAuthenticated || isUploadingZip}
              className="px-4 py-2.5 bg-gradient-to-r from-cyan-600 to-indigo-600 hover:from-cyan-500 hover:to-indigo-500 text-white font-semibold rounded-xl text-xs font-mono flex items-center gap-2 shadow-lg shadow-cyan-950/50 transition-all disabled:opacity-50"
            >
              <Sparkles className="w-3.5 h-3.5" />
              {isSeedingDemo ? 'Loading...' : 'Load Auth-API Demo Repo'}
            </button>

            <label
              className={`px-4 py-2.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl text-xs font-mono flex items-center gap-2 border border-slate-700 transition-all ${
                isAuthenticated && !isUploadingZip ? 'cursor-pointer' : 'opacity-50 cursor-not-allowed'
              }`}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{isUploadingZip ? 'Importing ZIP...' : 'Import ZIP'}</span>
              <input
                type="file"
                accept=".zip"
                disabled={!isAuthenticated || isUploadingZip}
                onChange={handleZipUpload}
                className="hidden"
              />
            </label>
          </div>
        </div>

        {isAuthenticated&&<GitHubInput onImport={async url=>{
          setStatusError(null);
          try{
            const r=await authFetch('/api/repositories/import-github',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({url})});
            const j=await r.json();
            if(!r.ok)throw Error(j.error?.message||j.error);
            resetDiagnosisAndFiles();setSelectedRepo(j.data);await fetchRepositories();
          }catch(e){setStatusError(String(e))}
        }}/>}
        {/* Repository Selector Bar */}
        {selectedRepo && (
          <div className="mt-6 pt-6 border-t border-slate-800 flex flex-wrap items-center justify-between gap-4 font-mono text-xs">
            <div className="flex items-center gap-3 flex-wrap min-w-0">
              <span className="text-slate-400">Target Workspace:</span>
              <select
                value={selectedRepo.id}
                onChange={(e) => handleSelectRepository(e.target.value)}
                className="text-cyan-300 font-bold bg-[#0b0f17] px-3 py-1 rounded-lg border border-slate-800 max-w-full"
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
              <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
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

      {/* Empty State when authenticated and no repo selected */}
      {isAuthenticated && !isLoadingRepos && repositories.length === 0 && (
        <div className="bg-[#111726]/60 border border-dashed border-slate-700 rounded-2xl p-6 text-center font-mono text-xs text-slate-400 space-y-2">
          <p className="text-slate-200 font-semibold">No Repositories Imported Yet</p>
          <p>Click "Load Auth-API Demo Repo" or "Import ZIP" above to create your first isolated analysis workspace.</p>
        </div>
      )}

      {/* Inline Status/Error Banner */}
      {statusError && (
        <div className="bg-rose-950/50 border border-rose-800 rounded-2xl p-4 flex flex-wrap items-center justify-between gap-3 text-xs font-mono text-rose-200">
          <div className="flex items-center gap-2 min-w-0">
            <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
            <span className="break-words">{statusError}</span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {!pythonProject && selectedRepo && isAuthenticated && !isRunningPipeline && (
              <button
                type="button"
                onClick={handleStartDiagnosis}
                className="text-white bg-rose-800 hover:bg-rose-700 px-2.5 py-1 rounded flex items-center gap-1"
              >
                <RotateCw className="w-3 h-3" />
                Retry
              </button>
            )}
            <button
              type="button"
              onClick={() => setStatusError(null)}
              className="text-rose-300 hover:text-white px-2 py-1 rounded bg-rose-900/50"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {/* Main Two-Column Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-4 bg-[#111726] border border-slate-800 rounded-3xl p-5 shadow-xl space-y-4 font-mono min-w-0">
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
            {fileList.length === 0 ? (
              <div className="text-slate-500 py-4 text-center">
                {selectedRepo ? 'No files in workspace' : 'Select a repository to browse files'}
              </div>
            ) : (
              fileList.map((file) => (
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
              ))
            )}
          </div>

          <div className="pt-2 border-t border-slate-800 space-y-2">
            <div className="flex items-center justify-between text-[11px] text-slate-400 gap-2">
              <span className="truncate font-semibold text-slate-300">{selectedFile || 'Select a file'}</span>
              <span className="shrink-0">Read-only</span>
            </div>
            <pre className="bg-[#0b0f17] p-3 rounded-xl border border-slate-800 text-[11px] text-slate-300 max-h-56 overflow-auto font-mono">
              {isLoadingFile ? 'Loading content...' : fileContent || '// Select a file to inspect'}
            </pre>
          </div>
        </div>

        <div className="lg:col-span-8 space-y-6 min-w-0">
          <div className="bg-[#111726] border border-slate-800 rounded-3xl p-6 shadow-xl space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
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
                hidden={pythonProject} className="text-[11px] font-mono text-cyan-400 hover:text-cyan-300 transition-colors"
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
                  disabled={isRunningPipeline}
                  onChange={(e) => setIssueDescription(e.target.value)}
                  className="w-full bg-[#0b0f17] border border-slate-800 rounded-xl p-3 text-slate-200 focus:outline-none focus:border-cyan-500 font-mono text-xs resize-none disabled:opacity-60"
                  placeholder="Describe the bug or failure behavior..."
                />
              </div>

              <div>
                <label className="text-slate-400 block mb-1">Error Logs &amp; Stack Traces (Optional):</label>
                <textarea
                  rows={2}
                  value={errorLogs}
                  disabled={isRunningPipeline}
                  onChange={(e) => setErrorLogs(e.target.value)}
                  className="w-full bg-[#0b0f17] border border-slate-800 rounded-xl p-3 text-slate-300 focus:outline-none focus:border-cyan-500 font-mono text-xs resize-none disabled:opacity-60"
                  placeholder="Paste error logs or failure stack traces..."
                />
              </div>
            </div>

            {pythonProject && selectedRepo ? <ProjectReview key={selectedRepo.id} repo={selectedRepo.id} description={[issueDescription,errorLogs].filter(Boolean).join('\n')} /> :
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              {isRunningPipeline && (
                <button
                  type="button"
                  onClick={handleCancelDiagnosis}
                  className="px-4 py-3 bg-rose-950/80 hover:bg-rose-900 text-rose-200 border border-rose-700/60 font-bold rounded-xl text-xs font-mono transition-all"
                >
                  Cancel Diagnosis
                </button>
              )}

              <button
                type="button"
                onClick={handleStartDiagnosis}
                disabled={isRunningPipeline || !selectedRepo || !isAuthenticated}
                className="px-6 py-3 bg-gradient-to-r from-purple-600 via-indigo-600 to-cyan-600 hover:from-purple-500 hover:to-cyan-500 text-white font-bold rounded-xl text-xs font-mono flex items-center gap-2 shadow-lg shadow-purple-950/50 transition-all disabled:opacity-50"
              >
                {isRunningPipeline ? <RotateCw className="w-4 h-4 animate-spin" /> : <Play className="w-4 h-4" />}
                {isRunningPipeline ? 'Diagnosis Pipeline Running...' : 'Run Repository Diagnosis'}
              </button>
            </div>}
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
                    className={`p-3.5 rounded-xl border transition-all min-w-0 ${
                      step.status === 'success'
                        ? 'bg-[#0b0f17] border-emerald-800/60 text-slate-300'
                        : step.status === 'running'
                        ? 'bg-cyan-950/40 border-cyan-500 text-cyan-200 animate-pulse'
                        : step.status === 'failed'
                        ? 'bg-amber-950/40 border-amber-800 text-amber-200'
                        : 'bg-[#0b0f17]/40 border-slate-800/60 text-slate-500'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1 gap-2">
                      <span className="font-bold flex items-center gap-1.5 min-w-0 truncate">
                        {step.status === 'success' && <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />}
                        {step.status === 'running' && <RotateCw className="w-3.5 h-3.5 text-cyan-400 animate-spin shrink-0" />}
                        {step.status === 'failed' && <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />}
                        {step.status === 'pending' && <span className="w-2 h-2 rounded-full bg-slate-700 shrink-0"></span>}
                        <span className="truncate">{step.title}</span>
                      </span>
                      {step.timestamp && <span className="text-[10px] text-slate-500 shrink-0">{step.timestamp}</span>}
                    </div>
                    <p className="text-[11px] leading-relaxed line-clamp-2 break-words">{step.summary}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Diagnosis Results, Diff Viewer & Honest Approval Controls */}
      {diagnosisResult && (
        <div className="bg-[#111726] border border-cyan-500/40 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6 animate-fadeIn font-mono min-w-0">
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-4 border-b border-slate-800">
            <div className="min-w-0">
              <div className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-cyan-950 border border-cyan-500/40 text-cyan-300 text-xs font-semibold uppercase mb-1">
                <FileCheck2 className="w-3.5 h-3.5" />
                {diagnosisResult.verificationStatus === 'no_candidate'
                  ? 'No Candidate Patch Produced (no_candidate)'
                  : diagnosisResult.verificationStatus === 'unverified'
                  ? 'Candidate Patch Generated (Unverified)'
                  : diagnosisResult.verificationStatus === 'failed'
                  ? 'Verification Failed — Cannot Approve'
                  : diagnosisResult.verificationStatus === 'cancelled'
                  ? 'Diagnosis Cancelled'
                  : 'Verified Candidate Patch'}
              </div>
              <h2 className="text-xl font-bold text-white">
                {diagnosisResult.verificationStatus === 'verified'
                  ? 'Verification & Review Complete'
                  : diagnosisResult.verificationStatus === 'no_candidate'
                  ? 'No Candidate Changes Generated'
                  : 'Diagnosis Summary (Approval Gated)'}
              </h2>
              <p className="text-slate-400 text-xs mt-1">
                {!diagnosisResult.sourceMutationAllowed
                  ? 'Source repository mutation is disabled by server policy (read-only mode).'
                  : diagnosisResult.approvalEligible
                  ? 'All verification & ownership gates passed. Developer approval is required before source mutation.'
                  : 'Source changes remain blocked until all verification, baseline, test count, and policy checks pass.'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                  diagnosisResult.verificationStatus === 'verified'
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                    : diagnosisResult.verificationStatus === 'unverified'
                    ? 'bg-amber-950 text-amber-300 border-amber-800'
                    : 'bg-rose-950 text-rose-300 border-rose-800'
                }`}
              >
                Verification: {diagnosisResult.verificationStatus.toUpperCase()}
              </span>
              <span
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                  diagnosisResult.approvalStatus === 'applied' || diagnosisResult.approvalStatus === 'approved'
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-800'
                    : diagnosisResult.approvalStatus === 'rejected'
                    ? 'bg-rose-950 text-rose-300 border-rose-800'
                    : 'bg-slate-900 text-cyan-300 border-slate-700'
                }`}
              >
                Approval: {diagnosisResult.approvalStatus.toUpperCase()}
              </span>
              <span
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border ${
                  diagnosisResult.sourceMutationAllowed
                    ? 'bg-cyan-950 text-cyan-300 border-cyan-800'
                    : 'bg-amber-950 text-amber-300 border-amber-800'
                }`}
              >
                Source Mutation: {diagnosisResult.sourceMutationPermission.toUpperCase()}
              </span>
              <span className="px-2.5 py-1 rounded-lg bg-purple-950 text-purple-300 border border-purple-800 text-[11px] font-bold">
                Risk: {diagnosisResult.review?.riskLevel?.toUpperCase() || 'UNKNOWN'}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
            <div className="bg-[#0b0f17] p-4 rounded-2xl border border-slate-800 space-y-2 min-w-0">
              <div className="flex justify-between items-center text-slate-400 text-[11px] uppercase">
                <span>1. Bug Reproduction &amp; Verification</span>
                <span
                  className={`font-bold ${
                    diagnosisResult.verification?.unavailable
                      ? 'text-amber-400'
                      : diagnosisResult.verification?.success && diagnosisResult.reproduction?.failedAsExpected
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                  }`}
                >
                  {diagnosisResult.verification?.unavailable
                    ? 'Unavailable'
                    : !diagnosisResult.reproduction?.failedAsExpected
                    ? 'Baseline Not Reproduced'
                    : diagnosisResult.verification?.success
                    ? 'Verified'
                    : 'Failed'}
                </span>
              </div>
              <p className="text-slate-300 text-[11px]">{diagnosisResult.verification?.summary}</p>
              <div className="text-[10px] text-slate-400">
                Baseline reproduced: {diagnosisResult.reproduction?.failedAsExpected ? 'Yes' : 'No'}
              </div>
              <pre className="bg-[#111726] p-2.5 rounded-lg text-[10px] text-slate-300 overflow-x-auto">
                {diagnosisResult.verification?.output || 'No subprocess output recorded'}
              </pre>
            </div>

            <div className="bg-[#0b0f17] p-4 rounded-2xl border border-slate-800 space-y-2 min-w-0">
              <div className="flex justify-between items-center text-slate-400 text-[11px] uppercase">
                <span>2. Regression Audit Suite</span>
                <span
                  className={`font-bold ${
                    diagnosisResult.regression?.unavailable || diagnosisResult.regression?.verificationStatus === 'unverified'
                      ? 'text-amber-400'
                      : diagnosisResult.regression?.verificationStatus === 'verified'
                      ? 'text-emerald-400'
                      : 'text-rose-400'
                  }`}
                >
                  {diagnosisResult.regression?.unavailable
                    ? 'Unavailable'
                    : diagnosisResult.regression?.verificationStatus === 'verified'
                    ? 'Passed'
                    : diagnosisResult.regression?.verificationStatus === 'unverified'
                    ? 'Unverified'
                    : 'Failed'}
                </span>
              </div>
              <p className="text-slate-300 text-[11px]">{diagnosisResult.regression?.verdict}</p>
              <div className="flex flex-wrap gap-3 text-[10px] text-slate-400">
                <span>
                  Total: {diagnosisResult.regression?.totalTests !== null && diagnosisResult.regression?.totalTests !== undefined ? diagnosisResult.regression.totalTests : 'Unknown'}
                </span>
                <span>
                  Passed: {diagnosisResult.regression?.passedTests !== null && diagnosisResult.regression?.passedTests !== undefined ? diagnosisResult.regression.passedTests : 'Unknown'}
                </span>
                <span>
                  Failed: {diagnosisResult.regression?.failedTests !== null && diagnosisResult.regression?.failedTests !== undefined ? diagnosisResult.regression.failedTests : 'Unknown'}
                </span>
                <span>
                  Skipped: {diagnosisResult.regression?.skippedTests !== null && diagnosisResult.regression?.skippedTests !== undefined ? diagnosisResult.regression.skippedTests : 'Unknown'}
                </span>
                <span>
                  Exit: {diagnosisResult.regression?.exitCode !== null && diagnosisResult.regression?.exitCode !== undefined ? diagnosisResult.regression.exitCode : 'N/A'}
                </span>
              </div>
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
              {diagnosisResult.diffs && diagnosisResult.diffs.length > 0 && diagnosisResult.combinedDiff.trim() ? (
                diagnosisResult.diffs.map((diff, idx) => (
                  <div key={idx} className="space-y-2">
                    <div className="text-cyan-300 font-bold text-xs pb-1 border-b border-slate-800 break-all">
                      {diff.file} (+{diff.additions} / -{diff.deletions})
                    </div>
                    <pre className="text-slate-300 text-[11px] whitespace-pre overflow-x-auto">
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
                <div className="text-amber-300">No candidate diff generated (no_candidate).</div>
              )}
            </div>
          </div>

          <div className="bg-[#0b0f17] p-4 rounded-2xl border border-slate-800 text-xs space-y-1">
            <span className="text-slate-400 block text-[10px] uppercase">Code Reviewer Summary:</span>
            <p className="text-slate-200">{diagnosisResult.review?.summary}</p>
          </div>

          {!diagnosisResult.approvalEligible && diagnosisResult.approvalIneligibilityReasons?.length > 0 && (
            <div className="bg-amber-950/30 border border-amber-700/50 rounded-2xl p-4 text-xs text-amber-200 space-y-1">
              <div className="font-bold uppercase text-[11px] text-amber-300">
                Approval Requirements Not Satisfied:
              </div>
              <ul className="list-disc pl-5 space-y-0.5 text-[11px]">
                {diagnosisResult.approvalIneligibilityReasons.map((reason, idx) => (
                  <li key={idx}>{reason}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="pt-4 border-t border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-4">
            {approvalStatus === 'approved' ? (
              <div className="w-full bg-emerald-950/80 border border-emerald-500 p-4 rounded-xl text-emerald-300 text-xs font-bold flex items-center gap-2">
                <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
                <span>{approvalMessage || 'Patch approved by developer and applied to source repository.'}</span>
              </div>
            ) : approvalStatus === 'rejected' ? (
              <div className="w-full bg-rose-950/80 border border-rose-500 p-4 rounded-xl text-rose-300 text-xs font-bold flex items-center gap-2">
                <XCircle className="w-5 h-5 text-rose-400 shrink-0" />
                <span>{approvalMessage || 'Patch rejected. Workspace rolled back to original pre-patch state.'}</span>
              </div>
            ) : approvalStatus === 'unavailable' ? (
              <div className="w-full bg-amber-950/80 border border-amber-600 p-4 rounded-xl text-amber-200 text-xs font-bold flex items-center gap-2">
                <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0" />
                <span>{approvalMessage}</span>
              </div>
            ) : (
              <>
                <div className="text-xs text-slate-400">
                  {diagnosisResult.approvalEligible
                    ? 'Patch is eligible for approval. Click Approve & Apply Patch to atomically write to source, or Reject Changes to discard.'
                    : diagnosisResult.approvalIneligibilityReasons?.[0] ||
                      'Approval disabled until verification and policy gates pass.'}
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={handleRejectPatch}
                    disabled={isMutatingPatch}
                    className="px-5 py-2.5 bg-rose-950 hover:bg-rose-900 text-rose-200 border border-rose-700 font-bold rounded-xl text-xs flex items-center gap-2 transition-all disabled:opacity-50"
                  >
                    <XCircle className="w-4 h-4" />
                    {isMutatingPatch ? 'Processing...' : 'Reject Changes'}
                  </button>

                  <button
                    type="button"
                    onClick={handleApprovePatch}
                    disabled={!diagnosisResult.approvalEligible || isMutatingPatch}
                    title={
                      !diagnosisResult.approvalEligible
                        ? diagnosisResult.approvalIneligibilityReasons?.join('; ') ||
                          'Approval requirements not satisfied'
                        : undefined
                    }
                    className="px-6 py-2.5 bg-gradient-to-r from-emerald-600 to-cyan-600 hover:from-emerald-500 hover:to-cyan-500 text-slate-950 font-extrabold rounded-xl text-xs flex items-center gap-2 shadow-lg shadow-emerald-950/50 transition-all disabled:opacity-40"
                  >
                    <CheckCircle2 className="w-4 h-4" />
                    {isMutatingPatch ? 'Applying...' : 'Approve & Apply Patch'}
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
