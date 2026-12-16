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
import { runTesterAgent } from '../../src/agents/testerAgent';
import { runRegressionCheckerAgent } from '../../src/agents/repository/regressionCheckerAgent';
import {
  discoverRepositoryTests,
  extractInlineAssertions,
} from '../../src/agents/verification/testDiscovery';
import { generateRegressionAndEdgeTests } from '../../src/agents/verification/testGenerator';
import { validateCandidateStatically } from '../../src/agents/verification/staticCandidateValidator';
import { runDeterministicVerificationEngine } from '../../src/agents/verification/verificationEngine';
import { analyzePythonWithAst } from '../../src/agents/analysis/pythonAstAnalyzer';
import { computeSha256 } from '../../src/agents/analysis/candidatePatchEngine';
import { RepositoryRecord } from '../../server/database/db';
import { mcpServer } from '../../mcp-server/server';
import { mcpClient } from '../../src/services/mcpClient';

function createOptimisticMockAi(): GoogleGenAI {
  return {
    __allowMockInTest: true,
    models: {
      generateContent: async () => ({
        text: JSON.stringify({
          approved: true,
          summary: 'Looks great!',
          remainingIssues: [],
          recommendations: [],
        }),
      }),
    },
  } as unknown as GoogleGenAI;
}

export async function runPhaseC3VerificationEngineTests(): Promise<void> {
  console.log('  ▶ Running Phase C3 Verification Engine, Test Discovery, Generators & Independent Reviewer tests...');
  ExecutionPolicy.resetTestOverrides();
  mcpClient.setServerProvider(mcpServer);

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'devfix_c3_verify_'));

  try {
    // =========================================================================
    // 1. Automatic Test Discovery (pytest, unittest, vitest, custom_script, inline)
    // =========================================================================
    const pyTestRepo = path.join(tempRoot, 'py_repo');
    fs.mkdirSync(path.join(pyTestRepo, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(pyTestRepo, '.venv', 'tests'), { recursive: true });
    fs.writeFileSync(path.join(pyTestRepo, 'pytest.ini'), '[pytest]\n', 'utf8');
    fs.writeFileSync(
      path.join(pyTestRepo, 'tests', 'test_sort.py'),
      'import pytest\ndef test_order():\n    assert [1, 2] == [1, 2]\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(pyTestRepo, '.venv', 'tests', 'test_ignored.py'),
      'def test_should_be_ignored(): pass\n',
      'utf8'
    );

    const pyDisc = discoverRepositoryTests(pyTestRepo);
    assert.strictEqual(pyDisc.mode, 'repository');
    assert.ok(pyDisc.detectedFrameworks.includes('pytest'));
    assert.strictEqual(pyDisc.recommendedCommand, 'pytest');
    assert.strictEqual(pyDisc.discoveredFiles.length, 1);
    assert.strictEqual(pyDisc.discoveredFiles[0].filePath, 'tests/test_sort.py');

    const vitestRepo = path.join(tempRoot, 'vitest_repo');
    fs.mkdirSync(path.join(vitestRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(vitestRepo, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(
      path.join(vitestRepo, 'package.json'),
      JSON.stringify({ name: 'demo', devDependencies: { vitest: '^2.0.0' }, scripts: { test: 'vitest run' } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(vitestRepo, 'src', 'sum.test.ts'),
      "import { describe, it, expect } from 'vitest';\nexpect(1+1).toBe(2);\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(vitestRepo, 'node_modules', 'pkg', 'ignored.test.js'),
      'assert(true);\n',
      'utf8'
    );

    const vitestDisc = discoverRepositoryTests(vitestRepo);
    assert.ok(vitestDisc.detectedFrameworks.includes('vitest'));
    assert.strictEqual(vitestDisc.recommendedCommand, 'npm test');
    assert.strictEqual(vitestDisc.discoveredFiles.length, 1);
    assert.strictEqual(vitestDisc.discoveredFiles[0].filePath, 'src/sum.test.ts');

    const customNodeRepo = path.join(tempRoot, 'custom_node_repo');
    fs.mkdirSync(path.join(customNodeRepo, 'tests'), { recursive: true });
    fs.writeFileSync(
      path.join(customNodeRepo, 'tests', 'custom_suite.test.js'),
      "const assert = require('assert');\nassert.strictEqual(2 + 2, 4);\n",
      'utf8'
    );
    const customDisc = discoverRepositoryTests(customNodeRepo);
    assert.ok(customDisc.detectedFrameworks.includes('custom_script'));
    assert.strictEqual(customDisc.recommendedCommand, 'node tests/custom_suite.test.js');

    const pyInline = extractInlineAssertions('def f(x): return x + 1\nassert f(1) == 2\n', 'Python');
    assert.strictEqual(pyInline.length, 1);
    assert.ok(pyInline[0].includes('assert f(1) == 2'));

    // =========================================================================
    // 2 & 3. Regression & Edge-Case Test Generation
    // =========================================================================
    const bubbleOriginal = [
      'def bubble_sort(arr):',
      '    n = len(arr)',
      '    for i in range(n):',
      '        for j in range(n - i):',
      '            if arr[j] > arr[j + 1]:',
      '                arr[j], arr[j + 1] = arr[j + 1], arr[j]',
      '    return arr',
    ].join('\n');
    const bubbleScan = StaticAnalyzerFallback.analyze('Python', bubbleOriginal);
    const bubbleTests = generateRegressionAndEdgeTests({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: bubbleScan.correctedCode,
      analysis: bubbleScan.analysis,
    });
    assert.strictEqual(bubbleTests.targetFunction, 'bubble_sort');
    assert.ok(bubbleTests.regressionTests.some((t) => t.id === 'reg_index_sort_order'));
    assert.ok(bubbleTests.edgeCaseTests.some((t) => t.id === 'edge_empty_collection'));
    assert.ok(bubbleTests.edgeCaseTests.some((t) => t.id === 'edge_single_element'));
    assert.ok(bubbleTests.edgeCaseTests.some((t) => t.id === 'edge_duplicate_elements'));
    assert.ok(bubbleTests.runnableScript.includes('assert bubble_sort([3, 1, 2]) == [1, 2, 3]'));
    assert.ok(bubbleTests.runnableScript.includes('assert bubble_sort([]) == []'));

    const mutableOrig = 'def add_tag(tag, tags=[]):\n    tags.append(tag)\n    return tags\n';
    const mutableScan = StaticAnalyzerFallback.analyze('Python', mutableOrig);
    const mutableTests = generateRegressionAndEdgeTests({
      language: 'Python',
      originalCode: mutableOrig,
      candidateCode: mutableScan.correctedCode,
      analysis: mutableScan.analysis,
    });
    assert.ok(mutableTests.regressionTests.some((t) => t.id === 'reg_mutable_default_isolation'));
    assert.ok(mutableTests.runnableScript.includes('is not _r2'));

    const addOrig = 'def add(a, b):\n    return a - b\n';
    const addScan = StaticAnalyzerFallback.analyze('Python', addOrig, 'Should return the sum of a and b');
    const addTests = generateRegressionAndEdgeTests({
      language: 'Python',
      originalCode: addOrig,
      candidateCode: addScan.correctedCode,
      analysis: addScan.analysis,
      description: 'Should return the sum of a and b',
    });
    assert.ok(addTests.runnableScript.includes('assert add(2, 3) == 5'));

    // =========================================================================
    // 4. Static Candidate Validator Checks (syntax, unresolved defects, typos, suppression, signature)
    // =========================================================================
    const validBubbleStatic = validateCandidateStatically({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: bubbleScan.correctedCode,
      analysis: bubbleScan.analysis,
    });
    assert.strictEqual(validBubbleStatic.passed, true, validBubbleStatic.summary);
    assert.ok(validBubbleStatic.resolvedFindingIds.length >= 1);
    assert.strictEqual(validBubbleStatic.newlyIntroducedFindingsCount, 0);

    // Syntax error regression rejected
    const syntaxBrokenStatic = validateCandidateStatically({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: 'def bubble_sort(arr)\n    return arr\n',
      analysis: bubbleScan.analysis,
    });
    assert.strictEqual(syntaxBrokenStatic.passed, false);
    assert.strictEqual(syntaxBrokenStatic.syntaxValid, false);
    assert.strictEqual(
      syntaxBrokenStatic.checks.find((c) => c.id === 'syntax_validity')?.passed,
      false
    );

    // Newly introduced typo NameError rejected
    const newTypoStatic = validateCandidateStatically({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: bubbleScan.correctedCode.replace('return arr', 'return arrr'),
      analysis: bubbleScan.analysis,
    });
    assert.strictEqual(newTypoStatic.passed, false);
    assert.ok(newTypoStatic.newlyIntroducedFindingsCount >= 1);
    assert.strictEqual(
      newTypoStatic.checks.find((c) => c.id === 'no_regressions_introduced')?.passed,
      false
    );

    // Silent except suppression rejected
    const silentSuppressStatic = validateCandidateStatically({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: 'def bubble_sort(arr):\n    try:\n        return arr\n    except Exception:\n        pass\n',
      analysis: bubbleScan.analysis,
    });
    assert.strictEqual(silentSuppressStatic.passed, false);
    assert.strictEqual(
      silentSuppressStatic.checks.find((c) => c.id === 'no_silent_suppression')?.passed,
      false
    );

    // Missing function signature rejected
    const removedFnStatic = validateCandidateStatically({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: 'def helper_other():\n    return []\n',
      analysis: bubbleScan.analysis,
    });
    assert.strictEqual(removedFnStatic.passed, false);
    assert.strictEqual(
      removedFnStatic.checks.find((c) => c.id === 'api_signature_preserved')?.passed,
      false
    );

    // Duplicate prior candidate hash rejected
    const dupHashStatic = validateCandidateStatically({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: bubbleScan.correctedCode,
      analysis: bubbleScan.analysis,
      priorAttemptHashes: [computeSha256(bubbleScan.correctedCode)],
    });
    assert.strictEqual(dupHashStatic.passed, false);
    assert.strictEqual(
      dupHashStatic.checks.find((c) => c.id === 'not_duplicate')?.passed,
      false
    );

    // Unresolved repairable IndexError rejected
    const unresolvedStatic = validateCandidateStatically({
      language: 'Python',
      originalCode: bubbleOriginal,
      candidateCode: bubbleOriginal.replace('def bubble_sort', '# comment\ndef bubble_sort'),
      analysis: bubbleScan.analysis,
    });
    assert.strictEqual(unresolvedStatic.passed, false);
    assert.strictEqual(
      unresolvedStatic.checks.find((c) => c.id === 'defect_resolution')?.passed,
      false
    );

    // =========================================================================
    // 5. Deterministic Verification Engine (default blocked vs assertion pass vs assertion fail)
    // =========================================================================
    assert.strictEqual(ExecutionPolicy.isHostExecutionEnabled(), false);
    const blockedVerify = await runTesterAgent(
      bubbleScan.correctedCode,
      'Python',
      1,
      undefined,
      { requestId: 'c3_blocked' },
      { originalCode: bubbleOriginal, analysis: bubbleScan.analysis }
    );
    assert.strictEqual(blockedVerify.unavailable, true);
    assert.strictEqual(blockedVerify.attempted, false);
    assert.strictEqual(blockedVerify.staticValidation?.passed, true);
    assert.strictEqual(blockedVerify.verificationReport?.overallVerdict, 'unverified');
    assert.ok((blockedVerify.generatedTests?.regressionTests.length || 0) >= 1);

    // Assertion harness verified via injected mock runner
    const verifiedEngineOut = await runDeterministicVerificationEngine({
      candidateCode: bubbleScan.correctedCode,
      originalCode: bubbleOriginal,
      language: 'Python',
      attempt: 1,
      analysis: bubbleScan.analysis,
      testExecution: true,
      executeCodeFn: async ({ code }) => ({
        attempted: true,
        success: !code.includes('for j in range(n - i):'),
        stdout: code.includes('DEVFIX_ASSERTIONS_PASSED') ? 'DEVFIX_ASSERTIONS_PASSED' : '',
        stderr: '',
        exitCode: 0,
        executionTime: 12,
      }),
    });
    assert.strictEqual(verifiedEngineOut.success, true);
    assert.strictEqual(verifiedEngineOut.verificationKind, 'assertion');
    assert.strictEqual(verifiedEngineOut.verificationReport?.overallVerdict, 'verified');
    assert.strictEqual(verifiedEngineOut.verificationReport?.runtimeExecution.assertionSuiteExecuted, true);
    assert.strictEqual(verifiedEngineOut.verificationReport?.runtimeExecution.assertionSuitePassed, true);

    // Failing generated assertion harness is caught cleanly
    const failedAssertOut = await runDeterministicVerificationEngine({
      candidateCode: addOrig, // still returns a - b instead of a + b
      originalCode: addOrig,
      language: 'Python',
      attempt: 1,
      analysis: addScan.analysis,
      description: 'Should return the sum of a and b',
      testExecution: true,
      executeCodeFn: async ({ code }) => {
        if (code.includes('assert add(2, 3) == 5') && code.includes('return a - b')) {
          return {
            attempted: true,
            success: false,
            stdout: '',
            stderr: 'AssertionError: assert add(2, 3) == 5 failed (got -1)',
            exitCode: 1,
            executionTime: 8,
          };
        }
        return { attempted: true, success: true, stdout: '', stderr: '', exitCode: 0, executionTime: 5 };
      },
    });
    assert.strictEqual(failedAssertOut.success, false);
    assert.strictEqual(failedAssertOut.verificationKind, 'assertion');
    assert.ok(failedAssertOut.stderr.includes('AssertionError'));
    assert.strictEqual(failedAssertOut.verificationReport?.overallVerdict, 'failed');

    // =========================================================================
    // 6. Independent Reviewer Agent (Audit Checklist, Risk Level, Gate Invariants)
    // =========================================================================
    const approvedRev = evaluateCandidateReview(
      bubbleOriginal,
      bubbleScan.analysis!,
      { correctedCode: bubbleScan.correctedCode, changes: bubbleScan.changes, explanation: 'AST repair' },
      verifiedEngineOut,
      'Python'
    );
    assert.strictEqual(approvedRev.approved, true);
    assert.strictEqual(approvedRev.riskLevel, 'low');
    assert.ok((approvedRev.diffSummary?.addedLines || 0) >= 1);
    assert.ok(approvedRev.auditChecklist?.some((c) => c.id === 'static_validation' && c.status === 'pass'));
    assert.ok(approvedRev.auditChecklist?.some((c) => c.id === 'test_coverage' && c.status === 'pass'));

    // Rejects broken static validation even if LLM tries to approve optimistically
    const optimisticAi = createOptimisticMockAi();
    const rejectedStaticRev = await runReviewerAgent(
      optimisticAi,
      'Python',
      bubbleOriginal,
      bubbleScan.analysis!,
      { correctedCode: 'def bubble_sort(arr)\n    return arr\n', changes: ['Broken syntax'], explanation: 'Oops' },
      await runDeterministicVerificationEngine({
        candidateCode: 'def bubble_sort(arr)\n    return arr\n',
        originalCode: bubbleOriginal,
        language: 'Python',
        analysis: bubbleScan.analysis,
        testExecution: false,
      })
    );
    assert.strictEqual(rejectedStaticRev.approved, false);
    assert.strictEqual(rejectedStaticRev.disposition, 'rejected');
    assert.strictEqual(rejectedStaticRev.changeRequested, true);
    assert.strictEqual(rejectedStaticRev.riskLevel, 'high');

    // Unverified host-disabled run cannot be bypassed by optimistic AI
    const unverifiedAiRev = await runReviewerAgent(
      optimisticAi,
      'Python',
      bubbleOriginal,
      bubbleScan.analysis!,
      { correctedCode: bubbleScan.correctedCode, changes: bubbleScan.changes, explanation: 'AST repair' },
      blockedVerify
    );
    assert.strictEqual(unverifiedAiRev.approved, false);
    assert.strictEqual(unverifiedAiRev.disposition, 'unverified');
    assert.strictEqual(unverifiedAiRev.riskLevel, 'medium');

    // =========================================================================
    // 7. Evidence-Based Retry Loop via Workflow State Machine (Static fail + Assertion fail)
    // =========================================================================
    // 7A: Broken syntax candidate triggers static failure retry -> Cycle 2 valid patch
    const staticRetryOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: bubbleOriginal,
      testExecution: false,
      persistState: false,
      specialists: {
        fix: async (state) => {
          if (state.attemptCount === 1) {
            return {
              correctedCode: 'def bubble_sort(arr):\n    return arrr\n',
              changes: ['Bad typo patch'],
              explanation: 'Attempt 1',
            };
          }
          // Verify attempt 2 received static validation failure details on previousTest!
          const prevStatic = state.testEvidence[0]?.verificationReport?.staticValidation;
          assert.strictEqual(prevStatic?.passed, false);
          return {
            correctedCode: bubbleScan.correctedCode,
            changes: bubbleScan.changes,
            explanation: 'Attempt 2 repaired cleanly',
          };
        },
      },
    });
    assert.strictEqual(staticRetryOut.state.attemptCount, 2, 'Static validation failure must trigger retry cycle 2');
    assert.strictEqual(staticRetryOut.result.verificationReport?.staticValidation.passed, true);
    assert.strictEqual(staticRetryOut.state.verificationStatus, 'unverified'); // static-only mode skips runtime

    // 7B: End-to-end assertion failure -> Fixer retry -> Assertion Verified via ExecutionPolicy mock adapter
    ExecutionPolicy.setMockCodeExecutionAdapter(async (_lang, code) => {
      if (code.includes('assert add(2, 3) == 5') && !code.includes('return a + b')) {
        return {
          attempted: true,
          success: false,
          stdout: '',
          stderr: 'AssertionError: add(2, 3) returned product instead of 5',
          exitCode: 1,
          executionTime: 10,
        };
      }
      return {
        attempted: true,
        success: true,
        stdout: 'DEVFIX_ASSERTIONS_PASSED',
        stderr: '',
        exitCode: 0,
        executionTime: 11,
      };
    });

    const assertionRetryOut = await runWorkflowOrchestrator({
      ai: null,
      language: 'Python',
      code: addOrig,
      description: 'Should return the sum of a and b',
      testExecution: true,
      persistState: false,
      specialists: {
        fix: async (state, ctx) => {
          if (state.attemptCount === 1) {
            return {
              correctedCode: 'def add(a, b):\n    return a * b\n',
              changes: ['Wrong operator guess'],
              explanation: 'Attempt 1',
            };
          }
          assert.ok(ctx.previousTest?.stderr.includes('AssertionError'));
          return {
            correctedCode: 'def add(a, b):\n    return a + b\n',
            changes: ['Fixed operator to +'],
            explanation: 'Attempt 2 fixed addition',
          };
        },
      },
    });
    assert.strictEqual(assertionRetryOut.state.attemptCount, 2);
    assert.strictEqual(assertionRetryOut.state.verificationStatus, 'verified');
    assert.strictEqual(assertionRetryOut.result.review?.approved, true);
    assert.strictEqual(assertionRetryOut.result.test?.verificationKind, 'assertion');
    assert.ok(
      assertionRetryOut.result.verificationReport?.staticValidation.passed,
      'Final verificationReport must confirm staticValidation passed'
    );

    // =========================================================================
    // 8. Repository Regression Checker Automatic Test Discovery Integration
    // =========================================================================
    ExecutionPolicy.resetTestOverrides();
    ExecutionPolicy.setMockTestRunnerAdapter(async (_cwd, cmd) => ({
      attempted: true,
      success: true,
      command: cmd,
      stdout: '2 passed, 0 failed',
      stderr: '',
      exitCode: 0,
      executionTimeMs: 15,
    }));

    const repoRecord: RepositoryRecord = {
      id: 'repo_c3_disc',
      name: 'custom-node-repo',
      originalPath: customNodeRepo,
      workspacePath: customNodeRepo,
      languages: ['JavaScript'],
      frameworks: ['Node.js'],
      entryPoints: [],
      filesCount: 1,
      status: 'ready',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600000).toISOString(),
    };
    const regOut = await runRegressionCheckerAgent(repoRecord);
    assert.strictEqual(regOut.suiteExecuted, 'node tests/custom_suite.test.js');
    assert.strictEqual(regOut.verificationStatus, 'verified');
    assert.strictEqual(regOut.passedTests, 2);

    // Full read-only runDebugPipeline populates verificationReport & AST findings cleanly
    ExecutionPolicy.resetTestOverrides();
    assert.strictEqual(analyzePythonWithAst(bubbleScan.correctedCode).findings.length, 0);
    const fullReadonly = await runDebugPipeline({
      code: bubbleOriginal,
      language: 'Python',
      testExecution: true,
      requestId: 'c3_readonly_full',
    });
    assert.strictEqual(fullReadonly.verificationStatus, 'unverified');
    assert.ok(fullReadonly.verificationReport);
    assert.strictEqual(fullReadonly.verificationReport?.staticValidation.passed, true);
    assert.ok((fullReadonly.verificationReport?.generatedTests.regressionTests.length || 0) >= 1);
    assert.ok((fullReadonly.review?.auditChecklist?.length || 0) >= 4);
  } finally {
    ExecutionPolicy.resetTestOverrides();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }

  console.log('  ✔ Phase C3 Verification Engine, Discovery, Generators & Independent Reviewer tests passed.');
}
