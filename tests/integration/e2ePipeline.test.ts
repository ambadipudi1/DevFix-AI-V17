import assert from 'assert';
import { StaticAnalyzerFallback } from '../../server/services/staticAnalyzer';
import { mcpServer } from '../../mcp-server/server';
import { tracer } from '../../server/observability/tracer';
import { ExecutionPolicy } from '../../server/security/executionPolicy';
import { evaluateCandidateReview } from '../../src/agents/reviewerAgent';

export async function runE2ePipelineTests() {
  console.log('  ▶ Running E2E Pipeline integration tests (Section 38)...');
  ExecutionPolicy.resetTestOverrides();

  const testCode = `numbers = [10, 20, 30]\n\nfor i in range(len(numbers) + 1):\n    print(numbers[i])`;
  const requestId = `test_e2e_${Date.now()}`;

  try {
    tracer.startTrace(requestId, 'integration_test_pipeline');

    // Step 1: Static Analyzer finds off-by-one error
    tracer.stepStart(requestId, 'Analyzer', 'Analyzer Agent');
    const analysis = StaticAnalyzerFallback.analyze('Python', testCode);
    tracer.stepEnd(requestId, 'Analyzer', 'success');

    assert.strictEqual(analysis.problems.length > 0, true, 'Analyzer must find problem');
    assert.strictEqual(analysis.correctedCode.includes('range(len(numbers))'), true, 'Fixer must correct range');

    const analysisResult = {
      status: analysis.status as any,
      summary: analysis.summary,
      errorTypes: analysis.errorTypes,
      problems: analysis.problems,
      recommendations: [analysis.learningTip],
    };

    // Step 2a: Default policy keeps host execution disabled
    if (!ExecutionPolicy.isHostExecutionEnabled()) {
      const blocked = await mcpServer.executeTool({
        tool: 'run_code',
        arguments: { language: 'Python', code: analysis.correctedCode },
      });
      assert.strictEqual(blocked.data?.attempted, false, 'Default policy must disable host execution');
      assert.strictEqual(blocked.data?.success, false);
      assert.strictEqual(blocked.data?.unavailable, true);

      const unverifiedReview = evaluateCandidateReview(
        testCode,
        analysisResult,
        { correctedCode: analysis.correctedCode, changes: analysis.changes, explanation: 'Static fix' },
        { attempted: false, success: false, unavailable: true, stdout: '', stderr: '', attempt: 1 }
      );
      assert.strictEqual(unverifiedReview.approved, false, 'Unverified execution must never be approved');
      assert.strictEqual(unverifiedReview.disposition, 'unverified');
    }

    // Step 2b: Tester executes via ExecutionPolicy mock adapter
    ExecutionPolicy.setMockCodeExecutionAdapter(async (_lang, code) => ({
      attempted: true,
      success: !code.includes('len(numbers) + 1'),
      stdout: '10\n20\n30',
      stderr: '',
      exitCode: 0,
      executionTime: 12,
    }));

    tracer.stepStart(requestId, 'Tester', 'Tester Agent');
    const execution = await mcpServer.executeTool({
      tool: 'run_code',
      arguments: {
        language: 'Python',
        code: analysis.correctedCode,
      },
    });
    tracer.stepEnd(requestId, 'Tester', 'success');

    assert.strictEqual(execution.success, true, 'Corrected code must pass under mock adapter');
    assert.strictEqual(execution.data?.stdout.includes('10\n20\n30'), true, 'Stdout must print 10, 20, 30');

    // Step 3a: Smoke-only execution MUST NOT approve or verify (Phase C3.1 C3-001)
    tracer.stepStart(requestId, 'Reviewer', 'Reviewer Agent');
    const smokeReview = evaluateCandidateReview(
      testCode,
      analysisResult,
      { correctedCode: analysis.correctedCode, changes: analysis.changes, explanation: 'Static fix' },
      {
        attempted: true,
        success: Boolean(execution.success && execution.data?.success),
        status: 'passed',
        verificationKind: 'smoke',
        stdout: execution.data?.stdout || '',
        stderr: '',
        exitCode: 0,
        attempt: 1,
        executionProvider: execution.data?.executionProvider || 'test_mock_adapter',
        trustedExecutionProvider: Boolean(execution.data?.trustedProvider),
      }
    );
    assert.strictEqual(smokeReview.approved, false, 'Smoke execution alone must never approve candidate');
    assert.strictEqual(smokeReview.disposition, 'insufficient_evidence');
    assert.strictEqual(smokeReview.verificationStatus, 'unverified');

    // Step 3b: Complete behavioral + regression + baseline + hash-bound evidence approves & verifies
    const { computeSha256 } = await import('../../src/agents/analysis/candidatePatchEngine');
    const defHash = computeSha256('e2e-boundary-assertion-v1');
    const verifiedReview = evaluateCandidateReview(
      testCode,
      analysisResult,
      { correctedCode: analysis.correctedCode, changes: analysis.changes, explanation: 'Static fix' },
      {
        attempted: true,
        success: true,
        status: 'passed',
        verificationKind: 'assertion',
        stdout: execution.data?.stdout || '',
        stderr: '',
        exitCode: 0,
        attempt: 1,
        workflowId: requestId,
        originalSourceHash: computeSha256(testCode),
        candidateSourceHash: computeSha256(analysis.correctedCode),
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
      { expectedWorkflowId: requestId }
    );
    tracer.stepEnd(requestId, 'Reviewer', 'success');

    assert.strictEqual(verifiedReview.approved, true, 'Reviewer must approve complete behavioral+regression evidence');
    assert.strictEqual(verifiedReview.disposition, 'approved');
    assert.strictEqual(verifiedReview.verificationStatus, 'verified');

    tracer.finishTrace(requestId, 'success');
  } finally {
    ExecutionPolicy.resetTestOverrides();
  }

  console.log('  ✔ E2E Pipeline integration tests passed.');
}
