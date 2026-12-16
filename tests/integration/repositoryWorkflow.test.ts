import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { DemoRepositorySeed } from '../../server/data/demoRepository';
import { RepositoryOrchestrator } from '../../src/agents/repository/repositoryOrchestrator';
import { WorkspaceManager } from '../../server/workspace/workspaceManager';
import { ExecutionPolicy } from '../../server/security/executionPolicy';
import { db } from '../../server/database/db';

export async function runRepositoryWorkflowIntegrationTests() {
  console.log('  ▶ Running Autonomous Repository Workflow Integration Tests (Section 38)...');
  ExecutionPolicy.resetTestOverrides();

  const repo = await DemoRepositorySeed.ensureDemoRepository(true, 'user_demo_01');
  assert.strictEqual(repo.name, 'auth-api-demo');

  const issueDescription = 'Login API returns HTTP 500 when email is empty instead of returning 400 Bad Request.';

  try {
    // 1. Default Read-Only / No-Execution Diagnosis
    if (!ExecutionPolicy.isHostExecutionEnabled()) {
      const readOnlyResult = await RepositoryOrchestrator.executeDiagnosis(
        repo,
        issueDescription,
        'Error: Database lookup requires non-empty email string.'
      );
      assert.strictEqual(readOnlyResult.readOnlyMode, true, 'Default workflow must indicate readOnlyMode: true');
      assert.strictEqual(readOnlyResult.status, 'unverified', 'Disabled host execution must yield unverified status');
      assert.strictEqual(readOnlyResult.reproduction.unavailable, true);
      assert.strictEqual(readOnlyResult.review.approved, false, 'Unverified patch must not be marked approved');
      assert.strictEqual(readOnlyResult.diffs.length > 0, true, 'Read-only diagnosis must still produce candidate diff');

      // Source mutation must be denied by default
      let mutationErrCode = '';
      try {
        db.updatePatch(readOnlyResult.patchId, { status: 'approved' });
        WorkspaceManager.applyApprovedPatchToSource(repo.id, readOnlyResult.patchId);
      } catch (err: any) {
        mutationErrCode = err?.code || '';
      }
      assert.strictEqual(mutationErrCode, 'SOURCE_MUTATION_DISABLED', 'Source mutation must be blocked by default');
    }

    // 2. Re-seed clean repo and run with deterministic mock test runner + source mutation override
    const cleanRepo = await DemoRepositorySeed.ensureDemoRepository(true, 'user_demo_01');
    ExecutionPolicy.setMockTestRunnerAdapter(async (workspacePath, testCommand) => {
      const authRoutePath = path.join(workspacePath, 'src', 'routes', 'auth.js');
      const authContent = fs.existsSync(authRoutePath) ? fs.readFileSync(authRoutePath, 'utf8') : '';
      const isPatched = authContent.includes('Email is required');

      if (testCommand.includes('reproduce') || !testCommand.includes('npm test')) {
        return {
          attempted: true,
          success: isPatched,
          command: testCommand,
          stdout: isPatched ? 'POST /api/auth/login returned HTTP 400' : '',
          stderr: isPatched ? '' : 'Expected HTTP 400 but got HTTP 500',
          exitCode: isPatched ? 0 : 1,
          executionTimeMs: 10,
        };
      }

      return {
        attempted: true,
        success: true,
        command: testCommand,
        stdout: 'All regression tests passed.',
        stderr: '',
        exitCode: 0,
        executionTimeMs: 12,
      };
    });

    const result = await RepositoryOrchestrator.executeDiagnosis(
      cleanRepo,
      issueDescription,
      'Error: Database lookup requires non-empty email string.'
    );

    assert.strictEqual(result.reproduction.attempted, true, 'Reproduction must be attempted under mock adapter');
    assert.strictEqual(result.reproduction.failedAsExpected, true, 'Reproduction script must reproduce failure');
    assert.strictEqual(result.rootCause.affectedFiles.length > 0, true, 'Affected files must be identified');
    assert.strictEqual(result.verification.success, true, 'Reproduction verification must pass after patch');
    assert.strictEqual(result.regression.regressionsDetected, 0, 'Must have 0 regressions');
    assert.strictEqual(result.regression.success, true, 'Regression suite must pass');
    assert.strictEqual(result.review.approved, true, 'Reviewer must approve verified patch');
    assert.strictEqual(result.review.riskLevel, 'low', 'Risk level should be low');
    assert.strictEqual(result.diffs.length > 0, true, 'Diff must be generated');
    assert.strictEqual(result.combinedDiff.includes('Email is required'), true, 'Diff must contain input check');
    assert.strictEqual(result.status, 'proposed');
    assert.strictEqual(result.requiresDeveloperApproval, true);

    // 3. Verify snapshot conflict protection if source changes after analysis
    const sourceAuthPath = path.join(cleanRepo.originalPath, 'src', 'routes', 'auth.js');
    const origContent = fs.readFileSync(sourceAuthPath, 'utf8');
    fs.writeFileSync(sourceAuthPath, origContent + '\n// external concurrent modification\n', 'utf8');

    ExecutionPolicy.setSourceMutationEnabledOverride(true);
    db.updatePatch(result.patchId, { status: 'approved' });
    let conflictCode = '';
    try {
      WorkspaceManager.applyApprovedPatchToSource(cleanRepo.id, result.patchId);
    } catch (err: any) {
      conflictCode = err?.code || '';
    }
    assert.strictEqual(conflictCode, 'SNAPSHOT_CONFLICT', 'Modified source must fail snapshot check before apply');

    // Restore original content so snapshot hash matches and verify approved apply succeeds
    fs.writeFileSync(sourceAuthPath, origContent, 'utf8');
    const applied = WorkspaceManager.applyApprovedPatchToSource(cleanRepo.id, result.patchId);
    assert.strictEqual(applied.success, true, 'Approved patch must apply to matching source snapshot');
  } finally {
    ExecutionPolicy.resetTestOverrides();
    db.deleteRepository(repo.id);
    for (const r of db.getRepositories('user_demo_01', true)) {
      if (r.name === 'auth-api-demo') {
        db.deleteRepository(r.id);
      }
    }
  }

  console.log('  ✔ Autonomous Repository Workflow Integration Tests passed.');
}
