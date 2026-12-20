import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { db, CheckpointRecord, PatchRecord, RepositoryRecord } from '../database/db';
import { RepositoryScanner } from '../repository/repositoryScanner';
import { logger } from '../observability/logger';
import { ExecutionPolicy } from '../security/executionPolicy';
import { evaluateVerificationDecision } from '../../src/agents/verification/verificationPolicy';

export interface PatchEligibilityResult {
  eligible: boolean;
  reasons: string[];
  code?: string;
}

export interface ApplyPatchOptions {
  requesterUserId?: string;
  requesterRole?: 'developer' | 'admin';
  /** Internal test hook to deterministically simulate a partial multi-file failure for rollback testing. */
  __beforeRenameHook?: (relFile: string, index: number) => void;
}

export class WorkspaceManager {
  /**
   * Computes a deterministic SHA-256 snapshot hash over a set of relative paths
   * inside rootPath to detect concurrent source edits before applying a patch.
   */
  public static computeSnapshotHash(rootPath: string, files: string[]): string {
    const hash = crypto.createHash('sha256');
    const sorted = [...files].sort();
    for (const rel of sorted) {
      if (!RepositoryScanner.isSafeRelativePath(rel)) continue;
      const fullPath = path.resolve(rootPath, rel);
      const resolvedRoot = path.resolve(rootPath);
      if (!fullPath.startsWith(resolvedRoot + path.sep)) continue;
      hash.update(rel);
      hash.update('\0');
      if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
        hash.update('1:');
        hash.update(fs.readFileSync(fullPath));
      } else {
        hash.update('0:');
      }
      hash.update('\0');
    }
    return hash.digest('hex');
  }

  /**
   * Evaluates ALL 9 mandatory conditions required before a candidate patch may be approved/applied.
   */
  public static evaluatePatchEligibility(
    repo: RepositoryRecord | undefined,
    patch: Pick<
      PatchRecord,
      'changedFiles' | 'diff' | 'sourceSnapshotHash' | 'candidateSnapshotHash' | 'verification' | 'review'
    >,
    options?: { requesterUserId?: string; requesterRole?: 'developer' | 'admin'; verifyDiskSnapshots?: boolean }
  ): PatchEligibilityResult {
    const reasons: string[] = [];
    let firstCode: string | undefined;
    const addReason = (code: string, message: string) => {
      if (!firstCode || (code === 'SNAPSHOT_CONFLICT' && firstCode === 'SOURCE_MUTATION_DISABLED' && message.includes('changed'))) firstCode = code;
      reasons.push(message);
    };

    // Condition 1: Repository ownership confirmed
    if (!repo) {
      addReason('NOT_FOUND', 'Repository record not found.');
    } else if (
      options?.requesterUserId !== undefined &&
      options?.requesterRole !== 'admin' &&
      repo.userId !== options.requesterUserId
    ) {
      addReason('FORBIDDEN_REPOSITORY', 'Repository ownership could not be confirmed for requester.');
    }

    // Condition 2: Source modification explicitly authorized
    if (!ExecutionPolicy.isSourceMutationEnabled()) {
      addReason(
        'SOURCE_MUTATION_DISABLED',
        'Source repository modification is disabled by policy (ENABLE_SOURCE_MUTATION=false).'
      );
    }

    // Condition 3: Genuine non-empty patch exists
    if (!Array.isArray(patch.changedFiles) || patch.changedFiles.length === 0 || !patch.diff || !patch.diff.trim()) {
      addReason('EMPTY_PATCH', 'No genuine non-empty candidate patch diff exists.');
    }

    // Condition 4: Original & candidate hashes are valid (and optionally match disk)
    if (!patch.sourceSnapshotHash || !patch.candidateSnapshotHash) {
      addReason('SNAPSHOT_CONFLICT', 'Original or candidate snapshot hash is missing.');
    } else if (options?.verifyDiskSnapshots && repo && Array.isArray(patch.changedFiles) && patch.changedFiles.length > 0) {
      const currentSourceHash = this.computeSnapshotHash(repo.originalPath, patch.changedFiles);
      if (currentSourceHash !== patch.sourceSnapshotHash) {
        addReason('SNAPSHOT_CONFLICT', 'Source files have changed since diagnosis ran.');
      }
      const currentCandidateHash = this.computeSnapshotHash(repo.workspacePath, patch.changedFiles);
      if (currentCandidateHash !== patch.candidateSnapshotHash) {
        addReason('SNAPSHOT_CONFLICT', 'Candidate workspace files changed after verification.');
      }
    }

    // Condition 5: Baseline failure reproduced
    if (patch.verification?.baselineReproduced !== true) {
      addReason('BASELINE_NOT_REPRODUCED', 'Baseline issue failure was not reproduced prior to patching.');
    }

    // Condition 6: Candidate verification passed
    if (
      patch.verification?.unavailable === true ||
      patch.verification?.reproductionAttempted !== true ||
      patch.verification?.reproductionPassed !== true
    ) {
      addReason(
        patch.verification?.unavailable || patch.verification?.reproductionAttempted !== true
          ? 'MISSING_EXECUTION_EVIDENCE'
          : 'FAILED_TESTS',
        'Candidate reproduction verification did not execute and pass.'
      );
    }

    // Condition 7: Regression tests passed
    if (
      patch.verification?.unavailable === true ||
      patch.verification?.regressionAttempted !== true ||
      patch.verification?.existingTestsPassed !== true ||
      (patch.verification?.regressionsDetected ?? 0) > 0
    ) {
      addReason(
        patch.verification?.unavailable || patch.verification?.regressionAttempted !== true
          ? 'MISSING_EXECUTION_EVIDENCE'
          : 'FAILED_TESTS',
        'Regression suite did not execute cleanly with 0 regressions.'
      );
    }

    // Condition 8: Actual non-zero passing test counts, 0 skipped, trusted provider & consistent definitions
    const total = patch.verification?.totalTests;
    const passed = patch.verification?.passedTests;
    const failed = patch.verification?.failedTests;
    const skipped = patch.verification?.skippedTests;
    if (
      total === null ||
      total === undefined ||
      total <= 0 ||
      passed === null ||
      passed === undefined ||
      passed <= 0 ||
      failed === null ||
      failed === undefined ||
      failed > 0
    ) {
      addReason(
        total !== null && total !== undefined && failed !== null && failed !== undefined && failed > 0
          ? 'FAILED_TESTS'
          : 'MISSING_EXECUTION_EVIDENCE',
        total === 0 || passed === 0
          ? 'Test runner reported 0 passing tests; zero passing tests cannot establish verification.'
          : 'Genuine non-null passing test counts are unavailable.'
      );
    } else if (skipped === null || skipped === undefined || skipped > 0) {
      addReason(
        'MISSING_EXECUTION_EVIDENCE',
        skipped !== null && skipped !== undefined && skipped > 0
          ? `${skipped} required test(s) were skipped; verification requires all required tests to run.`
          : 'Skipped test count was not reported.'
      );
    }

    if (
      patch.verification?.trustedExecutionProvider !== true ||
      !patch.verification?.executionProvider
    ) {
      addReason(
        'MISSING_EXECUTION_EVIDENCE',
        'Verification evidence lacks trusted execution provider provenance.'
      );
    }

    if (
      patch.verification?.testDefinitionsConsistent === false ||
      !patch.verification?.baselineTestDefinitionHash ||
      !patch.verification?.candidateTestDefinitionHash ||
      patch.verification.baselineTestDefinitionHash !== patch.verification.candidateTestDefinitionHash
    ) {
      addReason(
        'MISSING_EXECUTION_EVIDENCE',
        'Test definition hashes between baseline reproduction and candidate verification are missing or inconsistent.'
      );
    }

    // Condition 9: Reviewer approved the candidate & centralized decision verifies
    if (!patch.review?.approved) {
      addReason('REVIEW_REJECTED', 'Automated code reviewer did not approve the candidate patch.');
    }

    const centralCheck = evaluateVerificationDecision({
      noCandidate: !Array.isArray(patch.changedFiles) || patch.changedFiles.length === 0 || !patch.diff?.trim(),
      hasValidNonEmptyCandidate:
        Array.isArray(patch.changedFiles) && patch.changedFiles.length > 0 && Boolean(patch.diff?.trim()),
      staticValidationPassed: true,
      candidateModified: true,
      originalSourceHash: patch.sourceSnapshotHash,
      candidateSourceHash: patch.candidateSnapshotHash,
      executionAttempted: Boolean(
        patch.verification?.reproductionAttempted && patch.verification?.regressionAttempted
      ),
      executionUnavailable: Boolean(patch.verification?.unavailable),
      executionProvider: patch.verification?.executionProvider,
      trustedExecutionProvider: patch.verification?.trustedExecutionProvider,
      baselineReproduced: Boolean(patch.verification?.baselineReproduced),
      candidateRuntimeSuccess: Boolean(
        patch.verification?.reproductionPassed && patch.verification?.existingTestsPassed
      ),
      verificationKind: patch.verification?.regressionAttempted ? 'assertion' : 'smoke',
      behavioralTestsPassed: Boolean(patch.verification?.reproductionPassed),
      regressionTestsPassed: Boolean(patch.verification?.existingTestsPassed),
      totalTests: patch.verification?.totalTests ?? null,
      passedTests: patch.verification?.passedTests ?? null,
      failedTests: patch.verification?.failedTests ?? null,
      skippedTests: patch.verification?.skippedTests ?? null,
      regressionsDetected: patch.verification?.regressionsDetected ?? 0,
      baselineTestDefinitionHash: patch.verification?.baselineTestDefinitionHash,
      candidateTestDefinitionHash: patch.verification?.candidateTestDefinitionHash,
      testDefinitionsConsistent: patch.verification?.testDefinitionsConsistent,
      requireReviewerApproval: true,
      reviewerApproved: Boolean(patch.review?.approved),
      reviewerRejected: patch.review?.approved === false,
    });
    if (!centralCheck.eligibleForVerified && reasons.length === 0) {
      addReason('MISSING_EXECUTION_EVIDENCE', centralCheck.reason);
    }

    return {
      eligible: reasons.length === 0 && centralCheck.eligibleForVerified,
      reasons,
      code: firstCode,
    };
  }

  /**
   * Creates a snapshot checkpoint before any file modification.
   */
  public static createCheckpoint(repoId: string, label: string = 'Pre-patch Checkpoint'): CheckpointRecord {
    const repo = db.getRepositoryById(repoId);
    if (!repo) throw new Error(`Repository ${repoId} not found`);

    const cpId = `cp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const baseDir = path.dirname(repo.workspacePath);
    const backupDir = path.join(baseDir, 'checkpoints', cpId);

    fs.mkdirSync(backupDir, { recursive: true });
    this.copyDirSync(repo.workspacePath, backupDir);

    const record = db.saveCheckpoint({
      repositoryId: repoId,
      backupPath: backupDir,
      label,
    });

    logger.info('checkpoint_created', 'workspace_checkpoint', { repoId, checkpointId: record.id, label });
    return record;
  }

  /**
   * Rolls back the workspace to a specified checkpoint.
   */
  public static rollback(repoId: string, checkpointId?: string): boolean {
    const repo = db.getRepositoryById(repoId);
    if (!repo) return false;

    let targetCheckpoint: CheckpointRecord | undefined;
    if (checkpointId) {
      targetCheckpoint = db.getCheckpointById(checkpointId);
    } else {
      const cps = db.getCheckpointsByRepo(repoId);
      targetCheckpoint = cps[0];
    }

    if (!targetCheckpoint || !fs.existsSync(targetCheckpoint.backupPath)) {
      if (fs.existsSync(repo.originalPath)) {
        this.wipeAndRestore(repo.originalPath, repo.workspacePath);
        logger.info('workspace_reset_from_source', 'rollback', { repoId });
        return true;
      }
      return false;
    }

    this.wipeAndRestore(targetCheckpoint.backupPath, repo.workspacePath);
    logger.info('workspace_rolled_back', 'rollback', { repoId, checkpointId: targetCheckpoint.id });
    return true;
  }

  /**
   * Atomically applies an approved patch to original source ONLY when all 9 approval conditions pass.
   * Rolls back ALL source edits if any single file write fails mid-apply.
   */
  public static applyApprovedPatchToSource(
    repoId: string,
    patchId: string,
    options?: ApplyPatchOptions
  ): { success: boolean; changedFiles: string[] } {
    const repo = db.getRepositoryById(repoId);
    const patch = db.getPatchById(patchId);

    if (!repo || !patch) {
      const err: any = new Error('Repository or Patch record not found');
      err.code = 'NOT_FOUND';
      throw err;
    }

    // 1. Repository ownership check if requester context provided
    if (
      options?.requesterUserId !== undefined &&
      options?.requesterRole !== 'admin' &&
      repo.userId !== options.requesterUserId
    ) {
      const err: any = new Error('Forbidden: requester does not own this repository.');
      err.code = 'FORBIDDEN_REPOSITORY';
      throw err;
    }

    // 2. Source mutation policy gate
    if (!ExecutionPolicy.isSourceMutationEnabled()) {
      const err: any = new Error(
        'Source repository mutation is disabled by default (read-only diagnosis mode). Set ENABLE_SOURCE_MUTATION=true in local dev to allow writing patches back to source.'
      );
      err.code = 'SOURCE_MUTATION_DISABLED';
      throw err;
    }

    // 3. Patch must have explicit developer approval decision and not already be finalized
    const isExplicitlyApproved =
      patch.status === 'approved' || patch.approvalStatus === 'approved';
    const isAlreadyFinalized =
      patch.status === 'applied' ||
      patch.status === 'rejected' ||
      patch.approvalStatus === 'applied' ||
      patch.approvalStatus === 'rejected';

    if (!isExplicitlyApproved || isAlreadyFinalized) {
      const err: any = new Error(
        `Patch ${patchId} is not in an actionable approved state (status=${patch.status}, approvalStatus=${patch.approvalStatus || 'pending'}).`
      );
      err.code = 'INVALID_PATCH_STATUS';
      throw err;
    }

    // 4. Reject empty or unchanged patches
    if (!Array.isArray(patch.changedFiles) || patch.changedFiles.length === 0 || !patch.diff || !patch.diff.trim()) {
      const err: any = new Error('Cannot approve or apply an empty or unchanged patch.');
      err.code = 'EMPTY_PATCH';
      throw err;
    }

    // 5. Require runtime verification evidence, non-null non-zero test counts, and baseline reproduction
    if (
      patch.verification?.unavailable === true ||
      patch.verification?.reproductionAttempted !== true ||
      patch.verification?.regressionAttempted !== true
    ) {
      const err: any = new Error(
        'Cannot approve patch: runtime reproduction and regression execution evidence are required.'
      );
      err.code = 'MISSING_EXECUTION_EVIDENCE';
      throw err;
    }

    if (patch.verification?.baselineReproduced !== true) {
      const err: any = new Error(
        'Cannot approve patch: baseline bug failure was not reproduced before patching.'
      );
      err.code = 'BASELINE_NOT_REPRODUCED';
      throw err;
    }

    if (
      !patch.verification?.reproductionPassed ||
      !patch.verification?.existingTestsPassed ||
      (patch.verification?.regressionsDetected ?? 0) > 0 ||
      (patch.verification?.failedTests ?? 0) > 0
    ) {
      const err: any = new Error(
        'Cannot approve patch: reproduction verification or regression tests failed.'
      );
      err.code = 'FAILED_TESTS';
      throw err;
    }

    if (
      patch.verification?.totalTests === null ||
      patch.verification?.totalTests === undefined ||
      patch.verification?.totalTests <= 0 ||
      patch.verification?.passedTests === null ||
      patch.verification?.passedTests === undefined ||
      patch.verification?.passedTests <= 0 ||
      patch.verification?.failedTests === null ||
      patch.verification?.failedTests === undefined
    ) {
      const err: any = new Error(
        patch.verification?.totalTests === 0 || patch.verification?.passedTests === 0
          ? 'Cannot approve patch: test suite reported 0 passing tests.'
          : 'Cannot approve patch: genuine test execution counts are unavailable.'
      );
      err.code = 'MISSING_EXECUTION_EVIDENCE';
      throw err;
    }

    if (
      patch.verification?.skippedTests === null ||
      patch.verification?.skippedTests === undefined ||
      patch.verification?.skippedTests > 0
    ) {
      const err: any = new Error(
        typeof patch.verification?.skippedTests === 'number' && patch.verification.skippedTests > 0
          ? `Cannot approve patch: ${patch.verification.skippedTests} required test(s) were skipped.`
          : 'Cannot approve patch: skipped test count was not reported.'
      );
      err.code = 'MISSING_EXECUTION_EVIDENCE';
      throw err;
    }

    if (
      patch.verification?.trustedExecutionProvider !== true ||
      !patch.verification?.executionProvider
    ) {
      const err: any = new Error(
        'Cannot approve patch: verification evidence lacks trusted execution provider provenance.'
      );
      err.code = 'MISSING_EXECUTION_EVIDENCE';
      throw err;
    }

    if (
      patch.verification?.testDefinitionsConsistent === false ||
      !patch.verification?.baselineTestDefinitionHash ||
      !patch.verification?.candidateTestDefinitionHash ||
      patch.verification.baselineTestDefinitionHash !== patch.verification.candidateTestDefinitionHash
    ) {
      const err: any = new Error(
        'Cannot approve patch: baseline and candidate test definitions are missing or inconsistent.'
      );
      err.code = 'MISSING_EXECUTION_EVIDENCE';
      throw err;
    }

    if (!patch.review?.approved) {
      const err: any = new Error(
        'Cannot approve patch: automated code reviewer rejected or did not approve the candidate patch.'
      );
      err.code = 'REVIEW_REJECTED';
      throw err;
    }

    const strictDecision = evaluateVerificationDecision({
      noCandidate: false,
      hasValidNonEmptyCandidate: true,
      staticValidationPassed: true,
      candidateModified: true,
      originalSourceHash: patch.sourceSnapshotHash,
      candidateSourceHash: patch.candidateSnapshotHash,
      executionAttempted: true,
      executionUnavailable: false,
      executionProvider: patch.verification?.executionProvider,
      trustedExecutionProvider: patch.verification?.trustedExecutionProvider,
      baselineReproduced: true,
      candidateRuntimeSuccess: true,
      verificationKind: 'assertion',
      behavioralTestsPassed: true,
      regressionTestsPassed: true,
      totalTests: patch.verification?.totalTests,
      passedTests: patch.verification?.passedTests,
      failedTests: patch.verification?.failedTests,
      skippedTests: patch.verification?.skippedTests,
      regressionsDetected: patch.verification?.regressionsDetected ?? 0,
      baselineTestDefinitionHash: patch.verification?.baselineTestDefinitionHash,
      candidateTestDefinitionHash: patch.verification?.candidateTestDefinitionHash,
      testDefinitionsConsistent: patch.verification?.testDefinitionsConsistent,
      requireReviewerApproval: true,
      reviewerApproved: true,
      reviewerRejected: false,
    });
    if (!strictDecision.eligibleForVerified) {
      const err: any = new Error(`Cannot approve patch: ${strictDecision.reason}`);
      err.code = 'MISSING_EXECUTION_EVIDENCE';
      throw err;
    }

    // 6. Validate both source and candidate workspace hashes to prevent stale/tampered patch application
    if (!patch.sourceSnapshotHash || !patch.candidateSnapshotHash) {
      const err: any = new Error(
        'Patch is missing required source or candidate snapshot hash integrity metadata.'
      );
      err.code = 'SNAPSHOT_CONFLICT';
      throw err;
    }

    const currentSourceHash = this.computeSnapshotHash(repo.originalPath, patch.changedFiles);
    if (currentSourceHash !== patch.sourceSnapshotHash) {
      const err: any = new Error(
        'Source files have changed since this patch was generated. Re-run diagnosis before applying.'
      );
      err.code = 'SNAPSHOT_CONFLICT';
      throw err;
    }

    const currentCandidateHash = this.computeSnapshotHash(repo.workspacePath, patch.changedFiles);
    if (currentCandidateHash !== patch.candidateSnapshotHash) {
      const err: any = new Error(
        'Candidate workspace files changed after verification. Re-run diagnosis and verification before applying.'
      );
      err.code = 'SNAPSHOT_CONFLICT';
      throw err;
    }

    // 7. Pre-validate all file paths & stage pre-apply backups before writing anything
    const resolvedOriginal = path.resolve(repo.originalPath);
    const resolvedWorkspace = path.resolve(repo.workspacePath);
    const realOriginal = fs.realpathSync(resolvedOriginal);
    const realWorkspace = fs.realpathSync(resolvedWorkspace);

    interface StagedFileOp {
      relFile: string;
      sourceFile: string;
      destDir: string;
      candidateBytes: Buffer;
      existedBefore: boolean;
      originalBytes?: Buffer;
      originalMode?: number;
      tmpPath?: string;
    }

    const stagedOps: StagedFileOp[] = [];

    for (const relFile of patch.changedFiles) {
      if (!RepositoryScanner.isSafeRelativePath(relFile)) {
        throw new Error(`Forbidden file path in approved patch: ${relFile}`);
      }

      const workspaceFile = path.resolve(resolvedWorkspace, relFile);
      const sourceFile = path.resolve(resolvedOriginal, relFile);

      if (
        !workspaceFile.startsWith(resolvedWorkspace + path.sep) ||
        !sourceFile.startsWith(resolvedOriginal + path.sep)
      ) {
        throw new Error(`Path escapes repository boundaries: ${relFile}`);
      }

      if (!fs.existsSync(workspaceFile) || fs.lstatSync(workspaceFile).isSymbolicLink()) {
        throw new Error(`Invalid or missing workspace candidate file: ${relFile}`);
      }

      const realWorkspaceFile = fs.realpathSync(workspaceFile);
      if (!realWorkspaceFile.startsWith(realWorkspace + path.sep)) {
        throw new Error(`Resolved workspace file escapes boundaries: ${relFile}`);
      }

      if (fs.existsSync(sourceFile) && fs.lstatSync(sourceFile).isSymbolicLink()) {
        throw new Error(`Security Violation: Cannot overwrite symbolic link target '${relFile}'`);
      }

      const destDir = path.dirname(sourceFile);
      if (fs.existsSync(destDir)) {
        const realDestDir = fs.realpathSync(destDir);
        if (realDestDir !== realOriginal && !realDestDir.startsWith(realOriginal + path.sep)) {
          throw new Error(`Resolved destination directory escapes boundaries: ${relFile}`);
        }
      }

      const existedBefore = fs.existsSync(sourceFile);
      let originalBytes: Buffer | undefined;
      let originalMode: number | undefined;
      if (existedBefore) {
        const stat = fs.statSync(sourceFile);
        originalBytes = fs.readFileSync(sourceFile);
        originalMode = stat.mode;
      }

      stagedOps.push({
        relFile,
        sourceFile,
        destDir,
        candidateBytes: fs.readFileSync(realWorkspaceFile),
        existedBefore,
        originalBytes,
        originalMode,
      });
    }

    if (stagedOps.length === 0) {
      const err: any = new Error('No changed files found to apply from candidate workspace.');
      err.code = 'EMPTY_PATCH';
      throw err;
    }

    // 8. Execute atomic temp-file writes + rename with full rollback if any step fails
    const appliedOps: StagedFileOp[] = [];
    try {
      for (let i = 0; i < stagedOps.length; i++) {
        const op = stagedOps[i];
        if (!fs.existsSync(op.destDir)) {
          fs.mkdirSync(op.destDir, { recursive: true });
        }
        const realDestDir = fs.realpathSync(op.destDir);
        if (realDestDir !== realOriginal && !realDestDir.startsWith(realOriginal + path.sep)) {
          throw new Error(`Resolved destination directory escapes boundaries: ${op.relFile}`);
        }

        const tmpPath = path.join(
          op.destDir,
          `.devfix_apply_${process.pid}_${crypto.randomBytes(6).toString('hex')}`
        );
        op.tmpPath = tmpPath;
        fs.writeFileSync(tmpPath, op.candidateBytes, {
          mode: op.originalMode ?? 0o644,
        });

        if (options?.__beforeRenameHook && process.env.NODE_ENV !== 'production') {
          options.__beforeRenameHook(op.relFile, i);
        }

        fs.renameSync(tmpPath, op.sourceFile);
        op.tmpPath = undefined;
        appliedOps.push(op);
      }
    } catch (applyErr: any) {
      // Clean up any leftover temp files
      for (const op of stagedOps) {
        if (op.tmpPath && fs.existsSync(op.tmpPath)) {
          try {
            fs.unlinkSync(op.tmpPath);
          } catch {
            // ignore cleanup failure
          }
        }
      }
      // Complete rollback of every file already modified or created in this batch
      for (let i = appliedOps.length - 1; i >= 0; i--) {
        const op = appliedOps[i];
        try {
          if (op.existedBefore && op.originalBytes !== undefined) {
            fs.writeFileSync(op.sourceFile, op.originalBytes, {
              mode: op.originalMode ?? 0o644,
            });
          } else if (!op.existedBefore && fs.existsSync(op.sourceFile)) {
            fs.unlinkSync(op.sourceFile);
          }
        } catch (rollbackErr: any) {
          logger.error(
            'patch_apply_rollback_error',
            'approval_apply',
            'ROLLBACK_ERROR',
            `Failed rolling back ${op.relFile}: ${rollbackErr?.message}`
          );
        }
      }

      const wrapped: any = new Error(
        `Atomic patch apply failed and all changes were rolled back: ${applyErr?.message || 'write error'}`
      );
      wrapped.code = applyErr?.code || 'PATCH_APPLY_FAILED';
      throw wrapped;
    }

    const appliedFiles = appliedOps.map((o) => o.relFile);
    db.updatePatch(patchId, { status: 'applied', approvalStatus: 'applied' });
    logger.info('patch_applied_to_source', 'approval_apply', { repoId, patchId, appliedFiles });
    return { success: true, changedFiles: appliedFiles };
  }

  private static wipeAndRestore(source: string, target: string) {
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
    }
    fs.mkdirSync(target, { recursive: true });
    this.copyDirSync(source, target);
  }

  private static copyDirSync(src: string, dest: string) {
    const entries = fs.readdirSync(src, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        this.copyDirSync(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}
