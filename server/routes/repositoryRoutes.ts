import { downloadProject } from '../repository/githubProject';
import { analyzeProject, candidateAction } from '../repository/pythonProject';
function publicRepo({ workspacePath, originalPath, ...rest }: RepositoryRecord) {
  return rest;
}
import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { db, RepositoryRecord } from '../database/db';
import { RepositoryScanner } from '../repository/repositoryScanner';
import { RepositoryImporter } from '../repository/repositoryImporter';
import { DemoRepositorySeed } from '../data/demoRepository';
import { WorkspaceManager } from '../workspace/workspaceManager';
import { RepositoryOrchestrator } from '../../src/agents/repository/repositoryOrchestrator';
import { config } from '../config/env';
import { GoogleGenAI } from '@google/genai';
import { logger } from '../observability/logger';
import { rateLimiters } from '../middleware/rateLimiter';
import { requireAuth } from '../middleware/auth';
import { asyncHandler } from '../middleware/asyncHandler';

const router = Router();

// Default-deny authentication on all repository workflows
router.use(requireAuth);

function getGeminiClient(): GoogleGenAI | null {
  if (!config.hasGeminiKey) return null;
  return new GoogleGenAI({
    apiKey: config.geminiApiKey,
    httpOptions: { headers: { 'User-Agent': 'devfix-repo-engineering' } },
  });
}

function canAccessRepo(repo: RepositoryRecord | undefined, req: Request): repo is RepositoryRecord {
  if (!repo) return false;
  if (req.userRole === 'admin') return true;
  return Boolean(req.userId && repo.userId === req.userId);
}

function requireOwnedRepo(repoId: string, req: Request, res: Response): RepositoryRecord | null {
  const repo = db.getRepositoryById(repoId);
  if (!repo) {
    res.status(404).json({ success: false, error: 'Repository not found.' });
    return null;
  }
  if (!canAccessRepo(repo, req)) {
    res
      .status(403)
      .json({ success: false, error: 'Forbidden: you do not own this repository resource.' });
    return null;
  }
  return repo;
}

// 1. List Repositories scoped by ownership
router.get('/', (req: Request, res: Response) => {
  const isAdmin = req.userRole === 'admin';
  const repos = db.getRepositories(req.userId, isAdmin);
  res.json({ success: true, data: repos.map(publicRepo) });
});

// 2. Seed / Load Canonical Demo Repository owned by requester
router.post(
  '/seed-demo',
  asyncHandler(async (req: Request, res: Response) => {
    const repo = await DemoRepositorySeed.ensureDemoRepository(false, req.userId);
    res.json({ success: true, data: publicRepo(repo) });
  }),
);

// 3. Import Repository from ZIP (Base64 payload)
router.post(
  '/import-zip',
  rateLimiters.general,
  asyncHandler(async (req: Request, res: Response) => {
    const { zipBase64, name = 'uploaded-repo' } = req.body || {};
    if (!zipBase64 || typeof zipBase64 !== 'string') {
      return res.status(400).json({ success: false, error: 'zipBase64 field is required.' });
    }

    const maxBase64Chars = Math.ceil(config.maxRepoImportBytes * 1.4);
    if (zipBase64.length > maxBase64Chars) {
      return res.status(413).json({
        success: false,
        error: `Encoded archive exceeds limit (${Math.round(config.maxRepoImportBytes / (1024 * 1024))}MB decoded max).`,
      });
    }

    try {
      const normalizedB64 = zipBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
      if (!normalizedB64 || !/^[A-Za-z0-9+/=]+$/.test(normalizedB64) || normalizedB64.length % 4 !== 0) {
        return res.status(400).json({ success: false, error: 'Invalid base64 ZIP payload.' });
      }
      const zipBuffer = Buffer.from(normalizedB64, 'base64');
      if (zipBuffer.length < 4 || zipBuffer[0] !== 0x50 || zipBuffer[1] !== 0x4b) {
        return res.status(400).json({ success: false, error: 'Invalid ZIP archive signature.' });
      }
      const repo = await RepositoryImporter.importFromZip(zipBuffer, name, req.userId);
      return res.status(201).json({ success: true, data: publicRepo(repo) });
    } catch (err: any) {
      return res.status(400).json({ success: false, error: err.message });
    }
  }),
);

router.post(
  '/import-github',
  rateLimiters.ai,
  asyncHandler(async (req, res) => {
    try {
      const { origin, bytes } = await downloadProject(req.body?.url, AbortSignal.timeout(25000));
      const repo = await RepositoryImporter.importFromZip(bytes, origin.slug, req.userId, origin);
      res.status(201).json({ success: true, data: publicRepo(repo) });
    } catch (e) {
      res
        .status(400)
        .json({
          error:
            e instanceof Error && !e.message.includes(process.cwd())
              ? e.message
              : 'GitHub import failed.',
        });
    }
  }),
);
router.post(
  '/:id/python',
  rateLimiters.ai,
  asyncHandler(async (req, res) => {
    const repo = requireOwnedRepo(req.params.id, req, res);
    if (!repo) return;
    if (repo.userId !== req.userId) {
      res.sendStatus(403);
      return;
    }
    const message = req.body?.description;
    if (typeof message !== 'string' || message.length > 4000) {
      res.status(400).json({ error: 'Supply a description up to 4000 characters.' });
      return;
    }
    const ctl = new AbortController();
    res.on('close', () => ctl.abort());
    res.set({
      'Content-Type': 'application/x-ndjson',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    const send = (row: object) => {
      if (!res.destroyed) res.write(JSON.stringify(row) + '\n');
    };
    send({ event: 'Indexing Python files and tests' });
    try {
      const data = await analyzeProject(
        repo,
        message,
        AbortSignal.any([ctl.signal, AbortSignal.timeout(90000)]),
        (event) => send({ event }),
        req.body.externalAiConsent === true,
      );
      send({ data });
    } catch {
      send({ error: 'Analysis stopped. Check project size, timeout and file formats.' });
    }
    res.end();
  }),
);
router.post(
  '/:id/candidates/:candidate/:action',
  rateLimiters.general,
  asyncHandler(async (req, res) => {
    const repo = requireOwnedRepo(req.params.id, req, res);
    if (!repo) return;
    try {
      await candidateAction(req, res, repo);
    } catch (e) {
      res
        .status(409)
        .json({
          error:
            e instanceof Error && e.message.startsWith('Branch created')
              ? e.message
              : 'Export or GitHub operation failed. Recheck the base revision and permissions.',
        });
    }
  }),
);

// 4. Get Repository Details
router.get('/:id', (req: Request, res: Response) => {
  const repo = requireOwnedRepo(req.params.id, req, res);
  if (!repo) return;
  res.json({ success: true, data: publicRepo(repo) });
});

// 5. Get File Tree for Repository
router.get(
  '/:id/files',
  asyncHandler(async (req: Request, res: Response) => {
    const repo = requireOwnedRepo(req.params.id, req, res);
    if (!repo) return;

    const metadata = await RepositoryScanner.scan(repo.workspacePath);
    res.json({
      success: true,
      data: {
        files: metadata.files,
        directories: metadata.directories,
        totalFiles: metadata.totalFiles,
      },
    });
  }),
);

// 6. Safe Read File Content from Workspace
router.get('/:id/file', (req: Request, res: Response) => {
  const repo = requireOwnedRepo(req.params.id, req, res);
  if (!repo) return;

  const filePath = req.query.path as string;
  if (!filePath || !RepositoryScanner.isSafeRelativePath(filePath)) {
    return res.status(400).json({ success: false, error: 'Invalid or forbidden file path.' });
  }

  const resolvedWorkspace = path.resolve(repo.workspacePath);
  const resolved = path.resolve(resolvedWorkspace, filePath);
  if (!resolved.startsWith(resolvedWorkspace + path.sep)) {
    return res.status(403).json({ success: false, error: 'Path escapes workspace boundaries.' });
  }

  if (!fs.existsSync(resolved)) {
    return res.status(404).json({ success: false, error: 'File not found.' });
  }

  const lstat = fs.lstatSync(resolved);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return res.status(404).json({ success: false, error: 'File not found or not a regular file.' });
  }

  const realWorkspace = fs.realpathSync(resolvedWorkspace);
  const realTarget = fs.realpathSync(resolved);
  if (!realTarget.startsWith(realWorkspace + path.sep)) {
    return res
      .status(403)
      .json({ success: false, error: 'Resolved path escapes workspace boundaries.' });
  }

  const content = fs.readFileSync(realTarget, 'utf8');
  return res.json({
    success: true,
    data: {
      path: filePath,
      content,
      sizeBytes: Buffer.byteLength(content, 'utf8'),
    },
  });
});

// 7. Full Autonomous Diagnosis Pipeline (Streaming SSE, read-only diagnosis)
router.post('/:id/diagnose-stream', rateLimiters.ai, async (req: Request, res: Response) => {
  const repo = requireOwnedRepo(req.params.id, req, res);
  if (!repo) return;

  const { issueDescription, errorLogs } = req.body || {};
  if (!issueDescription || typeof issueDescription !== 'string' || !issueDescription.trim()) {
    return res.status(400).json({ success: false, error: 'issueDescription is required.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');

  let streamClosed = false;
  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      streamClosed = true;
      abortController.abort();
    }
  });

  const sendEvent = (data: any) => {
    if (!streamClosed && !abortController.signal.aborted && !res.writableEnded) {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    }
  };

  try {
    const ai = req.body?.externalAiConsent === true ? getGeminiClient() : null;
    const result = await RepositoryOrchestrator.executeDiagnosis(
      repo,
      issueDescription,
      errorLogs,
      ai,
      (progressEvent) => {
        sendEvent({ type: 'progress', event: progressEvent });
      },
      req.id || `repo_diag_${Date.now()}`,
      abortController.signal,
    );

    sendEvent({ type: 'result', data: result });
    if (!res.writableEnded) res.end();
  } catch (err: any) {
    if (err?.name === 'AbortError' || abortController.signal.aborted) {
      logger.info('diagnose_stream_cancelled', req.id || 'repo_diag', {
        repositoryId: repo.id,
        userId: req.userId,
      });
      if (!res.writableEnded) res.end();
      return;
    }
    logger.error('diagnose_stream_failed', req.id || 'repo_diag', 'ORCHESTRATOR_ERROR', err.message);
    sendEvent({ type: 'error', error: err.message });
    if (!res.writableEnded) res.end();
  }
});

// 8. Developer Approval: Version-checked & Policy-gated Apply Patch to Source
router.post('/issues/:id/approve', (req: Request, res: Response) => {
  const issue = db.getIssueById(req.params.id);
  if (!issue) {
    return res.status(404).json({ success: false, error: 'Issue not found.' });
  }

  const repo = requireOwnedRepo(issue.repositoryId, req, res);
  if (!repo) return;

  const patches = db.getPatchesByIssue(issue.id);
  const patch = patches[0];
  if (!patch) {
    return res.status(404).json({ success: false, error: 'No patch found for this issue.' });
  }

  const currentApproval =
    patch.approvalStatus ||
    (patch.status === 'approved' || patch.status === 'rejected' || patch.status === 'applied'
      ? patch.status
      : 'pending');

  if (
    currentApproval === 'approved' ||
    currentApproval === 'rejected' ||
    currentApproval === 'applied' ||
    patch.status === 'approved' ||
    patch.status === 'rejected' ||
    patch.status === 'applied'
  ) {
    return res.status(409).json({
      success: false,
      error: `Patch decision already finalized (verification=${patch.verificationStatus || patch.status}, approval=${currentApproval}).`,
    });
  }

  const prevStatus = patch.status;
  const prevApprovalStatus = currentApproval;

  try {
    db.updatePatch(patch.id, { status: 'approved', approvalStatus: 'approved' });
    const applied = WorkspaceManager.applyApprovedPatchToSource(issue.repositoryId, patch.id, {
      requesterUserId: req.userId,
      requesterRole: req.userRole,
    });
    db.updateIssue(issue.id, { status: 'resolved' });
    return res.json({
      success: true,
      message: 'Patch approved by developer and successfully applied to source repository.',
      data: {
        ...applied,
        approvalStatus: 'applied',
        verificationStatus: patch.verificationStatus || 'unverified',
      },
    });
  } catch (err: any) {
    // Revert provisional approval so repeated requests remain consistent and truthful
    db.updatePatch(patch.id, { status: prevStatus, approvalStatus: prevApprovalStatus });

    if (err?.code === 'FORBIDDEN_REPOSITORY') {
      return res.status(403).json({
        success: false,
        code: 'FORBIDDEN_REPOSITORY',
        error: err.message,
      });
    }
    if (err?.code === 'SOURCE_MUTATION_DISABLED') {
      return res.status(403).json({
        success: false,
        unavailable: true,
        code: 'SOURCE_MUTATION_DISABLED',
        error: err.message,
      });
    }
    if (err?.code === 'SNAPSHOT_CONFLICT' || err?.code === 'INVALID_PATCH_STATUS') {
      return res.status(409).json({
        success: false,
        code: err.code,
        error: err.message,
      });
    }
    if (
      err?.code === 'EMPTY_PATCH' ||
      err?.code === 'MISSING_EXECUTION_EVIDENCE' ||
      err?.code === 'BASELINE_NOT_REPRODUCED' ||
      err?.code === 'FAILED_TESTS' ||
      err?.code === 'REVIEW_REJECTED'
    ) {
      return res.status(422).json({
        success: false,
        code: err.code,
        error: err.message,
      });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
});

// 9. Developer Rejection: Reject & Discard Patch
router.post('/issues/:id/reject', (req: Request, res: Response) => {
  const issue = db.getIssueById(req.params.id);
  if (!issue) {
    return res.status(404).json({ success: false, error: 'Issue not found.' });
  }

  const repo = requireOwnedRepo(issue.repositoryId, req, res);
  if (!repo) return;

  const { reason = 'Rejected by developer' } = req.body || {};
  const patches = db.getPatchesByIssue(issue.id);
  const patch = patches[0];

  if (
    patch &&
    (patch.status === 'rejected' ||
      patch.status === 'applied' ||
      patch.approvalStatus === 'rejected' ||
      patch.approvalStatus === 'applied')
  ) {
    return res.status(409).json({
      success: false,
      error: `Cannot reject patch in '${patch.approvalStatus || patch.status}' state.`,
    });
  }

  if (patch) {
    db.updatePatch(patch.id, {
      status: 'rejected',
      approvalStatus: 'rejected',
      rejectionReason: String(reason).slice(0, 500),
    });
  }

  WorkspaceManager.rollback(issue.repositoryId);
  db.updateIssue(issue.id, { status: 'open' });

  return res.json({
    success: true,
    message: 'Patch rejected. Workspace rolled back to original state.',
  });
});

// 10. Rollback Workspace
router.post('/issues/:id/rollback', (req: Request, res: Response) => {
  const issue = db.getIssueById(req.params.id);
  if (!issue) {
    return res.status(404).json({ success: false, error: 'Issue not found.' });
  }

  const repo = requireOwnedRepo(issue.repositoryId, req, res);
  if (!repo) return;

  const rolledBack = WorkspaceManager.rollback(issue.repositoryId);
  if (rolledBack) {
    return res.json({ success: true, message: 'Workspace rolled back to previous checkpoint.' });
  }
  return res.status(500).json({ success: false, error: 'Could not roll back workspace.' });
});

// 11. Delete Repository & Clean Workspace
router.delete('/:id', (req: Request, res: Response) => {
  const repo = requireOwnedRepo(req.params.id, req, res);
  if (!repo) return;

  const deleted = db.deleteRepository(req.params.id);
  if (deleted) {
    res.json({ success: true, message: 'Repository and workspace data deleted cleanly.' });
  } else {
    res.status(404).json({ success: false, error: 'Repository not found.' });
  }
});

export default router;
