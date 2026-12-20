import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  AlertTriangle,
  Copy,
  Check,
  Lightbulb,
  FileCheck,
  ArrowRight,
  Sparkles,
  Layers,
  Code,
  Terminal,
  ShieldCheck,
  Search,
  Globe,
  GitCompare,
  HelpCircle,
  FlaskConical,
  ClipboardList,
} from 'lucide-react';
import { DebuggingResult, EvidenceStatus, StructuredFinding } from '../types';
import { LiveWebPreview } from './LiveWebPreview';
import { enforceDebuggingResultVerification } from '../agents/verification/verificationPolicy';

interface DebugResultViewProps {
  result: DebuggingResult;
  onApplyCode?: (code: string) => void;
}

function getEvidenceBadge(status: EvidenceStatus): { label: string; cls: string } {
  switch (status) {
    case 'confirmed_static_defect':
      return {
        label: 'Confirmed Defect',
        cls: 'bg-rose-950/80 text-rose-300 border-rose-700/60',
      };
    case 'potential_runtime_risk':
      return {
        label: 'Potential Risk',
        cls: 'bg-amber-950/80 text-amber-300 border-amber-700/60',
      };
    case 'suspected_logical_defect':
      return {
        label: 'Suspected Logic Defect',
        cls: 'bg-orange-950/80 text-orange-300 border-orange-700/60',
      };
    case 'code_quality_recommendation':
    default:
      return {
        label: 'Quality Recommendation',
        cls: 'bg-cyan-950/80 text-cyan-300 border-cyan-700/60',
      };
  }
}

function getSeverityBadgeCls(severity: string): string {
  switch (severity) {
    case 'critical':
      return 'bg-rose-900/80 text-rose-100 border-rose-500/70';
    case 'high':
      return 'bg-rose-950/80 text-rose-300 border-rose-700/60';
    case 'medium':
      return 'bg-amber-950/80 text-amber-300 border-amber-700/60';
    default:
      return 'bg-slate-800 text-slate-300 border-slate-600/60';
  }
}

function formatAnalysisMode(mode?: string): string {
  switch (mode) {
    case 'static_ast':
      return 'Static AST';
    case 'ai_assisted':
      return 'AI Assisted';
    case 'hybrid':
      return 'Hybrid AST + AI';
    case 'static_heuristic':
      return 'Static Heuristic';
    default:
      return 'Static Analysis';
  }
}

export const DebugResultView: React.FC<DebugResultViewProps> = ({ result, onApplyCode }) => {
  const [copied, setCopied] = useState(false);
  const [copiedTests, setCopiedTests] = useState(false);
  const [codeViewMode, setCodeViewMode] = useState<'candidate' | 'diff' | 'compare'>('candidate');
  const [dashboardTab, setDashboardTab] = useState<'checks' | 'tests' | 'review'>('checks');
  const isWebTechnology = ['HTML', 'CSS', 'JavaScript'].includes(result.language);
  const [showWebPreview, setShowWebPreview] = useState<boolean>(isWebTechnology);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(result.correctedCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (e) {
      console.error('Failed to copy code', e);
    }
  };

  const handleCopyTests = async (script: string) => {
    try {
      await navigator.clipboard.writeText(script);
      setCopiedTests(true);
      setTimeout(() => setCopiedTests(false), 2000);
    } catch (e) {
      console.error('Failed to copy test script', e);
    }
  };

  const exec = result.execution || result.test;
  const rev = result.review;
  const structuredFindings: StructuredFinding[] =
    result.structuredFindings || result.analysis?.structuredFindings || [];
  const candidatePatch = result.candidatePatch || result.fix?.candidatePatch;
  const originalSource = candidatePatch?.originalCode;
  const unifiedDiff = candidatePatch?.unifiedDiff || '';
  const clarificationQuestions = Array.from(
    new Set([
      ...(result.analysis?.clarificationQuestions || []),
      ...(result.fix?.clarificationRequested || []),
    ])
  );

  const enforcedVerification = enforceDebuggingResultVerification(result);
  const vStatus = enforcedVerification.verificationStatus;
  const vReport = result.verificationReport || result.test?.verificationReport;
  const staticVal = vReport?.staticValidation || result.test?.staticValidation;
  const generatedTests = vReport?.generatedTests || result.test?.generatedTests;
  const discoveredTests = vReport?.testDiscovery || result.test?.discoveredTests;
  const auditChecklist = rev?.auditChecklist || [];

  const isStrictlyVerified = Boolean(
    enforcedVerification.decision.eligibleForVerified &&
      vStatus === 'verified' &&
      rev?.approved
  );
  const isSmokePassedOnly = Boolean(
    !isStrictlyVerified &&
      exec?.attempted &&
      exec?.success &&
      !exec?.unavailable &&
      (exec?.verificationKind === 'smoke' ||
        enforcedVerification.decision.classification === 'smoke_execution')
  );
  const isCleanNoIssue =
    result.status === 'no_error' &&
    structuredFindings.length === 0 &&
    (result.problems?.length || 0) === 0;
  const isPotentialRiskOnly =
    structuredFindings.length > 0 &&
    structuredFindings.every(
      (f) => f.evidenceStatus === 'potential_runtime_risk' || f.severity === 'low'
    ) &&
    candidatePatch?.proposedCode === candidatePatch?.originalCode;
  const isNoCandidate = vStatus === 'no_candidate' && !isCleanNoIssue;
  const isCancelled = vStatus === 'cancelled';
  const isRejected =
    vStatus === 'failed' ||
    rev?.disposition === 'rejected' ||
    Boolean(exec?.attempted && !exec?.success);

  const statusConfig = isStrictlyVerified
    ? {
        label: isCleanNoIssue
          ? 'NO ACTIONABLE ISSUE FOUND (VERIFIED)'
          : 'CANDIDATE FIX (BEHAVIORAL & REGRESSION VERIFIED)',
        bg: 'bg-emerald-950/60 border-emerald-600/50 text-emerald-300',
        icon: CheckCircle2,
        glow: 'shadow-emerald-900/20',
      }
    : isCancelled
    ? {
        label: 'CANCELLED BY USER',
        bg: 'bg-slate-900/80 border-slate-600/60 text-slate-300',
        icon: AlertTriangle,
        glow: 'shadow-slate-900/20',
      }
    : isCleanNoIssue
    ? {
        label: isSmokePassedOnly
          ? 'NO ACTIONABLE ISSUE FOUND (SMOKE PASSED — UNVERIFIED)'
          : 'NO ACTIONABLE ISSUE FOUND (UNVERIFIED)',
        bg: 'bg-emerald-950/40 border-emerald-700/40 text-emerald-200',
        icon: CheckCircle2,
        glow: 'shadow-emerald-900/10',
      }
    : isPotentialRiskOnly
    ? {
        label: 'POTENTIAL ISSUE DETECTED (CLARIFICATION ADVISED)',
        bg: 'bg-amber-950/60 border-amber-600/50 text-amber-200',
        icon: AlertTriangle,
        glow: 'shadow-amber-900/20',
      }
    : isNoCandidate
    ? {
        label: 'CANDIDATE UNAVAILABLE (MANUAL FIX REQUIRED)',
        bg: 'bg-rose-950/60 border-rose-600/50 text-rose-300',
        icon: AlertCircle,
        glow: 'shadow-rose-900/20',
      }
    : isRejected
    ? {
        label: 'VERIFICATION FAILED — NEEDS REVISION',
        bg: 'bg-rose-950/60 border-rose-600/50 text-rose-300',
        icon: AlertCircle,
        glow: 'shadow-rose-900/20',
      }
    : isSmokePassedOnly
    ? {
        label: 'SMOKE PASSED — UNVERIFIED (NO BEHAVIORAL ASSERTIONS)',
        bg: 'bg-amber-950/60 border-amber-600/50 text-amber-300',
        icon: AlertTriangle,
        glow: 'shadow-amber-900/20',
      }
    : {
        label: 'CANDIDATE FIX GENERATED (UNVERIFIED)',
        bg: 'bg-amber-950/60 border-amber-600/50 text-amber-300',
        icon: AlertTriangle,
        glow: 'shadow-amber-900/20',
      };

  const StatusIcon = statusConfig.icon;
  const correctedLines = result.correctedCode.split('\n');
  const analysisModeLabel = formatAnalysisMode(
    result.analysisMode || result.analysis?.analysisMode
  );
  const engineBadge =
    result.engineUsed ||
    (result.modelTarget === 'gemini' ? 'Gemini + AST' : 'Local AST Analyzer');

  return (
    <div className="flex flex-col gap-6 animate-fadeIn min-w-0">
      {/* 1. Status Banner & Reviewer Verdict */}
      <div
        className={`rounded-2xl border p-5 shadow-xl ${statusConfig.bg} ${statusConfig.glow} backdrop-blur-sm transition-all min-w-0`}
      >
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-white/10">
          <div className="flex items-center gap-2.5">
            <StatusIcon className="w-5 h-5 shrink-0" />
            <span className="font-mono font-bold tracking-wider text-sm sm:text-base">
              {statusConfig.label}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
            {rev && (
              <span
                className={`px-2.5 py-0.5 rounded font-bold border flex items-center gap-1 ${
                  isStrictlyVerified
                    ? 'bg-emerald-950/90 text-emerald-300 border-emerald-600/60'
                    : rev.disposition === 'unverified' || rev.disposition === 'insufficient_evidence' || isSmokePassedOnly
                    ? 'bg-amber-950/90 text-amber-300 border-amber-600/60'
                    : 'bg-rose-950/90 text-rose-300 border-rose-600/60'
                }`}
              >
                <ShieldCheck className="w-3.5 h-3.5" />
                Reviewer:{' '}
                {isStrictlyVerified
                  ? 'APPROVED'
                  : rev.disposition === 'insufficient_evidence' || isSmokePassedOnly
                  ? 'INSUFFICIENT EVIDENCE'
                  : rev.disposition === 'unverified'
                  ? 'UNVERIFIED'
                  : 'NEEDS REVIEW'}
              </span>
            )}
            <span className="px-2 py-0.5 rounded bg-black/40 border border-white/10 text-slate-200">
              {result.language}
            </span>
            <span className="px-2 py-0.5 rounded bg-cyan-950/80 border border-cyan-700/50 text-cyan-300">
              {analysisModeLabel}
            </span>
            <span className="px-2 py-0.5 rounded bg-purple-950/80 border border-purple-700/50 text-purple-300">
              {engineBadge}
              {typeof result.elapsedMs === 'number' ? ` • ${result.elapsedMs}ms` : ''}
            </span>
          </div>
        </div>

        {result.routingReason && (
          <div className="mt-2.5 text-[11px] font-mono text-slate-300/90 bg-black/30 px-3 py-1.5 rounded-lg border border-white/10">
            Engine Policy: {result.routingReason}
          </div>
        )}

        <div className="mt-3">
          <h4 className="text-xs uppercase tracking-wider font-semibold font-mono text-slate-400 mb-1">
            Manager Synthesis
          </h4>
          <p className="text-slate-100 text-sm sm:text-base leading-relaxed font-sans">
            {result.summary}
          </p>
        </div>

        {result.errorTypes && result.errorTypes.length > 0 && (
          <div className="mt-4 pt-3 border-t border-white/10 flex flex-wrap items-center gap-2">
            <span className="text-xs uppercase tracking-wider font-semibold font-mono text-slate-400 mr-1 flex items-center gap-1">
              <Layers className="w-3.5 h-3.5 text-cyan-400" />
              Categories ({structuredFindings.length || result.problems?.length || 0} findings):
            </span>
            {result.errorTypes.map((category, idx) => (
              <span
                key={idx}
                className="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-mono font-medium bg-black/50 border border-white/15 text-slate-200 shadow-sm"
              >
                {category}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* 2. Specialized Agent Highlights Grid */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <div className="bg-[#111726] border border-slate-800 rounded-xl p-3.5 shadow-md">
          <div className="flex items-center gap-2 mb-1.5 text-purple-400 font-mono text-xs font-bold uppercase tracking-wider">
            <Search className="w-3.5 h-3.5" />
            <span>Analyzer Agent</span>
          </div>
          <p className="text-xs text-slate-300 line-clamp-3 font-sans">
            {result.analysis?.summary ||
              result.problems?.[0]?.description ||
              'Static AST analysis completed.'}
          </p>
          <span className="text-[11px] font-mono text-slate-500 mt-2 block">
            {structuredFindings.length || result.problems?.length || 0} issue
            {(structuredFindings.length || result.problems?.length || 0) === 1 ? '' : 's'} •{' '}
            {analysisModeLabel}
          </span>
        </div>

        <div className="bg-[#111726] border border-slate-800 rounded-xl p-3.5 shadow-md">
          <div className="flex items-center gap-2 mb-1.5 text-emerald-400 font-mono text-xs font-bold uppercase tracking-wider">
            <Terminal className="w-3.5 h-3.5" />
            <span>Tester Agent</span>
          </div>
          <p className="text-xs text-slate-300 line-clamp-2 font-mono">
            {exec?.unavailable
              ? 'Unavailable (Host execution disabled)'
              : exec?.attempted
              ? exec.success
                ? `Smoke OK: ${exec.stdout || '(exit 0)'}`
                : `Failed: ${exec.stderr || 'Execution failed'}`
              : exec?.reason || 'Skipped (static analysis mode)'}
          </p>
          <div className="flex items-center justify-between text-[11px] font-mono text-slate-500 mt-2">
            <span>Exit: {exec?.attempted ? exec?.exitCode ?? 0 : 'N/A'}</span>
            <span>
              {(exec as any)?.attempts || (exec as any)?.attempt || 1}{' '}
              {((exec as any)?.attempts || (exec as any)?.attempt || 1) === 1
                ? 'cycle'
                : 'cycles'}
            </span>
          </div>
        </div>

        <div className="bg-[#111726] border border-slate-800 rounded-xl p-3.5 shadow-md">
          <div className="flex items-center gap-2 mb-1.5 text-rose-400 font-mono text-xs font-bold uppercase tracking-wider">
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>Reviewer Agent</span>
          </div>
          <p className="text-xs text-slate-300 line-clamp-3 font-sans">
            {result.review?.summary || 'Evaluation completed.'}
          </p>
          <span
            className={`text-[11px] font-mono font-bold mt-2 block ${
              isStrictlyVerified
                ? 'text-emerald-400'
                : result.review?.disposition === 'unverified' ||
                  result.review?.disposition === 'insufficient_evidence' ||
                  isSmokePassedOnly
                ? 'text-amber-300'
                : 'text-rose-400'
            }`}
          >
            {isStrictlyVerified
              ? '✓ Approved (Behavioral & Regression Verified)'
              : result.review?.disposition === 'insufficient_evidence' || isSmokePassedOnly
              ? '○ Insufficient Evidence (Smoke Only / Unverified)'
              : result.review?.disposition === 'unverified'
              ? '○ Unverified (No Runtime Check)'
              : '✗ Needs Revision'}
          </span>
        </div>
      </div>

      {/* 2a. Verification, Test Results & Independent Review Dashboard (Phase C3) */}
      {(staticVal || generatedTests || auditChecklist.length > 0) && (
        <div className="bg-[#111726] border border-slate-800 rounded-xl overflow-hidden shadow-lg">
          <div className="bg-[#121929] px-4 py-3 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FlaskConical className="w-4 h-4 text-cyan-400" />
              <span className="text-xs font-mono font-bold uppercase tracking-wider text-slate-100">
                Verification &amp; Independent Review Dashboard
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
              <button
                type="button"
                onClick={() => setDashboardTab('checks')}
                className={`px-2.5 py-1 rounded border transition-colors ${
                  dashboardTab === 'checks'
                    ? 'bg-cyan-950/90 text-cyan-300 border-cyan-600/60'
                    : 'bg-[#090d14] text-slate-400 border-slate-800 hover:text-slate-200'
                }`}
              >
                Static Checks ({staticVal ? `${staticVal.checks.filter((c) => c.passed).length}/${staticVal.checks.length}` : '0'})
              </button>
              <button
                type="button"
                onClick={() => setDashboardTab('tests')}
                className={`px-2.5 py-1 rounded border transition-colors ${
                  dashboardTab === 'tests'
                    ? 'bg-cyan-950/90 text-cyan-300 border-cyan-600/60'
                    : 'bg-[#090d14] text-slate-400 border-slate-800 hover:text-slate-200'
                }`}
              >
                Generated Tests (
                {(generatedTests?.regressionTests.length || 0) + (generatedTests?.edgeCaseTests.length || 0)})
              </button>
              <button
                type="button"
                onClick={() => setDashboardTab('review')}
                className={`px-2.5 py-1 rounded border transition-colors ${
                  dashboardTab === 'review'
                    ? 'bg-cyan-950/90 text-cyan-300 border-cyan-600/60'
                    : 'bg-[#090d14] text-slate-400 border-slate-800 hover:text-slate-200'
                }`}
              >
                Reviewer Audit ({auditChecklist.length})
              </button>
            </div>
          </div>

          {/* Metrics Summary Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 p-3.5 bg-[#0c111d] border-b border-slate-800/80 font-mono text-xs">
            <div className="bg-[#090d14] border border-slate-800/80 rounded-lg p-2.5">
              <span className="text-[10px] uppercase text-slate-500 block">Static Candidate Gate</span>
              <span className={`font-bold ${staticVal?.passed ? 'text-emerald-300' : 'text-rose-300'}`}>
                {staticVal ? (staticVal.passed ? 'PASSED' : 'FAILED') : 'N/A'}
              </span>
              {staticVal && (
                <span className="text-[10px] text-slate-400 block mt-0.5">
                  {staticVal.resolvedFindingIds.length} defect(s) resolved
                </span>
              )}
            </div>

            <div className="bg-[#090d14] border border-slate-800/80 rounded-lg p-2.5">
              <span className="text-[10px] uppercase text-slate-500 block">Runtime Sandbox</span>
              <span
                className={`font-bold ${
                  exec?.unavailable || !exec?.attempted
                    ? 'text-amber-300'
                    : exec.success
                    ? 'text-emerald-300'
                    : 'text-rose-300'
                }`}
              >
                {exec?.unavailable
                  ? 'UNAVAILABLE'
                  : exec?.attempted
                  ? exec.success
                    ? exec.verificationKind === 'assertion'
                      ? 'PASSED (ASSERT)'
                      : 'PASSED (SMOKE)'
                    : 'FAILED'
                  : 'SKIPPED'}
              </span>
              <span className="text-[10px] text-slate-400 block mt-0.5">
                Exit {exec?.attempted ? exec.exitCode ?? 0 : 'N/A'}
              </span>
            </div>

            <div className="bg-[#090d14] border border-slate-800/80 rounded-lg p-2.5">
              <span className="text-[10px] uppercase text-slate-500 block">Test Discovery &amp; Suite</span>
              <span className="font-bold text-cyan-300">
                {(generatedTests?.regressionTests.length || 0)} Reg • {(generatedTests?.edgeCaseTests.length || 0)} Edge
              </span>
              <span className="text-[10px] text-slate-400 block mt-0.5">
                {discoveredTests?.inlineAssertionCount
                  ? `${discoveredTests.inlineAssertionCount} inline assertion(s)`
                  : discoveredTests?.discoveredFiles.length
                  ? `${discoveredTests.discoveredFiles.length} discovered file(s)`
                  : 'Synthetic suite generated'}
              </span>
            </div>

            <div className="bg-[#090d14] border border-slate-800/80 rounded-lg p-2.5">
              <span className="text-[10px] uppercase text-slate-500 block">Reviewer Risk</span>
              <span
                className={`font-bold uppercase ${
                  rev?.riskLevel === 'low'
                    ? 'text-emerald-300'
                    : rev?.riskLevel === 'high'
                    ? 'text-rose-300'
                    : 'text-amber-300'
                }`}
              >
                {rev?.riskLevel || (rev?.approved ? 'low' : 'medium')}
              </span>
              {rev?.diffSummary && (
                <span className="text-[10px] text-slate-400 block mt-0.5">
                  Diff +{rev.diffSummary.addedLines} / -{rev.diffSummary.removedLines} lines
                </span>
              )}
            </div>
          </div>

          {/* Active Dashboard Tab Content */}
          <div className="p-4 bg-[#0b0f17]/80">
            {dashboardTab === 'checks' && staticVal && (
              <div className="space-y-2">
                <p className="text-xs text-slate-300 font-sans mb-2">{staticVal.summary}</p>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {staticVal.checks.map((chk) => (
                    <div
                      key={chk.id}
                      className={`p-2.5 rounded-lg border text-xs ${
                        chk.passed
                          ? 'bg-[#090d14] border-emerald-800/50'
                          : 'bg-rose-950/25 border-rose-700/60'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2 font-mono font-semibold mb-1">
                        <span className="text-slate-200">{chk.label}</span>
                        <span className={chk.passed ? 'text-emerald-400' : 'text-rose-400'}>
                          {chk.passed ? 'PASS' : 'FAIL'}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 font-sans">{chk.details}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {dashboardTab === 'tests' && generatedTests && (
              <div className="space-y-3">
                {generatedTests.runnableScript && (
                  <div className="flex flex-wrap items-center justify-between gap-2 bg-[#090d14] border border-slate-800 rounded-lg px-3 py-2">
                    <span className="text-[11px] font-mono text-cyan-300">
                      Runnable Assertion Harness ({generatedTests.executableCount} executable check
                      {generatedTests.executableCount === 1 ? '' : 's'})
                    </span>
                    <button
                      type="button"
                      onClick={() => handleCopyTests(generatedTests.runnableScript)}
                      className="flex items-center gap-1 px-2.5 py-1 text-[11px] font-mono rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700"
                    >
                      {copiedTests ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                      <span>{copiedTests ? 'Copied Harness' : 'Copy Test Script'}</span>
                    </button>
                  </div>
                )}

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <h5 className="text-[11px] font-mono uppercase tracking-wider text-emerald-300 font-bold">
                      Regression Tests ({generatedTests.regressionTests.length})
                    </h5>
                    {generatedTests.regressionTests.map((t) => (
                      <div key={t.id} className="bg-[#090d14] border border-slate-800 rounded-lg p-2.5 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-200 font-sans">{t.title}</span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-950/70 text-emerald-300 border border-emerald-800/50">
                            {t.executable ? 'Executable' : 'Spec'}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400 font-mono">Input: {t.inputDescription}</p>
                        <p className="text-[11px] text-slate-300 font-sans">Expected: {t.expectedOutcome}</p>
                        <pre className="text-[11px] font-mono text-cyan-200/90 bg-black/50 p-1.5 rounded border border-slate-800/80 whitespace-pre-wrap">
                          {t.assertionCode}
                        </pre>
                      </div>
                    ))}
                  </div>

                  <div className="space-y-2">
                    <h5 className="text-[11px] font-mono uppercase tracking-wider text-amber-300 font-bold">
                      Edge-Case Tests ({generatedTests.edgeCaseTests.length})
                    </h5>
                    {generatedTests.edgeCaseTests.map((t) => (
                      <div key={t.id} className="bg-[#090d14] border border-slate-800 rounded-lg p-2.5 space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs font-semibold text-slate-200 font-sans">{t.title}</span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-amber-950/70 text-amber-300 border border-amber-800/50">
                            {t.executable ? 'Executable' : 'Advisory'}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-400 font-mono">Input: {t.inputDescription}</p>
                        <p className="text-[11px] text-slate-300 font-sans">Expected: {t.expectedOutcome}</p>
                        <pre className="text-[11px] font-mono text-amber-200/90 bg-black/50 p-1.5 rounded border border-slate-800/80 whitespace-pre-wrap">
                          {t.assertionCode}
                        </pre>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {dashboardTab === 'review' && (
              <div className="space-y-2.5">
                {rev?.independentAssessment && (
                  <div className="bg-[#090d14] border border-slate-800 rounded-lg p-3 flex items-start gap-2.5">
                    <ClipboardList className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <p className="text-xs text-slate-200 font-sans">{rev.independentAssessment}</p>
                  </div>
                )}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {auditChecklist.map((item) => (
                    <div
                      key={item.id}
                      className="bg-[#090d14] border border-slate-800 rounded-lg p-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between gap-2 font-mono font-semibold mb-1">
                        <span className="text-slate-200">{item.label}</span>
                        <span
                          className={`uppercase text-[10px] px-1.5 py-0.5 rounded border ${
                            item.status === 'pass'
                              ? 'text-emerald-300 bg-emerald-950/70 border-emerald-700/60'
                              : item.status === 'fail'
                              ? 'text-rose-300 bg-rose-950/70 border-rose-700/60'
                              : item.status === 'warn'
                              ? 'text-amber-300 bg-amber-950/70 border-amber-700/60'
                              : 'text-slate-300 bg-slate-900 border-slate-700'
                          }`}
                        >
                          {item.status}
                        </span>
                      </div>
                      <p className="text-[11px] text-slate-400 font-sans">{item.details}</p>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 2b. Structured Findings & Root-Cause Evidence Breakdown */}
      {structuredFindings.length > 0 && (
        <div className="bg-[#111726] border border-slate-800 rounded-xl overflow-hidden shadow-lg">
          <div className="bg-[#121929] px-4 py-2.5 border-b border-slate-800 flex items-center justify-between">
            <span className="text-xs font-mono font-bold uppercase tracking-wider text-purple-300 flex items-center gap-2">
              <Search className="w-3.5 h-3.5 text-purple-400" />
              Structured AST Diagnostics ({structuredFindings.length})
            </span>
            <span className="text-[11px] font-mono text-slate-400">
              Evidence-backed locations & root causes
            </span>
          </div>

          <div className="divide-y divide-slate-800/80">
            {structuredFindings.map((finding) => {
              const evBadge = getEvidenceBadge(finding.evidenceStatus);
              return (
                <div key={finding.findingId} className="p-4 space-y-2.5 bg-[#0b0f17]/70">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`text-[10px] uppercase font-mono font-bold px-2 py-0.5 rounded border ${getSeverityBadgeCls(
                          finding.severity
                        )}`}
                      >
                        {finding.severity}
                      </span>
                      <span className="text-xs font-mono font-bold text-slate-100">
                        {finding.errorType}
                      </span>
                      <span
                        className={`text-[10px] font-mono px-2 py-0.5 rounded border ${evBadge.cls}`}
                      >
                        {evBadge.label}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono text-slate-400">
                      <span>
                        Line {finding.startLine}
                        {finding.endLine !== finding.startLine ? `-${finding.endLine}` : ''}:Col{' '}
                        {finding.startColumn}
                      </span>
                      {finding.functionName && (
                        <span className="text-cyan-300">in {finding.functionName}()</span>
                      )}
                      <span className="px-1.5 py-0.5 rounded bg-slate-800/80 border border-slate-700 text-slate-300">
                        Confidence: {finding.confidenceLevel}
                      </span>
                    </div>
                  </div>

                  <p className="text-sm text-slate-200 font-sans">{finding.description}</p>

                  {finding.evidence && finding.evidence.length > 0 && (
                    <div className="bg-[#090d14] border border-slate-800/80 rounded-lg p-2.5 space-y-1">
                      <span className="text-[10px] uppercase tracking-wider font-mono text-slate-500 block">
                        Source Evidence:
                      </span>
                      {finding.evidence.map((ev, idx) => (
                        <pre
                          key={idx}
                          className="text-xs font-mono text-cyan-200/90 whitespace-pre-wrap break-words"
                        >
                          {ev}
                        </pre>
                      ))}
                    </div>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 text-xs font-sans">
                    <div className="bg-[#0f1524] border border-slate-800/70 rounded-lg p-2.5">
                      <span className="text-[10px] font-mono uppercase tracking-wider text-amber-300 block mb-0.5">
                        Root Cause
                      </span>
                      <p className="text-slate-300">{finding.rootCause.whyItHappens}</p>
                      <p className="text-[11px] text-slate-400 mt-1">
                        {finding.confidenceExplanation}
                      </p>
                    </div>
                    <div className="bg-[#0f1524] border border-slate-800/70 rounded-lg p-2.5">
                      <span className="text-[10px] font-mono uppercase tracking-wider text-emerald-300 block mb-0.5">
                        Suggested Repair
                      </span>
                      <p className="text-slate-200 font-mono text-[11px]">
                        {finding.suggestedRepair}
                      </p>
                      <p className="text-[11px] text-slate-400 mt-1">
                        Test check: {finding.rootCause.howToTest}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Clarification Prompts (when Fixer/Analyzer withholds unsafe guess) */}
      {clarificationQuestions.length > 0 && (
        <div className="bg-amber-950/30 border border-amber-700/50 rounded-xl p-4 shadow-md">
          <div className="flex items-center gap-2 text-amber-300 font-mono text-xs font-bold uppercase tracking-wider mb-2">
            <HelpCircle className="w-4 h-4" />
            <span>Clarification Needed Before Safe Auto-Patch</span>
          </div>
          <ul className="space-y-1.5 text-xs text-amber-100 font-sans">
            {clarificationQuestions.map((q, i) => (
              <li key={i} className="flex items-start gap-2">
                <span className="text-amber-400 font-mono">•</span>
                <span>{q}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 3. Tester Execution Output or Unavailable Notice */}
      {exec && (exec.attempted || exec.unavailable || exec.reason) && (
        <div className="bg-[#111726] border border-slate-800 rounded-xl overflow-hidden shadow-lg">
          <div className="bg-[#121929] px-4 py-2.5 border-b border-slate-800 flex items-center justify-between">
            <span className="text-xs font-mono font-bold uppercase tracking-wider text-emerald-400 flex items-center gap-2">
              <Terminal className="w-3.5 h-3.5" />
              Tester Verification Evidence
            </span>
            <span
              className={`text-xs font-mono px-2 py-0.5 rounded font-bold border ${
                exec.unavailable
                  ? 'bg-amber-950/70 text-amber-300 border-amber-700/50'
                  : exec.attempted
                  ? exec.success
                    ? 'bg-emerald-950 text-emerald-300 border-emerald-700/50'
                    : 'bg-rose-950 text-rose-300 border-rose-700/50'
                  : 'bg-slate-900 text-slate-300 border-slate-700'
              }`}
            >
              {exec.unavailable
                ? 'EXECUTION UNAVAILABLE'
                : exec.attempted
                ? exec.success
                  ? 'SMOKE: PASSED'
                  : 'SMOKE: FAILED'
                : 'SKIPPED'}
            </span>
          </div>

          <div className="p-4 bg-[#090d14] font-mono text-xs space-y-2">
            {exec.reason && !exec.attempted && (
              <div className="text-amber-300 bg-amber-950/20 p-2.5 rounded border border-amber-800/40">
                {exec.reason}
              </div>
            )}
            {exec.stdout && (
              <div>
                <span className="text-[10px] uppercase tracking-wider text-slate-500 block mb-1">
                  Standard Output (stdout):
                </span>
                <pre className="text-emerald-300 bg-black/40 p-2.5 rounded border border-slate-800/80 whitespace-pre-wrap">
                  {exec.stdout}
                </pre>
              </div>
            )}
            {exec.stderr && (
              <div>
                <span className="text-[10px] uppercase tracking-wider text-rose-400 block mb-1">
                  Standard Error (stderr):
                </span>
                <pre className="text-rose-300 bg-rose-950/20 p-2.5 rounded border border-rose-900/40 whitespace-pre-wrap">
                  {exec.stderr}
                </pre>
              </div>
            )}
            <div className="text-[11px] text-slate-500 pt-1 flex items-center justify-between">
              <span>Execution Time: {exec.executionTime ?? 0}ms</span>
              <span>
                {exec.verificationKind === 'smoke'
                  ? 'Smoke execution only (add assertions for full proof)'
                  : 'No runtime execution performed'}
              </span>
            </div>
          </div>
        </div>
      )}

      {/* 4. Candidate Code / Unified Diff / Side-by-Side Comparison */}
      <div className="bg-[#0b0f17] border border-slate-800 rounded-xl overflow-hidden shadow-2xl">
        <div className="bg-[#121929] px-4 py-3 border-b border-slate-800/90 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span
              className={`w-2.5 h-2.5 rounded-full ${
                isStrictlyVerified || isCleanNoIssue
                  ? 'bg-emerald-400'
                  : 'bg-amber-400'
              }`}
            ></span>
            <span
              className={`text-xs font-mono font-semibold uppercase tracking-wider flex items-center gap-1.5 ${
                isStrictlyVerified || isCleanNoIssue
                  ? 'text-emerald-400'
                  : isNoCandidate || isRejected
                  ? 'text-rose-300'
                  : 'text-amber-300'
              }`}
            >
              <Code className="w-3.5 h-3.5" />
              {isStrictlyVerified
                ? 'Candidate Code (Behavioral & Regression Verified)'
                : isCleanNoIssue
                ? 'Source Unchanged (No Defects Found)'
                : isNoCandidate
                ? 'Source Unchanged (No Candidate Diff)'
                : isRejected
                ? 'Candidate Code (Verification Failed)'
                : isSmokePassedOnly
                ? 'Candidate Code (Smoke Passed — Unverified)'
                : 'Candidate Code (Unverified Proposal)'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center rounded-lg bg-[#090d14] border border-slate-700/80 p-0.5 text-[11px] font-mono">
              <button
                type="button"
                onClick={() => setCodeViewMode('candidate')}
                className={`px-2 py-0.5 rounded transition-colors ${
                  codeViewMode === 'candidate'
                    ? 'bg-cyan-950 text-cyan-300'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Candidate
              </button>
              {unifiedDiff && (
                <button
                  type="button"
                  onClick={() => setCodeViewMode('diff')}
                  className={`px-2 py-0.5 rounded transition-colors flex items-center gap-1 ${
                    codeViewMode === 'diff'
                      ? 'bg-cyan-950 text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <GitCompare className="w-3 h-3" />
                  Unified Diff ({candidatePatch?.changedLines.length || 0})
                </button>
              )}
              {typeof originalSource === 'string' && originalSource !== result.correctedCode && (
                <button
                  type="button"
                  onClick={() => setCodeViewMode('compare')}
                  className={`px-2 py-0.5 rounded transition-colors ${
                    codeViewMode === 'compare'
                      ? 'bg-cyan-950 text-cyan-300'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Compare
                </button>
              )}
            </div>

            {isWebTechnology && (
              <button
                type="button"
                onClick={() => setShowWebPreview(!showWebPreview)}
                className={`flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono rounded border transition-colors ${
                  showWebPreview
                    ? 'bg-cyan-950 text-cyan-300 border-cyan-500/60'
                    : 'bg-slate-800 text-slate-300 border-slate-700 hover:bg-slate-700'
                }`}
                title="Toggle interactive live browser rendering"
              >
                <Globe className="w-3.5 h-3.5 text-cyan-400" />
                <span>{showWebPreview ? 'Hide Live Web UI' : 'Render Live Web UI'}</span>
              </button>
            )}

            {onApplyCode && (
              <button
                type="button"
                onClick={() => onApplyCode(result.correctedCode)}
                className="flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-cyan-500/30 transition-colors"
                title="Replace code in the editor with this candidate"
              >
                <ArrowRight className="w-3.5 h-3.5" />
                <span>Apply to Editor</span>
              </button>
            )}

            <button
              type="button"
              onClick={handleCopy}
              className={`flex items-center gap-1.5 px-3 py-1 text-xs font-mono font-medium rounded transition-all ${
                copied
                  ? 'bg-emerald-600 text-white'
                  : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700'
              }`}
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5" />
                  <span>Copied!</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  <span>Copy Code</span>
                </>
              )}
            </button>
          </div>
        </div>

        {codeViewMode === 'diff' && unifiedDiff ? (
          <div className="p-3 bg-[#090d14] font-mono text-xs max-h-[460px] overflow-auto">
            {unifiedDiff.split('\n').map((line, i) => {
              const cls = line.startsWith('+++') || line.startsWith('---')
                ? 'text-slate-400 font-semibold'
                : line.startsWith('@@')
                ? 'text-cyan-400 bg-cyan-950/30 px-1 rounded'
                : line.startsWith('+')
                ? 'text-emerald-300 bg-emerald-950/35 px-1'
                : line.startsWith('-')
                ? 'text-rose-300 bg-rose-950/35 px-1'
                : 'text-slate-400 px-1';
              return (
                <div key={i} className={`whitespace-pre leading-5 ${cls}`}>
                  {line}
                </div>
              );
            })}
          </div>
        ) : codeViewMode === 'compare' && typeof originalSource === 'string' ? (
          <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:divide-x divide-slate-800 bg-[#090d14] font-mono text-xs max-h-[460px] overflow-auto">
            <div className="p-3 overflow-x-auto">
              <div className="text-[10px] uppercase tracking-wider text-rose-300 mb-2">
                Original Source (Read-Only)
              </div>
              <pre className="text-slate-300 leading-5">
                <code>{originalSource}</code>
              </pre>
            </div>
            <div className="p-3 overflow-x-auto">
              <div className="text-[10px] uppercase tracking-wider text-emerald-300 mb-2">
                Proposed Candidate
              </div>
              <pre className="text-emerald-200/90 leading-5">
                <code>{result.correctedCode}</code>
              </pre>
            </div>
          </div>
        ) : (
          <div className="flex font-mono text-sm max-h-[460px] overflow-auto bg-[#090d14]">
            <div className="select-none bg-[#0c121e] text-slate-600 px-3 py-3 text-right text-xs border-r border-slate-800/60 font-mono shrink-0 min-w-[42px] leading-6">
              {correctedLines.map((_, i) => (
                <div key={i}>{i + 1}</div>
              ))}
            </div>

            <pre className="p-3 text-emerald-200/90 leading-6 text-sm font-mono overflow-x-auto flex-1">
              <code>{result.correctedCode}</code>
            </pre>
          </div>
        )}
      </div>

      {isWebTechnology && showWebPreview && (
        <LiveWebPreview code={result.correctedCode} language={result.language} />
      )}

      {result.changes && result.changes.length > 0 && (
        <div className="bg-[#111726] border border-slate-800 rounded-xl p-5 shadow-lg">
          <h3 className="text-xs uppercase tracking-wider font-semibold font-mono text-cyan-400 mb-3 flex items-center gap-2">
            <FileCheck className="w-4 h-4 text-cyan-400" />
            Fixer Agent Modifications
          </h3>
          {result.fix?.explanation && (
            <p className="text-xs text-slate-300 font-sans mb-3">{result.fix.explanation}</p>
          )}
          <ul className="space-y-2">
            {result.changes.map((change, index) => (
              <li key={index} className="flex items-start gap-2.5 text-sm text-slate-200 font-sans">
                <span className="w-1.5 h-1.5 rounded-full bg-cyan-400 mt-2 shrink-0"></span>
                <span>{change}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {result.example && (
        <div className="bg-[#111726] border border-slate-800 rounded-xl p-5 shadow-lg">
          <h3 className="text-xs uppercase tracking-wider font-semibold font-mono text-indigo-400 mb-3 flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-indigo-400" />
            Verification Scenario
          </h3>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="bg-[#0b0f17] border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] uppercase tracking-wider font-mono font-semibold text-slate-400 block mb-1">
                Input / Context
              </span>
              <pre className="text-xs font-mono text-slate-200 whitespace-pre-wrap break-all">
                {result.example.input}
              </pre>
            </div>
            <div className="bg-[#0b0f17] border border-slate-800/80 rounded-lg p-3">
              <span className="text-[11px] uppercase tracking-wider font-mono font-semibold text-emerald-400 block mb-1">
                Expected Outcome
              </span>
              <pre className="text-xs font-mono text-emerald-300 whitespace-pre-wrap break-all">
                {result.example.expectedOutput}
              </pre>
            </div>
          </div>
        </div>
      )}

      {result.learningTip && (
        <div className="rounded-xl p-5 border border-amber-500/30 bg-gradient-to-r from-amber-950/40 via-[#131722] to-amber-950/20 shadow-lg">
          <div className="flex items-start gap-3">
            <div className="w-8 h-8 rounded-lg bg-amber-500/20 border border-amber-500/40 flex items-center justify-center shrink-0 mt-0.5">
              <Lightbulb className="w-4 h-4 text-amber-300" />
            </div>
            <div className="flex-1">
              <h4 className="text-xs uppercase tracking-wider font-mono font-bold text-amber-300 mb-1">
                Engineering Note
              </h4>
              <p className="text-slate-200 text-sm leading-relaxed font-sans">
                {result.learningTip}
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
