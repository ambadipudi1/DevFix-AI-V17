import { ChangedLineEntry } from '../../types';

export interface UnifiedDiffOutput {
  unifiedDiff: string;
  changedLines: ChangedLineEntry[];
  additions: number;
  deletions: number;
  hasChanges: boolean;
}

interface DiffOp {
  type: 'equal' | 'remove' | 'add';
  line: string;
  oldLineNo?: number;
  newLineNo?: number;
}

/**
 * Computes line-level Myers/LCS diff between originalCode and proposedCode
 * and produces a genuine unified diff + changedLines list.
 */
export function computeUnifiedDiff(
  originalCode: string,
  proposedCode: string,
  filePath = 'snippet.py',
  contextLines = 3
): UnifiedDiffOutput {
  if (originalCode === proposedCode) {
    return {
      unifiedDiff: '',
      changedLines: [],
      additions: 0,
      deletions: 0,
      hasChanges: false,
    };
  }

  const oldLines = originalCode.split('\n');
  const newLines = proposedCode.split('\n');
  const m = oldLines.length;
  const n = newLines.length;

  // For extremely large files (>2000 lines), fall back to prefix/suffix trimming before DP
  let prefix = 0;
  while (prefix < m && prefix < n && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    oldLines[m - 1 - suffix] === newLines[n - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: DiffOp[] = [];
  for (let idx = 0; idx < prefix; idx++) {
    ops.push({ type: 'equal', line: oldLines[idx], oldLineNo: idx + 1, newLineNo: idx + 1 });
  }

  const midOld = oldLines.slice(prefix, m - suffix);
  const midNew = newLines.slice(prefix, n - suffix);
  const mm = midOld.length;
  const nn = midNew.length;

  if (mm * nn <= 400000) {
    // Classic LCS DP table on trimmed middle slice
    const dp: Uint32Array[] = Array.from({ length: mm + 1 }, () => new Uint32Array(nn + 1));
    for (let i = mm - 1; i >= 0; i--) {
      for (let j = nn - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i][j] = dp[i + 1][j + 1] + 1;
        } else {
          dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < mm && j < nn) {
      if (midOld[i] === midNew[j]) {
        ops.push({
          type: 'equal',
          line: midOld[i],
          oldLineNo: prefix + i + 1,
          newLineNo: prefix + j + 1,
        });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'remove', line: midOld[i], oldLineNo: prefix + i + 1 });
        i++;
      } else {
        ops.push({ type: 'add', line: midNew[j], newLineNo: prefix + j + 1 });
        j++;
      }
    }
    while (i < mm) {
      ops.push({ type: 'remove', line: midOld[i], oldLineNo: prefix + i + 1 });
      i++;
    }
    while (j < nn) {
      ops.push({ type: 'add', line: midNew[j], newLineNo: prefix + j + 1 });
      j++;
    }
  } else {
    for (let i = 0; i < mm; i++) {
      ops.push({ type: 'remove', line: midOld[i], oldLineNo: prefix + i + 1 });
    }
    for (let j = 0; j < nn; j++) {
      ops.push({ type: 'add', line: midNew[j], newLineNo: prefix + j + 1 });
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oldIdx = m - suffix + s;
    const newIdx = n - suffix + s;
    ops.push({ type: 'equal', line: oldLines[oldIdx], oldLineNo: oldIdx + 1, newLineNo: newIdx + 1 });
  }

  const changedLines: ChangedLineEntry[] = [];
  let additions = 0;
  let deletions = 0;

  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (op.type === 'remove') {
      deletions++;
      changedLines.push({
        lineNumber: op.oldLineNo || 1,
        type: 'remove',
        content: op.line,
      });
    } else if (op.type === 'add') {
      additions++;
      changedLines.push({
        lineNumber: op.newLineNo || 1,
        type: 'add',
        content: op.line,
      });
    }
  }

  // Group into unified hunks with context
  const changeIndices: number[] = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'equal') changeIndices.push(idx);
  });

  if (changeIndices.length === 0) {
    return {
      unifiedDiff: '',
      changedLines: [],
      additions: 0,
      deletions: 0,
      hasChanges: false,
    };
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const ci of changeIndices) {
    const start = Math.max(0, ci - contextLines);
    const end = Math.min(ops.length - 1, ci + contextLines);
    const last = hunks[hunks.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const diffOut: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`];
  for (const hunk of hunks) {
    const slice = ops.slice(hunk.start, hunk.end + 1);
    const oldStart =
      slice.find((o) => o.oldLineNo !== undefined)?.oldLineNo ||
      slice.find((o) => o.newLineNo !== undefined)?.newLineNo ||
      1;
    const newStart =
      slice.find((o) => o.newLineNo !== undefined)?.newLineNo ||
      slice.find((o) => o.oldLineNo !== undefined)?.oldLineNo ||
      1;
    const oldCount = slice.filter((o) => o.type === 'equal' || o.type === 'remove').length;
    const newCount = slice.filter((o) => o.type === 'equal' || o.type === 'add').length;

    diffOut.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const o of slice) {
      if (o.type === 'equal') diffOut.push(` ${o.line}`);
      else if (o.type === 'remove') diffOut.push(`-${o.line}`);
      else diffOut.push(`+${o.line}`);
    }
  }

  return {
    unifiedDiff: diffOut.join('\n'),
    changedLines,
    additions,
    deletions,
    hasChanges: additions > 0 || deletions > 0,
  };
}
