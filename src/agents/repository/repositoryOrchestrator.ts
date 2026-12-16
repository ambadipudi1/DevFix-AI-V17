import { GoogleGenAI } from '@google/genai';
import {
  ApprovalStatus,
  db,
  RepositoryRecord,
  VerificationStatus,
} from '../../../server/database/db';
import { ProjectContextEngine, ProjectContextSummary } from '../../../server/context/projectContext';
import { WorkspaceManager } from '../../../server/workspace/workspaceManager';
import { ExecutionPolicy } from '../../../server/security/executionPolicy';
import { mcpServer } from '../../../mcp-server/server';
import { tracer } from '../../../server/observability/tracer';
import { logger } from '../../../server/observability/logger';

// Agents
import { runRepositoryAnalystAgent, RepositoryAnalysisResult } from './repositoryAnalystAgent';
import { runBugReproducerAgent, ReproductionResult } from './bugReproducerAgent';
import { runRootCauseAnalyzerAgent, RootCauseResult } from './rootCauseAnalyzerAgent';
import { runPatchPlannerAgent, PatchPlan } from './patchPlannerAgent';
import { runPatchGeneratorAgent } from './patchGeneratorAgent';
import { runTestEngineerAgent, TestVerificationResult } from './testEngineerAgent';
import { runRegressionCheckerAgent, RegressionCheckResult } from './regressionCheckerAgent';
import { runCodeReviewerAgent, CodeReviewResult } from './codeReviewerAgent';
import { FileDiff } from '../../../mcp-server/types';

export interface RepositoryWorkflowEvent {
  stage:
    | 'understand'
    | 'reproduce'
    | 'analyze'
    | 'plan'
    | 'patch'
    | 'test'
    | 'regression'
    | 'review'
    | 'completed'
    | 'error';
  status: 'running' | 'success' | 'failed';
  title: string;
  summary: string;
  data?: any;
  timestamp: string;
}

export interface RepositoryWorkflowResult {
  repositoryId: string;
  issueId: string;
  patchId: string;
  context: ProjectContextSummary;
  analysis: RepositoryAnalysisResult;
  reproduction: ReproductionResult;
  rootCause: RootCauseResult;
  plan: PatchPlan;
  verification: TestVerificationResult;
  regression: RegressionCheckResult;
  review: CodeReviewResult;
  diffs: FileDiff[];
  combinedDiff: string;
  status: VerificationStatus;
  verificationStatus: VerificationStatus;
  approvalStatus: ApprovalStatus;
  sourceMutationAllowed: boolean;
  sourceMutationPermission: 'allowed' | 'disabled';
  approvalEligible: boolean;
  approvalIneligibilityReasons: string[];
  requiresDeveloperApproval: boolean;
  readOnlyMode: boolean;
}

export class RepositoryOrchestrator {
  private static assertNotAborted(signal?: AbortSignal) {
    if (signal?.aborted) {
      const err = new Error('Repository diagnosis cancelled by client.');
      err.name = 'AbortError';
      throw err;
    }
  }

  public static async executeDiagnosis(
    repo: RepositoryRecord,
    issueDescription: string,
    errorLogs?: string,
    ai: GoogleGenAI | null = null,
    onProgress?: (event: RepositoryWorkflowEvent) => void,
    requestId: string = `repo_diag_${Date.now()}`,
    signal?: AbortSignal
  ): Promise<RepositoryWorkflowResult> {
    this.assertNotAborted(signal);
    tracer.startTrace(requestId, 'repository_autonomous_diagnosis', repo.userId);

    const emit = (
      stage: RepositoryWorkflowEvent['stage'],
      status: RepositoryWorkflowEvent['status'],
      title: string,
      summary: string,
      data?: any
    ) => {
      const event: RepositoryWorkflowEvent = {
        stage,
        status,
        title,
        summary,
        data,
        timestamp: new Date().toLocaleTimeString(),
      };
      if (onProgress) onProgress(event);
      logger.info(`repo_workflow_${stage}`, requestId, { status, title });
    };

    let createdIssueId: string | null = null;
    let checkpointCreated = false;

    try {
      // 1. UNDERSTAND: Build context & analyze repository
      this.assertNotAborted(signal);
      emit('understand', 'running', 'Repository Analyst', 'Indexing repository architecture and identifying modules...');
      tracer.stepStart(requestId, 'Repository Analyst', 'Repository Analyst Agent');
      const context = await ProjectContextEngine.buildContext(repo, issueDescription, errorLogs);
      this.assertNotAborted(signal);
      const analysis = await runRepositoryAnalystAgent(ai, context, issueDescription, errorLogs);
      tracer.stepEnd(requestId, 'Repository Analyst', 'success');
      emit('understand', 'success', 'Repository Analyzed', analysis.summary, analysis);

      const issue = db.saveIssue({
        repositoryId: repo.id,
        userId: repo.userId,
        title: issueDescription.slice(0, 80),
        description: issueDescription,
        errorLogs,
        status: 'in_progress',
      });
      createdIssueId = issue.id;

      // 2. REPRODUCE: Run minimal reproduction script in isolated workspace (when enabled by policy)
      this.assertNotAborted(signal);
      emit('reproduce', 'running', 'Bug Reproducer', 'Checking reproduction command in isolated workspace...');
      tracer.stepStart(requestId, 'Bug Reproducer', 'Bug Reproducer Agent');
      const reproduction = await runBugReproducerAgent(repo, issueDescription, requestId, signal);
      tracer.stepEnd(requestId, 'Bug Reproducer', reproduction.unavailable ? 'skipped' : 'success');
      emit(
        'reproduce',
        reproduction.unavailable ? 'failed' : 'success',
        reproduction.unavailable ? 'Reproduction Unavailable' : 'Bug Reproduced',
        reproduction.summary,
        reproduction
      );

      db.updateIssue(issue.id, {
        reproductionCommand: reproduction.command,
        reproductionResult: reproduction,
        status: reproduction.failedAsExpected ? 'reproduced' : 'open',
      });

      // 3. ANALYZE: Root Cause Investigation
      this.assertNotAborted(signal);
      emit('analyze', 'running', 'Root Cause Analyzer', 'Evaluating failure evidence and identifying root cause...');
      tracer.stepStart(requestId, 'Root Cause Analyzer', 'Root Cause Analyzer Agent');
      const rootCause = await runRootCauseAnalyzerAgent(ai, context, reproduction, issueDescription);
      tracer.stepEnd(requestId, 'Root Cause Analyzer', 'success');
      emit('analyze', 'success', 'Root Cause Identified', rootCause.rootCause, rootCause);

      db.updateIssue(issue.id, {
        rootCause: {
          summary: rootCause.rootCause,
          affectedFiles: rootCause.affectedFiles,
          evidence: rootCause.evidence,
        },
      });

      // 4. PLAN: Formulate structured patch plan
      this.assertNotAborted(signal);
      emit('plan', 'running', 'Patch Planner', 'Formulating surgical patch operations and boundary criteria...');
      tracer.stepStart(requestId, 'Patch Planner', 'Patch Planner Agent');
      const plan = runPatchPlannerAgent(context, rootCause);
      tracer.stepEnd(requestId, 'Patch Planner', 'success');
      emit('plan', 'success', 'Patch Plan Formulated', plan.summary, plan);

      // 5. CHECKPOINT: Create pre-patch checkpoint before touching workspace
      WorkspaceManager.createCheckpoint(repo.id, 'Pre-patch Auto Checkpoint');
      checkpointCreated = true;

      // 6. PATCH: Generate candidate changes in isolated workspace (never touches originalPath)
      this.assertNotAborted(signal);
      emit('patch', 'running', 'Patch Generator', 'Generating candidate modifications in isolated workspace...');
      tracer.stepStart(requestId, 'Patch Generator', 'Patch Generator Agent');
      const patchFiles = await runPatchGeneratorAgent(ai, context, plan, repo.workspacePath);

      const changedFiles: string[] = [];
      for (const pf of patchFiles) {
        this.assertNotAborted(signal);
        const applyRes = await mcpServer.executeTool({
          tool: 'apply_patch',
          arguments: {
            workspacePath: repo.workspacePath,
            file: pf.file,
            patch: pf.newContent,
            operation: pf.operation,
          },
          requesterAgent: 'Patch Generator Agent',
          userId: repo.userId,
          requestId,
          signal,
        });
        if (applyRes.success) {
          changedFiles.push(pf.file);
        }
      }
      tracer.stepEnd(requestId, 'Patch Generator', 'success');
      emit('patch', 'success', 'Candidate Patch Prepared in Workspace', `Modified ${changedFiles.length} file(s) in isolated workspace.`, { changedFiles });

      // Compute immutable snapshot hashes of original source and candidate workspace before storing patch
      const sourceSnapshotHash = WorkspaceManager.computeSnapshotHash(repo.originalPath, changedFiles);
      const candidateSnapshotHash = WorkspaceManager.computeSnapshotHash(repo.workspacePath, changedFiles);

      // 7. TEST: Verify reproduction command (if execution enabled/mocked)
      this.assertNotAborted(signal);
      emit('test', 'running', 'Test Engineer', 'Evaluating reproduction verification...');
      tracer.stepStart(requestId, 'Test Engineer', 'Test Engineer Agent');
      const verification = await runTestEngineerAgent(repo, reproduction.command, requestId, signal);
      tracer.stepEnd(requestId, 'Test Engineer', verification.success ? 'success' : 'failed');
      emit(
        'test',
        verification.success ? 'success' : 'failed',
        verification.unavailable ? 'Verification Unavailable' : 'Reproduction Verification',
        verification.summary,
        verification
      );

      // 8. REGRESSION CHECK: Audit existing test suites
      this.assertNotAborted(signal);
      emit('regression', 'running', 'Regression Checker', 'Checking legacy test suites for regressions...');
      tracer.stepStart(requestId, 'Regression Checker', 'Regression Checker Agent');
      const regression = await runRegressionCheckerAgent(repo, context.testCommand, requestId, signal);
      tracer.stepEnd(requestId, 'Regression Checker', regression.success ? 'success' : 'failed');
      emit(
        'regression',
        regression.success ? 'success' : 'failed',
        regression.unavailable ? 'Regression Check Unavailable' : 'Regression Check Complete',
        regression.verdict,
        regression
      );

      // 9. GENERATE DIFF: Compute unified diff comparing original vs workspace
      this.assertNotAborted(signal);
      const diffRes = await mcpServer.executeTool({
        tool: 'generate_diff',
        arguments: {
          workspacePath: repo.workspacePath,
          originalPath: repo.originalPath,
          files: changedFiles,
        },
        requesterAgent: 'Repository Orchestrator',
        userId: repo.userId,
        requestId,
        signal,
      });
      const diffData = diffRes.data || { diffs: [], combinedDiff: '' };

      // 10. REVIEW: Code Reviewer evaluates diff and test evidence
      this.assertNotAborted(signal);
      emit('review', 'running', 'Code Reviewer', 'Auditing diff, security boundaries, and verification evidence...');
      tracer.stepStart(requestId, 'Code Reviewer', 'Code Reviewer Agent');
      const review = await runCodeReviewerAgent(ai, diffData.diffs, verification, regression);
      tracer.stepEnd(requestId, 'Code Reviewer', review.approved ? 'success' : 'failed');
      emit('review', review.approved ? 'success' : 'failed', 'Code Review Signoff', review.summary, review);

      const executionUnavailable = Boolean(verification.unavailable || regression.unavailable);
      const hasEffectiveDiff = Boolean(
        diffData.diffs &&
          diffData.diffs.length > 0 &&
          diffData.combinedDiff &&
          diffData.combinedDiff.trim().length > 0
      );
      const baselineReproduced = Boolean(reproduction.attempted && reproduction.failedAsExpected);
      const hasValidTestCounts =
        regression.totalTests !== null &&
        regression.totalTests > 0 &&
        regression.passedTests !== null &&
        regression.failedTests !== null &&
        regression.failedTests === 0 &&
        regression.verificationStatus === 'verified';

      const isVerified =
        hasEffectiveDiff &&
        baselineReproduced &&
        verification.attempted &&
        verification.success &&
        regression.attempted &&
        regression.success &&
        regression.regressionsDetected === 0 &&
        hasValidTestCounts &&
        review.approved &&
        !executionUnavailable;

      const verificationStatus: VerificationStatus = !hasEffectiveDiff
        ? 'no_candidate'
        : isVerified
        ? 'verified'
        : executionUnavailable || regression.verificationStatus === 'unverified'
        ? 'unverified'
        : 'failed';

      const sourceMutationAllowed = ExecutionPolicy.isSourceMutationEnabled();
      const sourceMutationPermission: 'allowed' | 'disabled' = sourceMutationAllowed ? 'allowed' : 'disabled';
      const approvalStatus: ApprovalStatus = 'pending';

      const verificationSnapshot = {
        baselineReproduced,
        reproductionPassed: Boolean(verification.attempted && verification.success),
        existingTestsPassed: Boolean(regression.attempted && regression.success),
        reproductionAttempted: Boolean(verification.attempted),
        regressionAttempted: Boolean(regression.attempted),
        unavailable: executionUnavailable,
        regressionsDetected: regression.regressionsDetected,
        totalTests: regression.totalTests,
        passedTests: regression.passedTests,
        failedTests: regression.failedTests,
        skippedTests: regression.skippedTests,
        executionTime: regression.executionTime,
        exitCode: regression.exitCode,
        timedOut: regression.timedOut,
        verificationStatus,
        details: verification.summary,
      };

      const reviewSnapshot = {
        approved: Boolean(review.approved && isVerified),
        summary: review.summary,
        riskLevel: review.riskLevel,
        concerns: review.concerns,
      };

      const effectiveChangedFiles = hasEffectiveDiff
        ? diffData.diffs.map((d: FileDiff) => d.file)
        : [];
      const effectiveSourceHash = hasEffectiveDiff
        ? WorkspaceManager.computeSnapshotHash(repo.originalPath, effectiveChangedFiles)
        : sourceSnapshotHash;
      const effectiveCandidateHash = hasEffectiveDiff
        ? WorkspaceManager.computeSnapshotHash(repo.workspacePath, effectiveChangedFiles)
        : candidateSnapshotHash;

      const eligibility = WorkspaceManager.evaluatePatchEligibility(
        repo,
        {
          changedFiles: effectiveChangedFiles,
          diff: diffData.combinedDiff || '',
          sourceSnapshotHash: effectiveSourceHash,
          candidateSnapshotHash: effectiveCandidateHash,
          verification: verificationSnapshot,
          review: reviewSnapshot,
        },
        {
          requesterUserId: repo.userId,
          requesterRole: 'developer',
          verifyDiskSnapshots: true,
        }
      );

      // Save immutable candidate patch record in database
      const patchRecord = db.savePatch({
        issueId: issue.id,
        repositoryId: repo.id,
        sourceSnapshotHash: effectiveSourceHash,
        candidateSnapshotHash: effectiveCandidateHash,
        plan: {
          targetFiles: plan.targetFiles,
          summary: plan.summary,
          operations: plan.operations,
        },
        diff: diffData.combinedDiff || '',
        changedFiles: effectiveChangedFiles,
        status: verificationStatus,
        verificationStatus,
        approvalStatus,
        sourceMutationAllowed,
        approvalEligible: eligibility.eligible,
        approvalIneligibilityReasons: eligibility.reasons,
        verification: verificationSnapshot,
        review: reviewSnapshot,
        attempts: 1,
      });

      db.updateIssue(issue.id, {
        status: isVerified ? 'open' : executionUnavailable || verificationStatus === 'unverified' ? 'open' : 'failed',
      });

      tracer.finishTrace(requestId, isVerified ? 'success' : 'error');

      const readOnlyMode = !sourceMutationAllowed;

      const completionTitle =
        verificationStatus === 'no_candidate'
          ? 'Diagnosis Complete — No Candidate Diff Produced'
          : executionUnavailable || verificationStatus === 'unverified'
          ? 'Diagnosis Complete (Unverified Execution)'
          : isVerified
          ? 'Diagnosis Complete — Verified & Ready for Approval'
          : 'Diagnosis Complete — Verification Failed';

      const completionSummary =
        verificationStatus === 'no_candidate'
          ? 'No effective file modifications were produced in the isolated workspace.'
          : executionUnavailable
          ? 'Candidate patch diff was generated in the isolated workspace, but host command execution is disabled by default. Review the diff manually before enabling mutation.'
          : verificationStatus === 'unverified'
          ? 'Candidate patch executed without verified non-zero test counts; verification remains unverified.'
          : isVerified
          ? readOnlyMode
            ? 'Candidate patch passed all runtime verification checks, but source mutation is currently disabled (read-only mode).'
            : 'Candidate patch has been verified with passing reproduction and regression assertions. Click [Approve & Apply Patch] to write to source.'
          : 'Candidate patch failed reproduction verification, regression assertions, or code review.';

      emit('completed', isVerified ? 'success' : 'failed', completionTitle, completionSummary, {
        patchId: patchRecord.id,
        verificationStatus,
        approvalStatus,
        approvalEligible: eligibility.eligible,
      });

      return {
        repositoryId: repo.id,
        issueId: issue.id,
        patchId: patchRecord.id,
        context,
        analysis,
        reproduction,
        rootCause,
        plan,
        verification,
        regression,
        review,
        diffs: diffData.diffs,
        combinedDiff: diffData.combinedDiff || '',
        status: verificationStatus,
        verificationStatus,
        approvalStatus,
        sourceMutationAllowed,
        sourceMutationPermission,
        approvalEligible: eligibility.eligible,
        approvalIneligibilityReasons: eligibility.reasons,
        requiresDeveloperApproval: true,
        readOnlyMode,
      };
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        if (checkpointCreated) {
          try {
            WorkspaceManager.rollback(repo.id);
          } catch {
            // ignore rollback cleanup failure
          }
        }
        if (createdIssueId) {
          db.updateIssue(createdIssueId, { status: 'cancelled' });
        }
        tracer.finishTrace(requestId, 'error', undefined, 'Cancelled by client');
        emit('error', 'failed', 'Diagnosis Cancelled', 'Repository diagnosis was cancelled by client disconnect.');
      } else {
        tracer.finishTrace(requestId, 'error', undefined, err?.message || 'Workflow error');
      }
      throw err;
    }
  }
}
