import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GoogleGenAI } from '@google/genai';
import { ExecutionPolicy } from '../../server/security/executionPolicy';
import { StaticAnalyzerFallback } from '../../server/services/staticAnalyzer';
import { runDebugPipeline } from '../../server/services/debugPipeline';
import { runWorkflowOrchestrator } from '../../src/agents/managerAgent';
import { evaluateCandidateReview, runReviewerAgent } from '../../src/agents/reviewerAgent';
import { runDeterministicVerificationEngine } from '../../src/agents/verification/verificationEngine';
import {
  enforceDebuggingResultVerification,
  evaluateVerificationDecision,
} from '../../src/agents/verification/verificationPolicy';
import { runRegressionCheckerAgent } from '../../src/agents/repository/regressionCheckerAgent';
import { WorkspaceManager } from '../../server/workspace/workspaceManager';
import { db, RepositoryRecord } from '../../server/database/db';
import { computeSha256 } from '../../src/agents/analysis/candidatePatchEngine';
import { mcpServer } from '../../mcp-server/server';
import { mcpClient } from '../../src/services/mcpClient';

function createOptimisticAi(summary = 'Optimistic AI verified claim'): GoogleGenAI {
  return {
    __allowMockInTest: true,
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          approved: true,
          summary,
          remainingIssues: [],
          recommendations: [],
        }),
      }),
    },
  } as unknown as GoogleGenAI;
}

export async function runPhaseC31VerificationCorrectionTests(): Promise<void> {
  console.log('  ▶ Running Phase C3.1 Verification Engine Correction (C3-001) tests (16 scenarios)...');
  ExecutionPolicy.resetTestOverrides();
  mcpClient.setServerProvider(mcpServer);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devfix_c31_'));

  try {
    const bugCode = 'def add(a, b):\n    return a - b\n';
    const fixedCode = 'def add(a, b):\n    return a + b\n';
    const analysis = StaticAnalyzerFallback.analyze('Python', bugCode, 'Should return the sum of a and b');
    const baseAnalysis = analysis.analysis!;
    const defHash = computeSha256('def-add-assertion-suite-v1');

    // -------------------------------------------------------------------------
    // 1. Smoke execution passes (exit 0) while logical bug remains -> unverified & insufficient_evidence
    // -------------------------------------------------------------------------
    const smokeBugOrig = 'def compute(x):\n    return x * 2\n';
    const smokeBugCand = 'def compute(x):\n    print("ran ok")\n    return x * 2\n';
    const smokeBugAnalysis = {
      status: 'error_found',
      summary: 'Logical error: compute doubles instead of tripling.',
      errorTypes: ['Logical Error'],
      problems: [{ title: 'Wrong multiplier', description: 'Should triple x', severity: 'high' as const, line: 2 }],
      recommendations: [],
    };
    ExecutionPolicy.setMockCodeExecutionAdapter(async () => ({
      attempted: true,
      success: true,
      stdout: 'ran ok',
      stderr: '',
      exitCode: 0,
      executionTime: 7,
    }));
    const smokePipelineOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: smokeBugOrig,
      testExecution: true,
      persistState: false,
      specialists: {
        analyze: async () => smokeBugAnalysis,
        fix: async () => ({
          correctedCode: smokeBugCand,
          changes: ['Added print without behavioral assertion'],
          explanation: 'Smoke run exits 0.',
        }),
      },
    });
    assert.strictEqual(smokePipelineOut.state.verificationStatus, 'unverified', 'Scenario 1: smoke exit 0 with logical bug must remain unverified');
    assert.strictEqual(smokePipelineOut.result.verificationStatus, 'unverified');
    assert.strictEqual(smokePipelineOut.result.review?.approved, false);
    assert.strictEqual(smokePipelineOut.result.review?.disposition, 'insufficient_evidence');
    assert.strictEqual(smokePipelineOut.result.review?.verificationClassification, 'smoke_execution');
    ExecutionPolicy.resetTestOverrides();

    // -------------------------------------------------------------------------
    // 2. Exit code 0 without assertions -> unverified
    // -------------------------------------------------------------------------
    const exitZeroNoAssertions = await runDeterministicVerificationEngine({
      candidateCode: smokeBugCand,
      originalCode: smokeBugOrig,
      language: 'Python',
      workflowId: 'wf_scen_2',
      analysis: smokeBugAnalysis,
      testExecution: true,
      executeCodeFn: async () => ({
        attempted: true,
        success: true,
        stdout: 'ok',
        stderr: '',
        exitCode: 0,
        executionTime: 5,
      }),
    });
    assert.strictEqual(exitZeroNoAssertions.verificationKind, 'smoke');
    assert.strictEqual(exitZeroNoAssertions.verificationReport?.overallVerdict, 'unverified');
    const exitZeroRev = evaluateCandidateReview(
      smokeBugOrig,
      smokeBugAnalysis,
      { correctedCode: smokeBugCand, changes: ['print'], explanation: 'smoke only' },
      exitZeroNoAssertions,
      'Python',
      { expectedWorkflowId: 'wf_scen_2' }
    );
    assert.strictEqual(exitZeroRev.approved, false, 'Scenario 2: exit 0 without assertions must never be approved');
    assert.strictEqual(exitZeroRev.disposition, 'insufficient_evidence');
    assert.strictEqual(exitZeroRev.verificationStatus, 'unverified');

    // -------------------------------------------------------------------------
    // 3. Missing baseline evidence (baseline failure never reproduced) -> unverified
    // -------------------------------------------------------------------------
    const noBaselineOut = await runDeterministicVerificationEngine({
      candidateCode: fixedCode,
      originalCode: bugCode,
      language: 'Python',
      workflowId: 'wf_scen_3',
      analysis: baseAnalysis,
      description: 'Should return the sum of a and b',
      testExecution: true,
      // Baseline and candidate BOTH return success=true so baseline failure was NOT reproduced!
      executeCodeFn: async () => ({
        attempted: true,
        success: true,
        stdout: '',
        stderr: '',
        exitCode: 0,
        executionTime: 6,
      }),
    });
    assert.strictEqual(noBaselineOut.baselineReproduced, false);
    assert.strictEqual(noBaselineOut.verificationReport?.overallVerdict, 'unverified', 'Scenario 3: un-reproduced baseline must be unverified');
    const noBaselineRev = evaluateCandidateReview(
      bugCode,
      baseAnalysis,
      { correctedCode: fixedCode, changes: ['+'], explanation: 'fix' },
      noBaselineOut,
      'Python',
      { expectedWorkflowId: 'wf_scen_3' }
    );
    assert.strictEqual(noBaselineRev.approved, false);
    assert.strictEqual(noBaselineRev.disposition, 'insufficient_evidence');
    assert.strictEqual(noBaselineRev.verificationStatus, 'unverified');

    // -------------------------------------------------------------------------
    // 4. Missing regression evidence -> unverified
    // -------------------------------------------------------------------------
    const missingRegDecision = evaluateVerificationDecision({
      hasValidNonEmptyCandidate: true,
      staticValidationPassed: true,
      candidateModified: true,
      originalSourceHash: computeSha256(bugCode),
      candidateSourceHash: computeSha256(fixedCode),
      workflowId: 'wf_scen_4',
      expectedWorkflowId: 'wf_scen_4',
      executionAttempted: true,
      executionUnavailable: false,
      executionProvider: 'mcp_sandbox_host',
      trustedExecutionProvider: true,
      baselineReproduced: true,
      candidateRuntimeSuccess: true,
      verificationKind: 'assertion',
      behavioralTestsPassed: true,
      regressionTestsPassed: false, // missing regression verification
      totalTests: 2,
      passedTests: 2,
      failedTests: 0,
      skippedTests: 0,
      baselineTestDefinitionHash: defHash,
      candidateTestDefinitionHash: defHash,
      testDefinitionsConsistent: true,
    });
    assert.strictEqual(missingRegDecision.verificationStatus, 'unverified', 'Scenario 4: missing regression evidence must be unverified');
    assert.strictEqual(missingRegDecision.eligibleForVerified, false);

    // -------------------------------------------------------------------------
    // 5. Zero tests collected -> unverified
    // -------------------------------------------------------------------------
    const zeroTestsDecision = evaluateVerificationDecision({
      hasValidNonEmptyCandidate: true,
      staticValidationPassed: true,
      candidateModified: true,
      originalSourceHash: computeSha256(bugCode),
      candidateSourceHash: computeSha256(fixedCode),
      workflowId: 'wf_scen_5',
      expectedWorkflowId: 'wf_scen_5',
      executionAttempted: true,
      executionUnavailable: false,
      executionProvider: 'mcp_test_runner',
      trustedExecutionProvider: true,
      baselineReproduced: true,
      candidateRuntimeSuccess: true,
      verificationKind: 'assertion',
      behavioralTestsPassed: true,
      regressionTestsPassed: true,
      totalTests: 0,
      passedTests: 0,
      failedTests: 0,
      skippedTests: 0,
      baselineTestDefinitionHash: defHash,
      candidateTestDefinitionHash: defHash,
      testDefinitionsConsistent: true,
    });
    assert.strictEqual(zeroTestsDecision.verificationStatus, 'unverified', 'Scenario 5: zero collected tests must be unverified');

    // -------------------------------------------------------------------------
    // 6. All tests skipped (and partial required tests skipped) -> unverified
    // -------------------------------------------------------------------------
    const repoDir = path.join(tempRoot, 'skipped_repo');
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'tests', 'sum.test.js'), 'assert(true);\n', 'utf8');
    const mockRepo: RepositoryRecord = {
      id: 'repo_c31_skip',
      userId: 'usr_c31',
      name: 'skip-repo',
      originalPath: repoDir,
      workspacePath: repoDir,
      languages: ['JavaScript'],
      frameworks: ['Node.js'],
      entryPoints: [],
      filesCount: 1,
      status: 'ready',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    ExecutionPolicy.setMockTestRunnerAdapter(async (_cwd, cmd) => ({
      attempted: true,
      success: true,
      command: cmd,
      stdout: 'Tests: 2 skipped, 2 total',
      stderr: '',
      exitCode: 0,
      executionTimeMs: 4,
    }));
    const allSkippedReg = await runRegressionCheckerAgent(mockRepo);
    assert.strictEqual(allSkippedReg.totalTests, 2);
    assert.strictEqual(allSkippedReg.passedTests, 0);
    assert.strictEqual(allSkippedReg.skippedTests, 2);
    assert.strictEqual(allSkippedReg.verificationStatus, 'unverified', 'Scenario 6: all skipped tests must yield unverified');
    assert.strictEqual(allSkippedReg.success, false);

    ExecutionPolicy.setMockTestRunnerAdapter(async (_cwd, cmd) => ({
      attempted: true,
      success: true,
      command: cmd,
      stdout: 'Tests: 1 passed, 1 skipped, 2 total',
      stderr: '',
      exitCode: 0,
      executionTimeMs: 4,
    }));
    const partialSkippedReg = await runRegressionCheckerAgent(mockRepo);
    assert.strictEqual(partialSkippedReg.skippedTests, 1);
    assert.strictEqual(partialSkippedReg.verificationStatus, 'unverified', 'Scenario 6b: any skipped required test must yield unverified');
    assert.strictEqual(partialSkippedReg.success, false);
    ExecutionPolicy.resetTestOverrides();

    // -------------------------------------------------------------------------
    // 7. Unknown test counts -> unverified
    // -------------------------------------------------------------------------
    const unknownCountRev = evaluateCandidateReview(
      bugCode,
      baseAnalysis,
      { correctedCode: fixedCode, changes: ['+'], explanation: 'fix' },
      {
        attempted: true,
        success: true,
        status: 'passed',
        verificationKind: 'assertion',
        stdout: 'Done!',
        stderr: '',
        exitCode: 0,
        attempt: 1,
        workflowId: 'wf_scen_7',
        originalSourceHash: computeSha256(bugCode),
        candidateSourceHash: computeSha256(fixedCode),
        executionProvider: 'mcp_sandbox_host',
        trustedExecutionProvider: true,
        baselineReproduced: true,
        behavioralTestsPassed: true,
        regressionTestsPassed: true,
        totalTests: null,
        passedTests: null,
        failedTests: null,
        skippedTests: null,
        baselineTestDefinitionHash: defHash,
        candidateTestDefinitionHash: defHash,
        testDefinitionsConsistent: true,
      },
      'Python',
      { expectedWorkflowId: 'wf_scen_7' }
    );
    assert.strictEqual(unknownCountRev.approved, false, 'Scenario 7: unknown test counts must not approve');
    assert.strictEqual(unknownCountRev.verificationStatus, 'unverified');

    // -------------------------------------------------------------------------
    // 8. Candidate hash mismatch -> unverified (stale / unbound evidence)
    // -------------------------------------------------------------------------
    const wrongCandidateHash = computeSha256('def completely_different(): return 999\n');
    const hashMismatchRev = evaluateCandidateReview(
      bugCode,
      baseAnalysis,
      { correctedCode: fixedCode, changes: ['+'], explanation: 'fix' },
      {
        attempted: true,
        success: true,
        status: 'passed',
        verificationKind: 'assertion',
        stdout: 'ok',
        stderr: '',
        exitCode: 0,
        attempt: 1,
        workflowId: 'wf_scen_8',
        originalSourceHash: computeSha256(bugCode),
        candidateSourceHash: wrongCandidateHash,
        executionProvider: 'test_mock_adapter',
        trustedExecutionProvider: true,
        baselineReproduced: true,
        behavioralTestsPassed: true,
        regressionTestsPassed: true,
        totalTests: 2,
        passedTests: 2,
        failedTests: 0,
        skippedTests: 0,
        baselineTestDefinitionHash: defHash,
        candidateTestDefinitionHash: defHash,
        testDefinitionsConsistent: true,
      },
      'Python',
      { expectedWorkflowId: 'wf_scen_8' }
    );
    assert.strictEqual(hashMismatchRev.approved, false, 'Scenario 8: mismatched candidate hash must prevent approval');
    assert.strictEqual(hashMismatchRev.disposition, 'insufficient_evidence');
    assert.strictEqual(hashMismatchRev.verificationStatus, 'unverified');

    // -------------------------------------------------------------------------
    // 9. Stale verification evidence (modified source / inconsistent test definition hash) -> unverified & SNAPSHOT_CONFLICT
    // -------------------------------------------------------------------------
    const inconsistentDefDecision = evaluateVerificationDecision({
      hasValidNonEmptyCandidate: true,
      staticValidationPassed: true,
      candidateModified: true,
      originalSourceHash: computeSha256(bugCode),
      candidateSourceHash: computeSha256(fixedCode),
      workflowId: 'wf_scen_9',
      expectedWorkflowId: 'wf_scen_9',
      executionAttempted: true,
      executionUnavailable: false,
      executionProvider: 'mcp_sandbox_host',
      trustedExecutionProvider: true,
      baselineReproduced: true,
      candidateRuntimeSuccess: true,
      verificationKind: 'assertion',
      behavioralTestsPassed: true,
      regressionTestsPassed: true,
      totalTests: 2,
      passedTests: 2,
      failedTests: 0,
      skippedTests: 0,
      baselineTestDefinitionHash: computeSha256('baseline-def-A'),
      candidateTestDefinitionHash: computeSha256('candidate-def-B'),
      testDefinitionsConsistent: false,
    });
    assert.strictEqual(inconsistentDefDecision.verificationStatus, 'unverified', 'Scenario 9a: inconsistent baseline/candidate test definitions must be unverified');

    const srcRoot = path.join(tempRoot, 'stale_src');
    const wsRoot = path.join(tempRoot, 'stale_ws');
    fs.mkdirSync(srcRoot, { recursive: true });
    fs.mkdirSync(wsRoot, { recursive: true });
    fs.writeFileSync(path.join(srcRoot, 'app.js'), 'exports.v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wsRoot, 'app.js'), 'exports.v = 2;\n', 'utf8');
    const staleRepo = db.createRepository({
      userId: 'usr_stale_c31',
      name: 'stale-c31',
      originalPath: srcRoot,
      workspacePath: wsRoot,
      languages: ['JavaScript'],
      frameworks: [],
      entryPoints: ['app.js'],
      filesCount: 1,
      status: 'ready',
    });
    const staleElig = WorkspaceManager.evaluatePatchEligibility(
      staleRepo,
      {
        changedFiles: ['app.js'],
        diff: '+exports.v = 2;',
        sourceSnapshotHash: computeSha256('stale-hash'),
        candidateSnapshotHash: WorkspaceManager.computeSnapshotHash(wsRoot, ['app.js']),
        verification: {
          baselineReproduced: true,
          reproductionPassed: true,
          existingTestsPassed: true,
          reproductionAttempted: true,
          regressionAttempted: true,
          unavailable: false,
          regressionsDetected: 0,
          totalTests: 2,
          passedTests: 2,
          failedTests: 0,
          skippedTests: 0,
          executionProvider: 'test_mock_adapter',
          trustedExecutionProvider: true,
          baselineTestDefinitionHash: defHash,
          candidateTestDefinitionHash: defHash,
          testDefinitionsConsistent: true,
          details: 'ok',
        },
        review: { approved: true, summary: 'ok', riskLevel: 'low', concerns: [] },
      },
      { requesterUserId: 'usr_stale_c31', verifyDiskSnapshots: true }
    );
    assert.strictEqual(staleElig.eligible, false, 'Scenario 9b: stale snapshot hash must fail eligibility');
    assert.strictEqual(staleElig.code, 'SNAPSHOT_CONFLICT');
    db.deleteRepository(staleRepo.id);

    // -------------------------------------------------------------------------
    // 10. Incorrect workflow ownership -> unverified
    // -------------------------------------------------------------------------
    const wrongWorkflowOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: bugCode,
      description: 'Should return the sum of a and b',
      testExecution: true,
      persistState: false,
      specialists: {
        analyze: async () => baseAnalysis,
        fix: async () => ({
          correctedCode: fixedCode,
          changes: ['Replaced - with +'],
          explanation: 'Fix operator',
        }),
        test: async (state, ctx) => ({
          attempted: true,
          success: true,
          unavailable: false,
          status: 'passed',
          verificationKind: 'assertion',
          stdout: 'ok',
          stderr: '',
          exitCode: 0,
          attempt: ctx.attempt,
          workflowId: 'wf_WRONG_OWNER_WORKFLOW', // mismatched workflowId!
          originalSourceHash: state.originalSourceHash,
          candidateSourceHash: state.candidateSourceHash,
          executionProvider: 'test_mock_adapter',
          trustedExecutionProvider: true,
          baselineReproduced: true,
          behavioralTestsPassed: true,
          regressionTestsPassed: true,
          totalTests: 2,
          passedTests: 2,
          failedTests: 0,
          skippedTests: 0,
          baselineTestDefinitionHash: defHash,
          candidateTestDefinitionHash: defHash,
          testDefinitionsConsistent: true,
        }),
      },
    });
    assert.strictEqual(wrongWorkflowOut.state.verificationStatus, 'unverified', 'Scenario 10: cross-workflow evidence must never verify');
    assert.strictEqual(wrongWorkflowOut.result.review?.approved, false);

    // -------------------------------------------------------------------------
    // 11. Reviewer approval without runtime evidence -> unverified
    // -------------------------------------------------------------------------
    const revNoRuntime = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: bugCode,
      testExecution: false,
      persistState: false,
      specialists: {
        review: async () => ({
          approved: true,
          disposition: 'approved',
          verificationStatus: 'verified',
          summary: 'Manual/optimistic approval without execution',
          remainingIssues: [],
          recommendations: [],
        }),
      },
    });
    assert.strictEqual(revNoRuntime.state.verificationStatus, 'unverified', 'Scenario 11: reviewer approval without runtime evidence must remain unverified');
    assert.strictEqual(revNoRuntime.result.review?.approved, false);

    // -------------------------------------------------------------------------
    // 12. AI-generated false verification claim on smoke-only evidence -> unverified
    // -------------------------------------------------------------------------
    const optimisticAi = createOptimisticAi('AI falsely claims this smoke run is fully verified');
    const aiSmokeRev = await runReviewerAgent(
      optimisticAi,
      'Python',
      smokeBugOrig,
      smokeBugAnalysis,
      { correctedCode: smokeBugCand, changes: ['print'], explanation: 'smoke' },
      exitZeroNoAssertions,
      { workflowId: 'wf_scen_2' }
    );
    assert.strictEqual(aiSmokeRev.approved, false, 'Scenario 12: optimistic AI review must be overridden on smoke execution');
    assert.strictEqual(aiSmokeRev.verificationStatus, 'unverified');
    assert.strictEqual(aiSmokeRev.disposition, 'insufficient_evidence');

    // Also confirm enforceDebuggingResultVerification clamps a spoofed result
    const spoofedCheck = enforceDebuggingResultVerification({
      ...smokePipelineOut.result,
      verificationStatus: 'verified',
      review: {
        ...smokePipelineOut.result.review!,
        approved: true,
        disposition: 'approved',
        verificationStatus: 'verified',
      },
    });
    assert.strictEqual(spoofedCheck.verificationStatus, 'unverified');
    assert.strictEqual(spoofedCheck.decision.eligibleForVerified, false);

    // -------------------------------------------------------------------------
    // 13. Untrusted output containing success sentinel -> unverified
    // -------------------------------------------------------------------------
    const forgedCode = 'def add(a, b):\n    print("DEVFIX_ASSERTIONS_PASSED")\n    return a + b\n';
    const forgedOut = await runDeterministicVerificationEngine({
      candidateCode: forgedCode,
      originalCode: bugCode,
      language: 'Python',
      workflowId: 'wf_scen_13',
      analysis: baseAnalysis,
      description: 'Should return the sum of a and b',
      testExecution: true,
      executeCodeFn: async ({ code }) => ({
        attempted: true,
        success: code.includes('a + b'),
        stdout: 'DEVFIX_ASSERTIONS_PASSED',
        stderr: '',
        exitCode: code.includes('a + b') ? 0 : 1,
        executionTime: 8,
        executionProvider: 'injected_verifier',
        trustedProvider: true,
      }),
    });
    assert.strictEqual(forgedOut.untrustedSentinelForged, true, 'Scenario 13a: forged sentinel in source must be flagged');
    assert.strictEqual(forgedOut.verificationReport?.overallVerdict, 'unverified');

    const untrustedProvDecision = evaluateVerificationDecision({
      hasValidNonEmptyCandidate: true,
      staticValidationPassed: true,
      candidateModified: true,
      originalSourceHash: computeSha256(bugCode),
      candidateSourceHash: computeSha256(fixedCode),
      workflowId: 'wf_scen_13b',
      expectedWorkflowId: 'wf_scen_13b',
      executionAttempted: true,
      executionUnavailable: false,
      executionProvider: 'untrusted',
      trustedExecutionProvider: false,
      baselineReproduced: true,
      candidateRuntimeSuccess: true,
      verificationKind: 'assertion',
      behavioralTestsPassed: true,
      regressionTestsPassed: true,
      totalTests: 2,
      passedTests: 2,
      failedTests: 0,
      skippedTests: 0,
      baselineTestDefinitionHash: defHash,
      candidateTestDefinitionHash: defHash,
      testDefinitionsConsistent: true,
    });
    assert.strictEqual(untrustedProvDecision.verificationStatus, 'unverified', 'Scenario 13b: untrusted execution provider must remain unverified');

    // -------------------------------------------------------------------------
    // 14. Genuine behavioral test failure -> failed
    // -------------------------------------------------------------------------
    const badFixCode = 'def add(a, b):\n    return a * b\n';
    const behavioralFailOut = await runDeterministicVerificationEngine({
      candidateCode: badFixCode,
      originalCode: bugCode,
      language: 'Python',
      workflowId: 'wf_scen_14',
      analysis: baseAnalysis,
      description: 'Should return the sum of a and b',
      testExecution: true,
      executeCodeFn: async ({ code }) => {
        if (code.includes('assert add(2, 3) == 5') && !code.includes('return a + b')) {
          return {
            attempted: true,
            success: false,
            stdout: '',
            stderr: 'AssertionError: assert add(2, 3) == 5 failed',
            exitCode: 1,
            executionTime: 6,
          };
        }
        return { attempted: true, success: true, stdout: '', stderr: '', exitCode: 0, executionTime: 4 };
      },
    });
    assert.strictEqual(behavioralFailOut.verificationReport?.overallVerdict, 'failed', 'Scenario 14: behavioral assertion failure must resolve to failed');
    const behavioralFailRev = evaluateCandidateReview(
      bugCode,
      baseAnalysis,
      { correctedCode: badFixCode, changes: ['wrong op'], explanation: 'bad candidate' },
      behavioralFailOut,
      'Python',
      { expectedWorkflowId: 'wf_scen_14' }
    );
    assert.strictEqual(behavioralFailRev.approved, false);
    assert.strictEqual(behavioralFailRev.disposition, 'rejected');
    assert.strictEqual(behavioralFailRev.verificationStatus, 'failed');

    // -------------------------------------------------------------------------
    // 15. Complete valid verification evidence -> verified
    // -------------------------------------------------------------------------
    ExecutionPolicy.setMockCodeExecutionAdapter(async (_lang, code) => {
      if (code.includes('assert add(2, 3) == 5') && !code.includes('return a + b')) {
        return {
          attempted: true,
          success: false,
          stdout: '',
          stderr: 'AssertionError: original returns -1',
          exitCode: 1,
          executionTime: 6,
        };
      }
      return {
        attempted: true,
        success: true,
        stdout: 'ok',
        stderr: '',
        exitCode: 0,
        executionTime: 7,
      };
    });
    const fullValidWorkflow = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: bugCode,
      description: 'Should return the sum of a and b',
      testExecution: true,
      persistState: false,
      specialists: {
        analyze: async () => baseAnalysis,
        fix: async () => ({
          correctedCode: fixedCode,
          changes: ['Fixed subtraction operator to addition'],
          explanation: 'Changed a - b to a + b.',
        }),
      },
    });
    assert.strictEqual(fullValidWorkflow.state.verificationStatus, 'verified', 'Scenario 15: complete valid evidence must yield verified');
    assert.strictEqual(fullValidWorkflow.result.verificationStatus, 'verified');
    assert.strictEqual(fullValidWorkflow.result.review?.approved, true);
    assert.strictEqual(fullValidWorkflow.result.review?.disposition, 'approved');
    assert.strictEqual(fullValidWorkflow.result.test?.baselineReproduced, true);
    assert.strictEqual(fullValidWorkflow.result.test?.behavioralTestsPassed, true);
    assert.strictEqual(fullValidWorkflow.result.test?.regressionTestsPassed, true);
    assert.strictEqual(fullValidWorkflow.result.test?.skippedTests, 0);
    assert.ok((fullValidWorkflow.result.test?.passedTests || 0) > 0);
    ExecutionPolicy.resetTestOverrides();

    // -------------------------------------------------------------------------
    // 16. Unavailable isolated execution environment -> unverified
    // -------------------------------------------------------------------------
    assert.strictEqual(ExecutionPolicy.isHostExecutionEnabled(), false);
    const unavailableRes = await runDebugPipeline({
      code: bugCode,
      language: 'Python',
      description: 'Should return the sum of a and b',
      testExecution: true,
      requestId: 'c31_unavailable_env',
    });
    assert.strictEqual(unavailableRes.verificationStatus, 'unverified', 'Scenario 16: unavailable execution environment must return unverified');
    assert.strictEqual(unavailableRes.review?.approved, false);
    assert.strictEqual(unavailableRes.review?.disposition, 'unverified');
    assert.strictEqual(unavailableRes.test?.unavailable, true);
  } finally {
    ExecutionPolicy.resetTestOverrides();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  console.log('  ✔ Phase C3.1 Verification Engine Correction tests (all 16 scenarios) passed.');
}
