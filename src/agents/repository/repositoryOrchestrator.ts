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
import { WorkflowState } from '../../types';
import { createInitialWorkflowState, hashWorkflowSource } from '../workflowStateMachine';
import { evaluateVerificationDecision } from '../verification/verificationPolicy';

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
  workflowId?: string;
  workflowState?: WorkflowState;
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

    const workflowState = createInitialWorkflowState({
      requestId,
      userId: repo.userId,
      repositoryId: repo.id,
      programmingLanguage: repo.languages[0] || 'JavaScript',
      originalCode: `${issueDescription}\n${errorLogs || ''}`,
      maxAttempts: 3,
    });
    const recordWorkflowLog = (
      agent: WorkflowState['currentAgent'],
      stage: WorkflowState['currentStage'],
      eventName: string,
      message: string,
      attempt?: number
    ) => {
      workflowState.currentAgent = agent;
      workflowState.currentStage = stage;
      workflowState.executionLogs.push({
        id: `rlog_${Date.now()}_${workflowState.executionLogs.length}`,
        timestamp: new Date().toISOString(),
        agent,
        stage,
        event: eventName,
        message,
        ...(attempt !== undefined ? { attempt } : {}),
      });
    };

    let createdIssueId: string | null = null;
    let checkpointCreated = false;

    try {
      // 1. UNDERSTAND: Build context & analyze repository
      this.assertNotAborted(signal);
      recordWorkflowLog('Analyzer', 'analyze', 'repo_understand_start', 'Indexing repository architecture.');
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

      workflowState.findings = {
        status: 'error_found',
        summary: analysis.summary,
        errorTypes: [reproduction.failedAsExpected ? 'ReproducedFailure' : 'StaticFinding'],
        problems: rootCause.affectedFiles.map((file) => ({
          title: `Impacted module: ${file}`,
          description: rootCause.rootCause,
          severity: 'high',
          line: null,
        })),
        recommendations: [rootCause.suggestedRepairStrategy],
      };
      workflowState.rootCause = {
        summary: rootCause.rootCause,
        errorTypes: workflowState.findings.errorTypes,
        affectedLines: [],
        recommendations: [rootCause.suggestedRepairStrategy],
      };
      recordWorkflowLog('Analyzer', 'analyze', 'repo_root_cause', rootCause.rootCause);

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
      workflowState.attemptCount = 1;
      workflowState.originalSourceHash = sourceSnapshotHash;
      workflowState.candidateSourceHash = candidateSnapshotHash;
      workflowState.candidatePatches.push({
        attempt: 1,
        candidateSourceHash: candidateSnapshotHash,
        correctedCode: patchFiles.map((pf) => `// ${pf.file}\n${pf.newContent}`).join('\n'),
        changes: changedFiles,
        explanation: plan.summary,
        deduplicated: false,
        createdAt: new Date().toISOString(),
      });
      recordWorkflowLog('Fixer', 'fix', 'repo_patch_prepared', `Modified ${changedFiles.length} file(s) in isolated workspace.`, 1);

      // 7. TEST: Verify reproduction command (if execution enabled/mocked)
      this.assertNotAborted(signal);
      recordWorkflowLog('Tester', 'test', 'repo_test_start', 'Evaluating reproduction and regression verification.', 1);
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

      workflowState.testEvidence.push({
        attempt: 1,
        candidateSourceHash: candidateSnapshotHash,
        attempted: Boolean(verification.attempted || regression.attempted),
        success: Boolean(verification.success && regression.success),
        unavailable: Boolean(verification.unavailable || regression.unavailable),
        status:
          verification.unavailable || regression.unavailable
            ? 'unavailable'
            : verification.success && regression.success
            ? 'passed'
            : 'failed',
        verificationKind: regression.attempted ? 'assertion' : verification.attempted ? 'smoke' : 'none',
        stdout: regression.stdout || verification.output || '',
        stderr: regression.stderr || '',
        exitCode: regression.exitCode ?? verification.exitCode,
        executionTime: regression.executionTime,
        timedOut: regression.timedOut,
        reason: regression.verdict || verification.summary,
        timestamp: new Date().toISOString(),
      });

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
      recordWorkflowLog('Reviewer', 'review', 'repo_review_start', 'Auditing diff and verification evidence.', 1);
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
      const effectiveChangedFiles = hasEffectiveDiff
        ? diffData.diffs.map((d: FileDiff) => d.file)
        : [];
      const effectiveSourceHash = hasEffectiveDiff
        ? WorkspaceManager.computeSnapshotHash(repo.originalPath, effectiveChangedFiles)
        : sourceSnapshotHash;
      const effectiveCandidateHash = hasEffectiveDiff
        ? WorkspaceManager.computeSnapshotHash(repo.workspacePath, effectiveChangedFiles)
        : candidateSnapshotHash;

      const baselineReproduced = Boolean(reproduction.attempted && reproduction.failedAsExpected);
      const baselineDefHash = reproduction.testDefinitionHash || verification.testDefinitionHash;
      const candidateDefHash = verification.testDefinitionHash;
      const testDefinitionsConsistent = Boolean(
        baselineDefHash &&
          candidateDefHash &&
          baselineDefHash === candidateDefHash &&
          reproduction.command === verification.command
      );
      const executionProvider =
        regression.executionProvider || verification.executionProvider || 'unavailable';
      const trustedExecutionProvider = Boolean(
        (reproduction.trustedProvider ?? true) &&
          verification.trustedProvider === true &&
          regression.trustedExecutionProvider === true
      );

      const centralDecision = evaluateVerificationDecision({
        noCandidate: !hasEffectiveDiff,
        hasValidNonEmptyCandidate: hasEffectiveDiff,
        staticValidationPassed: true,
        candidateModified: hasEffectiveDiff,
        originalSourceHash: effectiveSourceHash,
        expectedOriginalSourceHash: effectiveSourceHash,
        candidateSourceHash: effectiveCandidateHash,
        expectedCandidateSourceHash: effectiveCandidateHash,
        workflowId: workflowState.workflowId,
        expectedWorkflowId: workflowState.workflowId,
        executionAttempted: Boolean(verification.attempted && regression.attempted),
        executionUnavailable,
        executionProvider,
        trustedExecutionProvider,
        baselineReproduced,
        candidateRuntimeSuccess: Boolean(verification.success && regression.success),
        verificationKind:
          regression.attempted && verification.attempted ? 'assertion' : verification.attempted ? 'smoke' : 'none',
        behavioralTestsPassed: Boolean(verification.attempted && verification.success),
        regressionTestsPassed: Boolean(
          regression.attempted &&
            regression.success &&
            regression.verificationStatus === 'verified'
        ),
        totalTests: regression.totalTests,
        passedTests: regression.passedTests,
        failedTests: regression.failedTests,
        skippedTests: regression.skippedTests,
        regressionsDetected: regression.regressionsDetected,
        baselineTestDefinitionHash: baselineDefHash,
        candidateTestDefinitionHash: candidateDefHash,
        testDefinitionsConsistent,
        requireReviewerApproval: true,
        reviewerApproved: Boolean(review.approved),
        reviewerRejected: !review.approved && !executionUnavailable && regression.verificationStatus === 'failed',
      });

      const isVerified = centralDecision.eligibleForVerified && centralDecision.verificationStatus === 'verified';
      const verificationStatus: VerificationStatus = centralDecision.verificationStatus;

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
        executionProvider,
        trustedExecutionProvider,
        baselineTestDefinitionHash: baselineDefHash,
        candidateTestDefinitionHash: candidateDefHash,
        testDefinitionsConsistent,
        details: verification.summary,
      };

      const reviewSnapshot = {
        approved: Boolean(review.approved && isVerified),
        summary: review.summary,
        riskLevel: review.riskLevel,
        concerns: review.concerns,
      };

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
          ? centralDecision.reason || 'Candidate patch executed without full verified test evidence; verification remains unverified.'
          : isVerified
          ? readOnlyMode
            ? 'Candidate patch passed all runtime verification checks, but source mutation is currently disabled (read-only mode).'
            : 'Candidate patch has been verified with passing reproduction and regression assertions. Click [Approve & Apply Patch] to write to source.'
          : 'Candidate patch failed reproduction verification, regression assertions, or code review.';

      workflowState.verificationStatus = verificationStatus;
      workflowState.reviewDecision = {
        approved: Boolean(review.approved && isVerified),
        changeRequested: !Boolean(review.approved && isVerified) && !executionUnavailable && verificationStatus === 'failed',
        disposition: centralDecision.reviewerDisposition,
        verificationStatus,
        verificationClassification: centralDecision.classification,
        failedVerificationRequirements: centralDecision.failedRequirements,
        summary: review.summary,
        remainingIssues: review.concerns,
        recommendations: review.recommendations,
      };
      workflowState.originalSourceHash = effectiveSourceHash || hashWorkflowSource(issueDescription);
      workflowState.candidateSourceHash = effectiveCandidateHash || workflowState.originalSourceHash;
      if (workflowState.testEvidence[0]) {
        workflowState.testEvidence[0].workflowId = workflowState.workflowId;
        workflowState.testEvidence[0].originalSourceHash = workflowState.originalSourceHash;
        workflowState.testEvidence[0].candidateSourceHash = workflowState.candidateSourceHash;
        workflowState.testEvidence[0].executionProvider = executionProvider;
        workflowState.testEvidence[0].trustedExecutionProvider = trustedExecutionProvider;
        workflowState.testEvidence[0].baselineReproduced = baselineReproduced;
        workflowState.testEvidence[0].behavioralTestsPassed = Boolean(verification.attempted && verification.success);
        workflowState.testEvidence[0].regressionTestsPassed = Boolean(
          regression.attempted && regression.success && regression.verificationStatus === 'verified'
        );
        workflowState.testEvidence[0].totalTests = regression.totalTests;
        workflowState.testEvidence[0].passedTests = regression.passedTests;
        workflowState.testEvidence[0].failedTests = regression.failedTests;
        workflowState.testEvidence[0].skippedTests = regression.skippedTests;
        workflowState.testEvidence[0].baselineTestDefinitionHash = baselineDefHash;
        workflowState.testEvidence[0].candidateTestDefinitionHash = candidateDefHash;
        workflowState.testEvidence[0].testDefinitionsConsistent = testDefinitionsConsistent;
      }
      workflowState.completedAt = new Date().toISOString();
      recordWorkflowLog('Manager', 'completed', 'repo_workflow_completed', completionSummary, 1);

      if (repo.userId) {
        try {
          db.saveWorkflowState(workflowState);
        } catch {
          // non-fatal persistence fallback
        }
      }

      emit('completed', isVerified ? 'success' : 'failed', completionTitle, completionSummary, {
        patchId: patchRecord.id,
        workflowId: workflowState.workflowId,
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
        workflowId: workflowState.workflowId,
        workflowState,
      };
    } catch (err: any) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        workflowState.cancellationStatus = {
          cancelled: true,
          reason: 'Repository diagnosis was cancelled by client disconnect.',
          cancelledAt: new Date().toISOString(),
          cancelledByAgent: workflowState.currentAgent,
        };
        workflowState.verificationStatus = 'cancelled';
        workflowState.currentStage = 'cancelled';
        workflowState.completedAt = new Date().toISOString();
        workflowState.errors.push({
          timestamp: workflowState.completedAt,
          agent: workflowState.currentAgent,
          stage: 'cancelled',
          code: 'WORKFLOW_CANCELLED',
          message: 'Repository diagnosis cancelled by client disconnect.',
          recoverable: false,
        });
        if (repo.userId) {
          try {
            db.saveWorkflowState(workflowState);
          } catch {
            // ignore
          }
        }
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
        workflowState.verificationStatus = 'failed';
        workflowState.currentStage = 'failed';
        workflowState.completedAt = new Date().toISOString();
        workflowState.errors.push({
          timestamp: workflowState.completedAt,
          agent: workflowState.currentAgent,
          stage: 'failed',
          code: 'WORKFLOW_ERROR',
          message: err?.message || 'Workflow error',
          recoverable: false,
        });
        if (repo.userId) {
          try {
            db.saveWorkflowState(workflowState);
          } catch {
            // ignore
          }
        }
        tracer.finishTrace(requestId, 'error', undefined, err?.message || 'Workflow error');
      }
      throw err;
    }
  }
}
