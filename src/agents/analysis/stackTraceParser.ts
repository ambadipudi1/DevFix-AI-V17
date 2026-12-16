import { StackTraceFrame, StackTraceReference } from '../../types';

/**
 * Extracts genuine stack trace references (Python Tracebacks, Node/JS traces, generic Error lines)
 * from user-supplied problem descriptions or error logs, and correlates frame line numbers
 * and function names against the actual submitted source code.
 * Never fabricates stack trace frames when none are supplied.
 */
export function parseAndCorrelateStackTrace(
  rawText: string | undefined,
  sourceCode: string,
  knownFunctions: string[] = []
): StackTraceReference | null {
  if (!rawText || !rawText.trim()) {
    return null;
  }

  const sourceLines = sourceCode.split('\n');
  const frames: StackTraceFrame[] = [];

  // 1. Python traceback frames: File "<path>", line <N>, in <func>
  const pyFrameRe = /File\s+["']([^"'\n]+)["'],\s*line\s+(\d+)(?:,\s*in\s+([a-zA-Z_<>][a-zA-Z0-9_<>]*))?/g;
  let match: RegExpExecArray | null;
  while ((match = pyFrameRe.exec(rawText)) !== null) {
    const filePath = match[1];
    const lineNum = parseInt(match[2], 10);
    const fnName = match[3] || null;
    if (!Number.isFinite(lineNum) || lineNum < 1) continue;

    const inSourceBounds = lineNum <= sourceLines.length;
    const sourceLineText = inSourceBounds ? sourceLines[lineNum - 1] : undefined;
    const matchesFn =
      !fnName ||
      fnName === '<module>' ||
      knownFunctions.includes(fnName) ||
      sourceCode.includes(`def ${fnName}`);

    frames.push({
      filePath,
      line: lineNum,
      functionName: fnName,
      matchesSubmittedSource: Boolean(inSourceBounds && matchesFn),
      ...(sourceLineText !== undefined ? { sourceLineText: sourceLineText.trim() } : {}),
    });
  }

  // 2. JS/TS stack frames: at <func> (<file>:<line>:<col>) or at <file>:<line>:<col>
  if (frames.length === 0) {
    const jsFrameRe = /at\s+(?:([a-zA-Z_$][a-zA-Z0-9_$.<>]*)\s+\()?([^\s():]+):(\d+):(\d+)\)?/g;
    while ((match = jsFrameRe.exec(rawText)) !== null) {
      const fnName = match[1] || null;
      const filePath = match[2];
      const lineNum = parseInt(match[3], 10);
      if (!Number.isFinite(lineNum) || lineNum < 1) continue;

      const inSourceBounds = lineNum <= sourceLines.length;
      const sourceLineText = inSourceBounds ? sourceLines[lineNum - 1] : undefined;
      frames.push({
        filePath,
        line: lineNum,
        functionName: fnName,
        matchesSubmittedSource: Boolean(
          inSourceBounds && (!fnName || knownFunctions.includes(fnName) || sourceCode.includes(fnName))
        ),
        ...(sourceLineText !== undefined ? { sourceLineText: sourceLineText.trim() } : {}),
      });
    }
  }

  // 3. Recognized error type/message header (e.g., IndexError: list index out of range)
  const errLineRe =
    /\b([A-Z][a-zA-Z0-9_]*(?:Error|Exception|Warning|Fault))\s*:\s*([^\n]+)/g;
  let errorType: string | null = null;
  let errorMessage = '';
  let errMatch: RegExpExecArray | null;
  while ((errMatch = errLineRe.exec(rawText)) !== null) {
    // Prefer last error line in traceback (canonical exception line at bottom of Python traceback)
    errorType = errMatch[1];
    errorMessage = errMatch[2].trim();
  }

  if (frames.length === 0 && !errorType) {
    return null;
  }

  return {
    errorType,
    errorMessage,
    frames,
  };
}
