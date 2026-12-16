import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { db, CheckpointRecord } from '../database/db';
import { RepositoryScanner } from '../repository/repositoryScanner';
import { logger } from '../observability/logger';
import { ExecutionPolicy } from '../security/executionPolicy';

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
   * Applies approved changes to original source ONLY when source mutation is enabled
   * by policy, the patch is explicitly approved, and the source snapshot still matches.
   */
  public static applyApprovedPatchToSource(repoId: string, patchId: string): { success: boolean; changedFiles: string[] } {
    if (!ExecutionPolicy.isSourceMutationEnabled()) {
      const err: any = new Error(
        'Source repository mutation is disabled by default (read-only diagnosis mode). Set ENABLE_SOURCE_MUTATION=true in local dev to allow writing patches back to source.'
      );
      err.code = 'SOURCE_MUTATION_DISABLED';
      throw err;
    }

    const repo = db.getRepositoryById(repoId);
    const patch = db.getPatchById(patchId);

    if (!repo || !patch) {
      const err: any = new Error('Repository or Patch record not found');
      err.code = 'NOT_FOUND';
      throw err;
    }

    if (patch.status !== 'approved') {
      const err: any = new Error(
        `Patch ${patchId} is not in approved state (current status: ${patch.status}).`
      );
      err.code = 'INVALID_PATCH_STATUS';
      throw err;
    }

    if (patch.sourceSnapshotHash) {
      const currentHash = this.computeSnapshotHash(repo.originalPath, patch.changedFiles);
      if (currentHash !== patch.sourceSnapshotHash) {
        const err: any = new Error(
          'Source files have changed since this patch was generated. Re-run diagnosis before applying.'
        );
        err.code = 'SNAPSHOT_CONFLICT';
        throw err;
      }
    }

    const appliedFiles: string[] = [];
    const resolvedOriginal = path.resolve(repo.originalPath);
    const resolvedWorkspace = path.resolve(repo.workspacePath);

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

      if (fs.existsSync(workspaceFile) && !fs.lstatSync(workspaceFile).isSymbolicLink()) {
        const destDir = path.dirname(sourceFile);
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true });
        }
        fs.copyFileSync(workspaceFile, sourceFile);
        appliedFiles.push(relFile);
      }
    }

    db.updatePatch(patchId, { status: 'applied' });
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
