import fs from 'fs';
import path from 'path';
import {
  MCPToolDefinition,
  GenerateDiffArgs,
  GenerateDiffResult,
  FileDiff,
} from '../types';

export const generateDiffDefinition: MCPToolDefinition = {
  name: 'generate_diff',
  description:
    'Generates unified diff representation comparing files in workspace against the original repository source.',
  inputSchema: {
    type: 'object',
    properties: {
      workspacePath: {
        type: 'string',
        description: 'The root directory of the workspace with proposed changes.',
      },
      originalPath: {
        type: 'string',
        description: 'The root directory of the original unaltered repository.',
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional list of specific files to compare.',
      },
    },
    required: ['workspacePath', 'originalPath'],
  },
};

import { RepositoryScanner } from '../../server/repository/repositoryScanner';

export async function executeGenerateDiff(args: GenerateDiffArgs): Promise<GenerateDiffResult> {
  const { workspacePath, originalPath, files } = args;

  const resolvedWork = path.resolve(workspacePath);
  const resolvedOrig = path.resolve(originalPath);
  const realWork = fs.existsSync(resolvedWork) ? fs.realpathSync(resolvedWork) : resolvedWork;
  const realOrig = fs.existsSync(resolvedOrig) ? fs.realpathSync(resolvedOrig) : resolvedOrig;

  const targetFiles: string[] = files && files.length > 0 ? files : getFilesToCompare(resolvedWork);

  const diffs: FileDiff[] = [];
  const combinedDiffLines: string[] = [];

  for (const relFile of targetFiles) {
    if (!RepositoryScanner.isSafeRelativePath(relFile)) {
      throw new Error(`Security Violation: Forbidden relative file path '${relFile}' in diff generation.`);
    }

    const origFile = path.resolve(resolvedOrig, relFile);
    const workFile = path.resolve(resolvedWork, relFile);

    if (
      !origFile.startsWith(resolvedOrig + path.sep) ||
      !workFile.startsWith(resolvedWork + path.sep)
    ) {
      throw new Error(`Security Violation: File path '${relFile}' escapes repository boundary.`);
    }

    if (
      (fs.existsSync(origFile) && (fs.lstatSync(origFile).isSymbolicLink() || !fs.realpathSync(origFile).startsWith(realOrig + path.sep))) ||
      (fs.existsSync(workFile) && (fs.lstatSync(workFile).isSymbolicLink() || !fs.realpathSync(workFile).startsWith(realWork + path.sep)))
    ) {
      throw new Error(`Security Violation: Symlink or escaped target rejected for '${relFile}'.`);
    }

    const origContent = fs.existsSync(origFile) && fs.lstatSync(origFile).isFile()
      ? fs.readFileSync(origFile, 'utf8')
      : '';
    const workContent = fs.existsSync(workFile) && fs.lstatSync(workFile).isFile()
      ? fs.readFileSync(workFile, 'utf8')
      : '';

    if (origContent === workContent) continue;

    const fileDiff = createUnifiedDiff(relFile, origContent, workContent);
    diffs.push(fileDiff);
    combinedDiffLines.push(fileDiff.unifiedDiff);
  }

  return {
    totalChangedFiles: diffs.length,
    diffs,
    combinedDiff: combinedDiffLines.join('\n\n'),
  };
}

function getFilesToCompare(dir: string, baseDir: string = dir): string[] {
  const result: string[] = [];
  if (!fs.existsSync(dir)) return result;

  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      entry.isSymbolicLink() ||
      entry.name === 'node_modules' ||
      entry.name === '.git' ||
      entry.name.startsWith('.')
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...getFilesToCompare(full, baseDir));
    } else if (entry.isFile()) {
      result.push(path.relative(baseDir, full));
    }
  }
  return result;
}

export function createUnifiedDiff(filename: string, oldText: string, newText: string): FileDiff {
  const oldLines = oldText ? oldText.split('\n') : [];
  const newLines = newText ? newText.split('\n') : [];

  let additions = 0;
  let deletions = 0;
  const diffLines: string[] = [
    `--- a/${filename}`,
    `+++ b/${filename}`,
    `@@ -1,${Math.max(1, oldLines.length)} +1,${Math.max(1, newLines.length)} @@`,
  ];

  // Simple line-by-line diff representation
  let i = 0;
  let j = 0;

  while (i < oldLines.length || j < newLines.length) {
    if (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
      diffLines.push(` ${oldLines[i]}`);
      i++;
      j++;
    } else if (j < newLines.length && (i >= oldLines.length || !oldLines.includes(newLines[j]))) {
      diffLines.push(`+${newLines[j]}`);
      additions++;
      j++;
    } else if (i < oldLines.length) {
      diffLines.push(`-${oldLines[i]}`);
      deletions++;
      i++;
    } else {
      j++;
    }
  }

  return {
    file: filename,
    unifiedDiff: diffLines.join('\n'),
    additions,
    deletions,
  };
}
