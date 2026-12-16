import fs from 'fs';
import path from 'path';
import { MCPToolDefinition, ReadProjectFileArgs, ReadProjectFileResult } from '../types';

export const readProjectFileDefinition: MCPToolDefinition = {
  name: 'read_project_file',
  description:
    'Read a permitted project source file so agents can inspect project context beyond the pasted snippet. Path-protected and restricts access outside project boundaries.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Relative path to the project file (e.g. "src/App.tsx", "src/types/index.ts")',
      },
    },
    required: ['path'],
  },
};

const BLOCKED_PATTERNS = [
  /\.env(\..+)?$/i,
  /\.git(\/|\\|$)/i,
  /node_modules(\/|\\|$)/i,
  /id_rsa/i,
  /\.(pem|key|pfx|pkcs12)$/i,
  /secret/i,
  /credential/i,
  /password/i,
  /token/i,
];

export async function executeReadProjectFile(
  args: ReadProjectFileArgs
): Promise<ReadProjectFileResult> {
  const rawPath = args.path;

  if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error('Invalid arguments: "path" string is required.');
  }

  // Reject explicit path traversal sequences
  if (rawPath.includes('\0') || rawPath.includes('..') || rawPath.startsWith('~') || path.isAbsolute(rawPath)) {
    throw new Error('Security Error: Path traversal or absolute path is strictly prohibited.');
  }

  const workspaceRoot = args.workspacePath ? path.resolve(args.workspacePath) : path.resolve(process.cwd());
  const cleaned = rawPath.replace(/^[/\\]+/, '');
  const targetPath = path.resolve(workspaceRoot, cleaned);

  // Enforce strict boundary (+ path.sep)
  if (!targetPath.startsWith(workspaceRoot + path.sep)) {
    throw new Error('Security Error: Access to files outside the workspace root is forbidden.');
  }

  const relativePath = path.relative(workspaceRoot, targetPath);

  // Check blocked sensitive patterns
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(relativePath)) {
      throw new Error(`Security Error: Access to sensitive file pattern is blocked: "${relativePath}".`);
    }
  }

  if (!fs.existsSync(targetPath)) {
    throw new Error(`File not found: "${relativePath}".`);
  }

  const lstat = fs.lstatSync(targetPath);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Security Error: Symbolic link access is prohibited: "${relativePath}".`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Specified path is not a regular file: "${relativePath}".`);
  }

  const realRoot = fs.realpathSync(workspaceRoot);
  const realTarget = fs.realpathSync(targetPath);
  if (!realTarget.startsWith(realRoot + path.sep)) {
    throw new Error('Security Error: Resolved target escapes workspace boundary.');
  }

  // File size limit: 256KB
  if (lstat.size > 256 * 1024) {
    throw new Error(`File size (${Math.round(lstat.size / 1024)}KB) exceeds 256KB limit.`);
  }

  const content = fs.readFileSync(realTarget, 'utf8');
  const linesCount = content.split('\n').length;

  return {
    path: relativePath,
    content,
    sizeBytes: lstat.size,
    linesCount,
  };
}
