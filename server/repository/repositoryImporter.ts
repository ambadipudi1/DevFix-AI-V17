import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import { db, RepositoryRecord } from '../database/db';
import { config } from '../config/env';
import { RepositoryScanner } from './repositoryScanner';
import { logger } from '../observability/logger';

export class RepositoryImporter {
  private static readonly MAX_FILES = 1500;
  private static readonly MAX_EXPANDED_BYTES = 50 * 1024 * 1024; // 50MB expanded archive budget
  private static readonly MAX_ENTRY_BYTES = 10 * 1024 * 1024; // 10MB per single file
  private static readonly MAX_COMPRESSION_RATIO = 100;

  /**
   * Imports a repository from a ZIP buffer with strict zip-slip protection,
   * symlink/zip-bomb defense, cleanup on failure, and isolated read-only source setup.
   */
  public static async importFromZip(
    zipBuffer: Buffer,
    repoName: string = 'imported-repo',
    userId?: string,
    origin?: import('./githubProject').Origin,
  ): Promise<RepositoryRecord> {
    if (
      !Buffer.isBuffer(zipBuffer) ||
      zipBuffer.length < 4 ||
      zipBuffer[0] !== 0x50 ||
      zipBuffer[1] !== 0x4b
    ) {
      throw new Error('Invalid or empty ZIP archive.');
    }

    if (zipBuffer.length > config.maxRepoImportBytes) {
      throw new Error(
        `ZIP file exceeds size limit of ${Math.round(config.maxRepoImportBytes / (1024 * 1024))}MB`,
      );
    }

    const safeRepoId = `repo_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const baseDir = path.resolve(process.cwd(), 'data', 'workspaces', safeRepoId);
    const sourceDir = path.join(baseDir, 'source');
    const workspaceDir = path.join(baseDir, 'workspace');

    fs.mkdirSync(sourceDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o755 });

    try {
      const zip = new AdmZip(zipBuffer);
      const zipEntries = zip.getEntries();

      if (!Array.isArray(zipEntries) || zipEntries.length === 0) {
        throw new Error('ZIP archive is empty.');
      }

      if (zipEntries.length > this.MAX_FILES) {
        throw new Error(
          `ZIP contains ${zipEntries.length} entries, exceeding limit of ${this.MAX_FILES}`,
        );
      }

      const resolvedSource = path.resolve(sourceDir);
      const seenEntries = new Set<string>();
      let totalExpandedBytes = 0;

      for (const entry of zipEntries) {
        const entryName = entry.entryName || '';
        if (!entryName || entryName.includes('\0')) {
          throw new Error('Invalid entry name in ZIP archive.');
        }

        // Reject symbolic links encoded in POSIX mode bits (S_IFLNK = 0o120000)
        const externalAttr = Number((entry.header as any)?.attr || 0);
        const unixMode = (externalAttr >>> 16) & 0o170000;
        if (unixMode === 0o120000) {
          throw new Error(`Security Violation: Symbolic link entry rejected (${entryName})`);
        }

        if (entry.isDirectory) continue;

        const normalizedEntry = entryName.replace(/\\/g, '/').replace(/^\/+/, '');
        const rawNormalized = entryName.replace(/\\/g, '/');
        if (
          rawNormalized.startsWith('/') ||
          /^[A-Za-z]:/.test(rawNormalized) ||
          rawNormalized.split('/').includes('..')
        ) {
          throw new Error(`Security Violation: Invalid relative path '${entryName}'`);
        }

        const parts = normalizedEntry.split('/');
        if (
          parts.length > 32 ||
          normalizedEntry.length > 480 ||
          parts.some((p) => !p || p === '.' || /[. ]$|[\x00-\x1f:]/.test(p))
        )
          throw Error('Invalid ZIP path or depth.');
        const duplicateKey = normalizedEntry.normalize('NFC').toLowerCase();
        if (seenEntries.has(duplicateKey)) {
          throw new Error(`Security Violation: Duplicate ZIP entry rejected ('${entryName}')`);
        }
        seenEntries.add(duplicateKey);

        // Zip-Slip Security Check: ensure resolved path strictly begins inside resolvedSource
        const targetFilePath = path.resolve(sourceDir, normalizedEntry);
        if (!targetFilePath.startsWith(resolvedSource + path.sep)) {
          throw new Error(`Security Violation: Zip-slip detected in entry path '${entry.entryName}'`);
        }

        // Skip sensitive files & VCS internals
        const segments = normalizedEntry.split('/');
        const baseName = path.basename(normalizedEntry);
        if (
          parts.some((p) =>
            /^(?:\.git|node_modules|__pycache__|\.venv|venv|dist|build|coverage|\.pytest_cache|\.cache|checkpoints)$/i.test(
              p,
            ),
          ) ||
          /^(?:\.env|id_(rsa|ed25519|ecdsa|dsa)|\.npmrc|\.netrc|credentials\.|secrets?\.)|\.(?:pem|key|p12|pfx|secret|ckpt|pt|safetensors)$/i.test(
            baseName,
          ) ||
          segments.includes('node_modules') ||
          baseName.startsWith('.env') ||
          baseName === 'id_rsa' ||
          baseName.endsWith('.key') ||
          baseName.endsWith('.pem')
        ) {
          continue;
        }

        const headerSize = Number(entry.header?.size || 0);
        if (headerSize > this.MAX_ENTRY_BYTES) {
          throw new Error(
            `Entry '${entryName}' exceeds per-file size limit of ${this.MAX_ENTRY_BYTES / (1024 * 1024)}MB`,
          );
        }

        if (
          totalExpandedBytes + headerSize > this.MAX_EXPANDED_BYTES ||
          headerSize > this.MAX_COMPRESSION_RATIO * Math.max(1, entry.header.compressedSize)
        )
          throw Error('ZIP compression ratio or size limit exceeded.');
        const data = entry.getData();
        if (data.length > this.MAX_ENTRY_BYTES) {
          throw new Error(
            `Entry '${entryName}' decompressed size exceeds ${this.MAX_ENTRY_BYTES / (1024 * 1024)}MB`,
          );
        }

        const compressedSize = Number(entry.header?.compressedSize || 0);
        if (
          data.length > 64 * 1024 &&
          compressedSize > 0 &&
          data.length / compressedSize > this.MAX_COMPRESSION_RATIO
        ) {
          throw new Error(`Security Violation: Suspicious compression ratio in '${entryName}'`);
        }

        totalExpandedBytes += data.length;
        if (totalExpandedBytes > this.MAX_EXPANDED_BYTES) {
          throw new Error(
            `Expanded repository size exceeds limit of ${this.MAX_EXPANDED_BYTES / (1024 * 1024)}MB`,
          );
        }

        const targetDir = path.dirname(targetFilePath);
        if (!fs.existsSync(targetDir)) {
          fs.mkdirSync(targetDir, { recursive: true });
        }
        const realSource = fs.realpathSync(resolvedSource);
        const realTargetDir = fs.realpathSync(targetDir);
        if (realTargetDir !== realSource && !realTargetDir.startsWith(realSource + path.sep)) {
          throw new Error(
            `Security Violation: Resolved extraction directory escapes workspace boundary.`,
          );
        }

        fs.writeFileSync(targetFilePath, data, { mode: 0o644 });
      }

      // Copy to isolated workspace for active testing & patching
      this.copyDirectoryRecursive(sourceDir, workspaceDir);

      // Scan metadata
      const metadata = await RepositoryScanner.scan(workspaceDir);
      if (metadata.totalFiles === 0) {
        throw new Error('Imported archive contained no valid source files.');
      }

      const sanitizedName =
        (repoName || 'imported-repo').replace(/[^a-zA-Z0-9_\-.]/g, '_').slice(0, 80) || 'imported-repo';

      const record = db.saveRepository({
        userId,
        name: sanitizedName,
        origin,
        originalPath: sourceDir,
        workspacePath: workspaceDir,
        languages: metadata.languages,
        frameworks: metadata.frameworks,
        packageManager: metadata.packageManager,
        testFramework: metadata.testFramework,
        entryPoints: metadata.entryPoints,
        filesCount: metadata.totalFiles,
        status: 'ready',
        expiresAt: new Date(Date.now() + config.workspaceRetentionHours * 60 * 60 * 1000).toISOString(),
      });

      logger.info('repository_imported', 'repo_import', {
        repoId: record.id,
        name: record.name,
        filesCount: record.filesCount,
        languages: record.languages,
      });

      return record;
    } catch (err) {
      try {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      throw err;
    }
  }

  /**
   * Imports from an existing local folder (e.g. bundled demo repositories).
   */
  public static async importFromLocalFolder(
    localFolderPath: string,
    repoName: string,
    userId?: string,
  ): Promise<RepositoryRecord> {
    const resolvedSource = path.resolve(localFolderPath);
    if (!fs.existsSync(resolvedSource)) {
      throw new Error(`Local source folder not found: ${localFolderPath}`);
    }

    const safeRepoId = `repo_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const baseDir = path.resolve(process.cwd(), 'data', 'workspaces', safeRepoId);
    const sourceDir = path.join(baseDir, 'source');
    const workspaceDir = path.join(baseDir, 'workspace');

    fs.mkdirSync(sourceDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o755 });

    try {
      this.copyDirectoryRecursive(resolvedSource, sourceDir);
      this.copyDirectoryRecursive(sourceDir, workspaceDir);

      const metadata = await RepositoryScanner.scan(workspaceDir);

      const record = db.saveRepository({
        userId,
        name: repoName,
        originalPath: sourceDir,
        workspacePath: workspaceDir,
        languages: metadata.languages,
        frameworks: metadata.frameworks,
        packageManager: metadata.packageManager,
        testFramework: metadata.testFramework,
        entryPoints: metadata.entryPoints,
        filesCount: metadata.totalFiles,
        status: 'ready',
        expiresAt: new Date(Date.now() + config.workspaceRetentionHours * 60 * 60 * 1000).toISOString(),
      });

      return record;
    } catch (err) {
      try {
        fs.rmSync(baseDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
      throw err;
    }
  }

  public static copyDirectoryRecursive(src: string, dest: string) {
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
    }
    const entries = fs.readdirSync(src, { withFileTypes: true });

    for (const entry of entries) {
      if (
        entry.isSymbolicLink() ||
        entry.name === 'node_modules' ||
        entry.name === '.git' ||
        entry.name.startsWith('.env')
      ) {
        continue;
      }
      const srcPath = path.join(src, entry.name);
      const destPath = path.join(dest, entry.name);

      if (entry.isDirectory()) {
        this.copyDirectoryRecursive(srcPath, destPath);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  }
}
