import assert from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Database } from '../../server/database/db';
import { ExecutionPolicy } from '../../server/security/executionPolicy';
import { runDebugPipeline } from '../../server/services/debugPipeline';
import { runManagerAgent, runWorkflowOrchestrator } from '../../src/agents/managerAgent';
import { hashWorkflowSource } from '../../src/agents/workflowStateMachine';
import { WorkflowState } from '../../src/types';

export async function runWorkflowStateMachineTests(): Promise<void> {
  console.log('  ▶ Running Phase C1 Manager Agent & Shared Workflow State tests...');
  ExecutionPolicy.resetTestOverrides();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'devfix_c1_workflow_'));

  try {
    // 1. Agent execution order & shared state propagation across failed test -> Fixer feedback -> verified pass
    const executionOrder: string[] = [];
    const seenAnalyzerProblemsOnFixer: number[] = [];
    const seenFailureStderrOnRetry: string[] = [];
    const snapshots: WorkflowState[] = [];

    const bugCode = 'def add(a, b):\n    return a - b\n';
    const orderOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: bugCode,
      description: 'Addition subtracts instead of adding',
      testExecution: true,
      requestId: 'req_c1_order',
      userId: 'usr_c1_test',
      repositoryId: 'repo_c1_test',
      persistState: false,
      onStateChange: (s) => snapshots.push(s),
      specialists: {
        analyze: async (state) => {
          executionOrder.push('Analyzer');
          assert.strictEqual(state.currentAgent, 'Analyzer');
          assert.strictEqual(state.currentStage, 'analyze');
          assert.strictEqual(state.originalSourceHash, hashWorkflowSource(bugCode));
          return {
            status: 'error_found',
            summary: 'Operator bug: uses subtraction instead of addition.',
            errorTypes: ['Logical Error'],
            problems: [
              {
                title: 'Wrong arithmetic operator',
                description: 'Uses minus instead of plus on line 2.',
                severity: 'high',
                line: 2,
              },
            ],
            recommendations: ['Replace a - b with a + b'],
          };
        },
        fix: async (state, ctx) => {
          executionOrder.push(`Fixer_${state.attemptCount}`);
          seenAnalyzerProblemsOnFixer.push(ctx.analysis.problems.length);
          assert.ok(state.findings !== null, 'Shared state findings must be populated for Fixer');
          assert.ok(state.rootCause !== null, 'Shared state rootCause must be populated for Fixer');

          if (state.attemptCount === 1) {
            return {
              correctedCode: 'def add(a, b):\n    return a * b\n',
              changes: ['Tried multiplication candidate'],
              explanation: 'First candidate attempt.',
            };
          }

          seenFailureStderrOnRetry.push(ctx.previousTest?.stderr || '');
          assert.strictEqual(ctx.previousTest?.success, false, 'Fixer retry must receive prior failed TestResult');
          assert.strictEqual(ctx.previousReview?.approved, false, 'Fixer retry must receive prior rejected ReviewResult');
          return {
            correctedCode: 'def add(a, b):\n    return a + b\n',
            changes: ['Replaced minus with plus'],
            explanation: 'Fixed addition logic using failure feedback.',
          };
        },
        test: async (state, ctx) => {
          executionOrder.push(`Tester_${ctx.attempt}`);
          assert.strictEqual(state.candidateSourceHash, hashWorkflowSource(ctx.candidateCode));
          const defHash = hashWorkflowSource('add-behavioral-suite-v1');
          if (ctx.candidateCode.includes('a + b')) {
            return {
              attempted: true,
              success: true,
              unavailable: false,
              status: 'passed',
              verificationKind: 'assertion',
              stdout: 'assert add(2, 3) == 5 OK',
              stderr: '',
              exitCode: 0,
              executionTime: 10,
              attempt: ctx.attempt,
              workflowId: state.workflowId,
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
            };
          }
          return {
            attempted: true,
            success: false,
            unavailable: false,
            status: 'failed',
            verificationKind: 'assertion',
            stdout: '',
            stderr: 'AssertionError: expected 5, got 6',
            exitCode: 1,
            executionTime: 9,
            attempt: ctx.attempt,
            workflowId: state.workflowId,
            originalSourceHash: state.originalSourceHash,
            candidateSourceHash: state.candidateSourceHash,
            executionProvider: 'test_mock_adapter',
            trustedExecutionProvider: true,
          };
        },
        review: async (state, ctx) => {
          executionOrder.push(`Reviewer_${state.attemptCount}`);
          if (ctx.test.success) {
            return {
              approved: true,
              changeRequested: false,
              disposition: 'approved',
              verificationStatus: 'verified',
              summary: 'Verified add(a, b) passes test evidence.',
              remainingIssues: [],
              recommendations: [],
            };
          }
          return {
            approved: false,
            changeRequested: true,
            disposition: 'rejected',
            verificationStatus: 'failed',
            summary: 'Candidate failed assertion test.',
            remainingIssues: ['Returns product instead of sum'],
            recommendations: ['Use + operator'],
          };
        },
      },
    });

    assert.deepStrictEqual(
      executionOrder,
      ['Analyzer', 'Fixer_1', 'Tester_1', 'Reviewer_1', 'Fixer_2', 'Tester_2', 'Reviewer_2'],
      'Workflow must follow Manager -> Analyzer -> Fixer -> Tester -> Reviewer -> Fixer retry -> Tester -> Reviewer'
    );
    assert.deepStrictEqual(seenAnalyzerProblemsOnFixer, [1, 1]);
    assert.strictEqual(seenFailureStderrOnRetry[0], 'AssertionError: expected 5, got 6');

    const s1 = orderOut.state;
    assert.ok(s1.workflowId.startsWith('wf_'));
    assert.strictEqual(s1.requestId, 'req_c1_order');
    assert.strictEqual(s1.userId, 'usr_c1_test');
    assert.strictEqual(s1.repositoryId, 'repo_c1_test');
    assert.strictEqual(s1.programmingLanguage, 'Python');
    assert.strictEqual(s1.currentAgent, 'Manager');
    assert.strictEqual(s1.currentStage, 'completed');
    assert.strictEqual(s1.verificationStatus, 'verified');
    assert.strictEqual(s1.attemptCount, 2);
    assert.strictEqual(s1.maxAttempts, 3);
    assert.strictEqual(s1.candidatePatches.length, 2);
    assert.strictEqual(s1.testEvidence.length, 2);
    assert.strictEqual(s1.reviewDecision?.approved, true);
    assert.strictEqual(s1.cancellationStatus.cancelled, false);
    assert.ok(s1.startedAt && s1.completedAt);
    assert.ok(s1.executionLogs.some((l) => l.event === 'transition_to_fixer'));
    assert.ok(snapshots.length >= 6);

    // 2. Reviewer changeRequested triggers retry even when test execution returned exit 0 with unfixed defect
    let changeReqCycles = 0;
    const reviewReqOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: 'x = 1',
      testExecution: true,
      persistState: false,
      specialists: {
        analyze: async () => ({
          status: 'error_found',
          summary: 'Defect',
          errorTypes: ['Bug'],
          problems: [{ title: 'Bug', description: 'Fix x', severity: 'high', line: 1 }],
          recommendations: [],
        }),
        fix: async (state) => {
          changeReqCycles = state.attemptCount;
          return {
            correctedCode: state.attemptCount === 1 ? 'x = 1 # comment only' : 'x = 2',
            changes: [`Attempt ${state.attemptCount}`],
            explanation: `Attempt ${state.attemptCount}`,
          };
        },
        test: async (state, ctx) => {
          const defHash = hashWorkflowSource('x-assignment-suite-v1');
          return {
            attempted: true,
            success: true,
            unavailable: false,
            status: 'passed',
            verificationKind: 'assertion',
            stdout: 'ok',
            stderr: '',
            exitCode: 0,
            attempt: ctx.attempt,
            workflowId: state.workflowId,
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
          };
        },
        review: async (_state, ctx) => {
          if (ctx.fix.correctedCode.includes('x = 1')) {
            return {
              approved: false,
              changeRequested: true,
              disposition: 'rejected',
              verificationStatus: 'failed',
              summary: 'Comment-only change rejected; actual logic fix requested.',
              remainingIssues: ['x still equals 1'],
              recommendations: ['Assign x = 2'],
            };
          }
          return {
            approved: true,
            changeRequested: false,
            disposition: 'approved',
            verificationStatus: 'verified',
            summary: 'Approved after reviewer-requested revision.',
            remainingIssues: [],
            recommendations: [],
          };
        },
      },
    });
    assert.strictEqual(changeReqCycles, 2);
    assert.strictEqual(reviewReqOut.state.verificationStatus, 'verified');

    // 3. Retry limit enforcement (hard cap at 3 attempts even if higher maxAttempts requested)
    let fixCallsLimit = 0;
    const limitOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: 'broken()',
      testExecution: true,
      persistState: false,
      options: { maxAttempts: 10 }, // must clamp to 3
      specialists: {
        analyze: async () => ({
          status: 'error_found',
          summary: 'Fails',
          errorTypes: ['Runtime Error'],
          problems: [{ title: 'Broken call', description: 'Always fails', severity: 'high', line: 1 }],
          recommendations: [],
        }),
        fix: async (state) => {
          fixCallsLimit++;
          return {
            correctedCode: `attempt_${state.attemptCount}()`,
            changes: [`Edit ${state.attemptCount}`],
            explanation: `Candidate ${state.attemptCount}`,
          };
        },
        test: async (_state, ctx) => ({
          attempted: true,
          success: false,
          unavailable: false,
          status: 'failed',
          verificationKind: 'smoke',
          stdout: '',
          stderr: `Failed on attempt ${ctx.attempt}`,
          exitCode: 1,
          attempt: ctx.attempt,
        }),
      },
    });
    assert.strictEqual(limitOut.state.maxAttempts, 3, 'maxAttempts must be clamped to 3');
    assert.strictEqual(limitOut.state.attemptCount, 3, 'Workflow must stop after max 3 attempts');
    assert.strictEqual(fixCallsLimit, 3);
    assert.strictEqual(limitOut.state.candidatePatches.length, 3);
    assert.strictEqual(limitOut.state.testEvidence.length, 3);
    assert.strictEqual(limitOut.state.verificationStatus, 'failed');
    assert.strictEqual(limitOut.state.currentStage, 'completed');

    // 4. Candidate deduplication halts repeated identical candidate immediately without calling Tester again
    let testerCallsDedup = 0;
    const dedupOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: 'broken()',
      testExecution: true,
      persistState: false,
      specialists: {
        analyze: async () => ({
          status: 'error_found',
          summary: 'Broken',
          errorTypes: ['Runtime Error'],
          problems: [{ title: 'Broken', description: 'Needs fix', severity: 'high', line: 1 }],
          recommendations: [],
        }),
        fix: async () => ({
          correctedCode: 'same_candidate()',
          changes: ['Same edit'],
          explanation: 'Always emits identical code',
        }),
        test: async (_state, ctx) => {
          testerCallsDedup++;
          return {
            attempted: true,
            success: false,
            unavailable: false,
            status: 'failed',
            verificationKind: 'smoke',
            stdout: '',
            stderr: 'Still failing',
            exitCode: 1,
            attempt: ctx.attempt,
          };
        },
      },
    });
    assert.strictEqual(dedupOut.state.attemptCount, 2, 'Attempt 2 must detect duplicate candidate hash and stop');
    assert.strictEqual(testerCallsDedup, 1, 'Tester must NOT run again for duplicate candidate');
    assert.strictEqual(dedupOut.state.candidatePatches[1]?.deduplicated, true);
    assert.ok(dedupOut.state.errors.some((e) => e.code === 'DUPLICATE_CANDIDATE'));

    // 5. Cancellation & timeout support
    const abortCtrl = new AbortController();
    const cancelOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: 'x = 1',
      testExecution: true,
      signal: abortCtrl.signal,
      persistState: false,
      options: { throwOnAbort: false },
      specialists: {
        analyze: async () => {
          abortCtrl.abort();
          return {
            status: 'no_error',
            summary: 'ok',
            errorTypes: [],
            problems: [],
            recommendations: [],
          };
        },
      },
    });
    assert.strictEqual(cancelOut.state.cancellationStatus.cancelled, true);
    assert.strictEqual(cancelOut.state.verificationStatus, 'cancelled');
    assert.strictEqual(cancelOut.state.currentStage, 'cancelled');
    assert.ok(cancelOut.state.completedAt !== null);

    // Throwing cancellation propagates AbortError with workflowState attached
    const abortThrowCtrl = new AbortController();
    abortThrowCtrl.abort();
    await assert.rejects(
      () => runManagerAgent(null, 'Python', 'x = 1', undefined, true, undefined, 'req_abort', undefined, abortThrowCtrl.signal),
      (err: any) => err?.name === 'AbortError' && err?.workflowState?.cancellationStatus?.cancelled === true
    );

    // Timeout guard marks workflow failed with WORKFLOW_TIMEOUT
    const timeoutOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: 'x = 1',
      testExecution: true,
      persistState: false,
      options: { timeoutMs: 20, throwOnAbort: false },
      specialists: {
        analyze: async (_state, ctx) =>
          await new Promise((resolve, reject) => {
            ctx.signal.addEventListener('abort', () => {
              const e = new Error('Timed out');
              e.name = 'AbortError';
              reject(e);
            });
            setTimeout(
              () => resolve({ status: 'no_error', summary: 'slow', errorTypes: [], problems: [], recommendations: [] }),
              500
            );
          }),
      },
    });
    assert.strictEqual(timeoutOut.state.currentStage, 'failed');
    assert.strictEqual(timeoutOut.state.verificationStatus, 'failed');
    assert.ok(timeoutOut.state.errors.some((e) => e.code === 'WORKFLOW_TIMEOUT'));

    // 6. Missing verification evidence (default host execution disabled + optimistic reviewer cannot override)
    assert.strictEqual(ExecutionPolicy.isHostExecutionEnabled(), false, 'Default allowUnsafeHostExecution must remain false');
    assert.strictEqual(ExecutionPolicy.isSourceMutationEnabled(), false, 'Default enableSourceMutation must remain false');

    const unverifiedRes = await runDebugPipeline({
      code: 'for i in range(len(nums) + 1):\n    print(nums[i])',
      language: 'Python',
      testExecution: true,
      requestId: 'req_c1_unverified',
    });
    assert.strictEqual(unverifiedRes.verificationStatus, 'unverified');
    assert.strictEqual(unverifiedRes.review?.approved, false);
    assert.strictEqual(unverifiedRes.attempts, 1, 'Must not waste retries when host execution is unavailable');
    assert.ok(unverifiedRes.workflowState);
    assert.strictEqual(unverifiedRes.workflowState?.verificationStatus, 'unverified');
    assert.strictEqual(unverifiedRes.workflowState?.testEvidence[0]?.unavailable, true);

    // Optimistic custom Reviewer specialist cannot mark unverified execution as approved
    const optimisticOverrideOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: 'print("hello")',
      testExecution: false,
      persistState: false,
      specialists: {
        review: async () => ({
          approved: true,
          disposition: 'approved',
          verificationStatus: 'verified',
          summary: 'Optimistic review without tests',
          remainingIssues: [],
          recommendations: [],
        }),
      },
    });
    assert.strictEqual(optimisticOverrideOut.state.reviewDecision?.approved, false);
    assert.strictEqual(optimisticOverrideOut.state.verificationStatus, 'unverified');

    // 7. Cross-user isolation on WorkflowState storage
    const isoDbPath = path.join(tempDir, 'workflow_iso_db.json');
    const isoDb = new Database(isoDbPath);
    const wfUserA: WorkflowState = {
      ...orderOut.state,
      workflowId: 'wf_iso_user_a',
      userId: 'usr_iso_alpha',
      repositoryId: 'repo_iso_a',
    };
    const wfUserB: WorkflowState = {
      ...orderOut.state,
      workflowId: 'wf_iso_user_b',
      userId: 'usr_iso_beta',
      repositoryId: 'repo_iso_b',
    };

    isoDb.saveWorkflowState(wfUserA);
    isoDb.saveWorkflowState(wfUserB);

    assert.strictEqual(isoDb.getWorkflowStateById('wf_iso_user_a', 'usr_iso_beta'), undefined, 'User B must not access User A workflow');
    assert.ok(isoDb.getWorkflowStateById('wf_iso_user_a', 'usr_iso_alpha'), 'Owner User A must access own workflow');
    assert.strictEqual(isoDb.getWorkflowStates('usr_iso_beta').length, 1);
    assert.strictEqual(isoDb.getWorkflowStates('usr_iso_beta')[0].workflowId, 'wf_iso_user_b');
    assert.strictEqual(isoDb.getWorkflowStates(undefined).length, 0, 'Unauthenticated caller must see 0 workflows');
    assert.throws(
      () => isoDb.saveWorkflowState({ ...wfUserA, userId: 'usr_iso_beta' }),
      /Forbidden/,
      'Overwriting another user workflowId must be rejected'
    );
    assert.throws(
      () => isoDb.saveWorkflowState({ ...wfUserA, userId: undefined }),
      /owner userId/,
      'Anonymous workflow state must not persist to DB'
    );
  } finally {
    ExecutionPolicy.resetTestOverrides();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  console.log('  ✔ Phase C1 Manager Agent & Shared Workflow State tests passed.');
}
