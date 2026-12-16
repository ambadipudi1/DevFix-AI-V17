import crypto from 'crypto';
import { parser } from '@lezer/python';
import type { SyntaxNode } from '@lezer/common';
import {
  AnalysisResult,
  CandidatePatch,
  ReviewResult,
  StructuredFinding,
  TestResult,
  VerificationStatus,
} from '../../types';
import { computeUnifiedDiff } from './diffEngine';
import { LineIndex, analyzePythonWithAst, damerauLevenshtein } from './pythonAstAnalyzer';

export interface SpanEdit {
  from: number;
  to: number;
  replacement: string;
  description: string;
  findingId?: string;
}

export interface CandidateValidationResult {
  valid: boolean;
  status: 'valid' | 'rejected' | 'no_change';
  reasons: string[];
}

export function computeSha256(text: string): string {
  return crypto.createHash('sha256').update(text || '', 'utf8').digest('hex');
}

function getChildren(node: SyntaxNode): SyntaxNode[] {
  const list: SyntaxNode[] = [];
  let c = node.firstChild;
  while (c) {
    list.push(c);
    c = c.nextSibling;
  }
  return list;
}

function countAstErrors(code: string): number {
  const tree = parser.parse(code);
  let count = 0;
  const cursor = tree.cursor();
  do {
    if (cursor.node.type.isError) count++;
  } while (cursor.next());
  return count;
}

function extractFunctionNamesFromTree(code: string): string[] {
  const tree = parser.parse(code);
  const names: string[] = [];
  const cursor = tree.cursor();
  do {
    if (cursor.node.type.name === 'FunctionDefinition') {
      const nameNode = cursor.node.getChild('VariableName');
      if (nameNode) names.push(code.slice(nameNode.from, nameNode.to));
    }
  } while (cursor.next());
  return names;
}

function introducesSilentTryExceptSuppression(originalCode: string, proposedCode: string): boolean {
  const origBareExcept = (originalCode.match(/except(?:\s+Exception)?\s*:\s*\n\s*(?:pass|return\s+None)\b/g) || []).length;
  const propBareExcept = (proposedCode.match(/except(?:\s+Exception)?\s*:\s*\n\s*(?:pass|return\s+None)\b/g) || []).length;
  return propBareExcept > origBareExcept;
}

/**
 * Validates any candidate patch (deterministic AST or AI-generated) before returning it.
 * Rejects empty modifications, identical code, duplicate hashes, syntax regressions,
 * broad error suppression, and unexpected destructive rewrites.
 */
export function validateCandidatePatch(params: {
  language: string;
  originalCode: string;
  proposedCode: string;
  seenCandidateHashes?: string[];
  findings?: StructuredFinding[];
}): CandidateValidationResult {
  const { language, originalCode, proposedCode, seenCandidateHashes = [], findings = [] } = params;
  const reasons: string[] = [];

  if (!proposedCode || !proposedCode.trim()) {
    return {
      valid: false,
      status: 'rejected',
      reasons: ['Candidate code is empty.'],
    };
  }

  const origHash = computeSha256(originalCode);
  const candHash = computeSha256(proposedCode);

  if (proposedCode === originalCode || candHash === origHash) {
    return {
      valid: false,
      status: 'no_change',
      reasons: ['Candidate source is identical to original source code.'],
    };
  }

  if (seenCandidateHashes.includes(candHash)) {
    return {
      valid: false,
      status: 'rejected',
      reasons: [`Duplicate candidate hash (${candHash.slice(0, 12)}) already attempted in workflow.`],
    };
  }

  const lang = (language || '').toLowerCase().trim();
  if (lang === 'python') {
    const origErrors = countAstErrors(originalCode);
    const candErrors = countAstErrors(proposedCode);

    // Reject if syntax regression introduced (new parse errors)
    if (candErrors > origErrors) {
      reasons.push(
        `Syntax regression rejected: candidate introduced ${candErrors - origErrors} new Python syntax error(s).`
      );
    }
    // Reject if the original code was valid Python and candidate made it syntactically invalid
    if (origErrors === 0 && candErrors > 0) {
      reasons.push('Candidate code fails Python AST syntax validation.');
    }

    // Reject silent exception suppression added around existing code
    if (introducesSilentTryExceptSuppression(originalCode, proposedCode)) {
      reasons.push('Rejected candidate that wraps code in broad try/except suppression without resolving the root cause.');
    }

    // Check function signature preservation when original had valid function definitions and no syntax error on def
    if (origErrors === 0) {
      const origFns = extractFunctionNamesFromTree(originalCode);
      const candFns = extractFunctionNamesFromTree(proposedCode);
      for (const fn of origFns) {
        if (!candFns.includes(fn)) {
          reasons.push(`Unexpected unrelated change: original function "${fn}" was removed or renamed.`);
        }
      }
    }
  }

  // Check for overlapping / out-of-bounds finding references
  const origLines = originalCode.split('\n').length;
  for (const f of findings) {
    if (f.startLine < 1 || f.endLine > origLines || f.startLine > f.endLine) {
      reasons.push(`Invalid finding line reference (${f.startLine}-${f.endLine}) relative to ${origLines} input lines.`);
      break;
    }
  }

  if (reasons.length > 0) {
    return {
      valid: false,
      status: 'rejected',
      reasons,
    };
  }

  return {
    valid: true,
    status: 'valid',
    reasons: [],
  };
}

/**
 * Applies non-overlapping SpanEdits cleanly in reverse offset order.
 * Rejects overlapping incompatible edits cleanly.
 */
export function applyNonOverlappingSpanEdits(
  originalCode: string,
  edits: SpanEdit[]
): { code: string; applied: SpanEdit[]; skippedOverlaps: string[] } {
  if (edits.length === 0) {
    return { code: originalCode, applied: [], skippedOverlaps: [] };
  }

  // Sort by `from` descending, then `to` descending
  const sorted = [...edits].sort((a, b) => b.from - a.from || b.to - a.to);
  const applied: SpanEdit[] = [];
  const skippedOverlaps: string[] = [];

  let result = originalCode;
  let lastFrom = Infinity;

  for (const edit of sorted) {
    if (edit.from < 0 || edit.to < edit.from || edit.to > originalCode.length) {
      skippedOverlaps.push(`Out-of-bounds edit (${edit.from}-${edit.to}): ${edit.description}`);
      continue;
    }
    if (edit.to > lastFrom) {
      skippedOverlaps.push(`Skipped overlapping edit: ${edit.description}`);
      continue;
    }
    result = result.slice(0, edit.from) + edit.replacement + result.slice(edit.to);
    lastFrom = edit.from;
    applied.push(edit);
  }

  return {
    code: result,
    applied: applied.reverse(),
    skippedOverlaps,
  };
}

/**
 * Synthesizes deterministic AST-based SpanEdits for repairable Python findings.
 * Never invents arbitrary business fallbacks or forces ambiguous rewrites.
 */
function buildPythonDeterministicEdits(
  code: string,
  findings: StructuredFinding[],
  description?: string
): { edits: SpanEdit[]; risks: string[]; clarifications: string[] } {
  const astOut = analyzePythonWithAst(code, { description });
  const lineIndex = new LineIndex(code);
  const tree = astOut.tree;
  const edits: SpanEdit[] = [];
  const risks: string[] = [];
  const clarifications: string[] = [];

  const repairableFindings = findings.filter((f) => f.repairable);

  for (const finding of repairableFindings) {
    // 1. Missing Colon SyntaxError
    if (finding.errorType === 'SyntaxError' && finding.description.includes('Missing trailing colon')) {
      const lineIdx = finding.startLine - 1;
      const lineText = lineIndex.getLineText(finding.startLine);
      // Compute line start offset
      let lineStartOffset = 0;
      for (let i = 0; i < lineIdx; i++) {
        lineStartOffset += lineIndex.lines[i].length + 1;
      }
      // Insert colon before any trailing comment or trailing whitespace
      const commentMatch = lineText.match(/^(.*?)(\s+#.*)?$/);
      const codePart = (commentMatch?.[1] ?? lineText).replace(/\s+$/, '');
      if (!codePart.endsWith(':')) {
        const insertOffset = lineStartOffset + codePart.length;
        edits.push({
          from: insertOffset,
          to: insertOffset,
          replacement: ':',
          description: `Added missing trailing colon (:) to compound statement header on line ${finding.startLine}`,
          findingId: finding.findingId,
        });
      }
      continue;
    }

    // 2. IndentationError after ":"
    if (finding.errorType === 'IndentationError') {
      let lineStartOffset = 0;
      for (let i = 0; i < finding.startLine - 1; i++) {
        lineStartOffset += lineIndex.lines[i].length + 1;
      }
      const lineText = lineIndex.getLineText(finding.startLine);
      const prevHeaderText = lineIndex.getLineText(Math.max(1, finding.startLine - 1));
      const baseIndent = (prevHeaderText.match(/^[ \t]*/) || [''])[0];
      const desiredIndent = baseIndent + '    ';
      const currentIndentLen = (lineText.match(/^[ \t]*/) || [''])[0].length;
      edits.push({
        from: lineStartOffset,
        to: lineStartOffset + currentIndentLen,
        replacement: desiredIndent,
        description: `Indented block statement on line ${finding.startLine} under compound header`,
        findingId: finding.findingId,
      });
      continue;
    }

    // 3. Unclosed delimiter on single line
    if (
      finding.errorType === 'SyntaxError' &&
      finding.description.includes('Unclosed "') &&
      finding.suggestedRepair
    ) {
      const openerMatch = finding.description.match(/Unclosed "([(\[{])"/);
      const opener = openerMatch?.[1];
      const closer = opener === '(' ? ')' : opener === '[' ? ']' : opener === '{' ? '}' : '';
      if (closer) {
        const lineText = lineIndex.getLineText(finding.startLine);
        let lineStartOffset = 0;
        for (let i = 0; i < finding.startLine - 1; i++) {
          lineStartOffset += lineIndex.lines[i].length + 1;
        }
        const trimmedNoComment = lineText.replace(/\s+#.*$/, '').trimEnd();
        const insertAt = lineStartOffset + trimmedNoComment.length;
        edits.push({
          from: insertAt,
          to: insertAt,
          replacement: closer,
          description: `Inserted missing closing "${closer}" on line ${finding.startLine}`,
          findingId: finding.findingId,
        });
      }
      continue;
    }

    // 4. Loop boundary / IndexError (both `range(len(x) + 1)` and `range(n-i)` with `arr[j+1]`)
    if (finding.errorType === 'IndexError') {
      // Find the AST CallExpression `range(...)` on finding.startLine
      const cursor = tree.cursor();
      let handled = false;
      do {
        if (handled) break;
        const n = cursor.node;
        const pos = lineIndex.positionAt(n.from);
        if (pos.line === finding.startLine && n.type.name === 'CallExpression') {
          const callee = n.firstChild;
          const calleeName = callee ? code.slice(callee.from, callee.to).trim() : '';
          const argList = n.getChild('ArgList');
          if (calleeName === 'range' && argList) {
            const args = getChildren(argList).filter(
              (c) => c.type.name !== '(' && c.type.name !== ')' && c.type.name !== ',' && !c.type.isError
            );
            const stopExpr = args.length === 1 ? args[0] : args.length >= 2 ? args[1] : null;
            if (stopExpr) {
              const currentStop = code.slice(stopExpr.from, stopExpr.to).trim();
              // Case A: `len(seq) + 1` -> `len(seq)`
              const plusOneMatch = currentStop.match(/^(len\(\s*[a-zA-Z_][a-zA-Z0-9_]*\s*\))\s*\+\s*1$/);
              if (plusOneMatch) {
                edits.push({
                  from: stopExpr.from,
                  to: stopExpr.to,
                  replacement: plusOneMatch[1],
                  description: `Fixed off-by-one loop bound "${currentStop}" to "${plusOneMatch[1]}" on line ${pos.line}`,
                  findingId: finding.findingId,
                });
                handled = true;
              } else {
                // Case B: Forward offset subtraction from suggestedRepair: `Change "range(X)" to "range(Y)"`
                const repairMatch = finding.suggestedRepair.match(/to\s+"range\((.+)\)"/);
                if (repairMatch && repairMatch[1] && repairMatch[1] !== currentStop) {
                  edits.push({
                    from: stopExpr.from,
                    to: stopExpr.to,
                    replacement: repairMatch[1],
                    description: `Adjusted loop boundary from "range(${currentStop})" to "range(${repairMatch[1]})" on line ${pos.line}`,
                    findingId: finding.findingId,
                  });
                  handled = true;
                }
              }
            }
          }
        }
      } while (cursor.next());
      continue;
    }

    // 5. Missing range(...) on `for x in len(arr):`
    if (finding.errorType === 'TypeError' && finding.description.includes('iterates directly over "len(')) {
      const cursor = tree.cursor();
      do {
        const n = cursor.node;
        const pos = lineIndex.positionAt(n.from);
        if (pos.line === finding.startLine && n.type.name === 'CallExpression') {
          const text = code.slice(n.from, n.to).trim();
          if (text.startsWith('len(')) {
            edits.push({
              from: n.from,
              to: n.to,
              replacement: `range(${text})`,
              description: `Wrapped "${text}" in range(${text}) for integer iteration on line ${pos.line}`,
              findingId: finding.findingId,
            });
            break;
          }
        }
      } while (cursor.next());
      continue;
    }

    // 6. Misspelled NameError -> replace exact VariableName AST node
    if (finding.errorType === 'NameError') {
      const typoMatch = finding.description.match(/Undefined variable "([^"]+)".*misspelling of "([^"]+)"/);
      if (typoMatch) {
        const badName = typoMatch[1];
        const goodName = typoMatch[2];
        const cursor = tree.cursor();
        do {
          const n = cursor.node;
          if (n.type.name === 'VariableName' && code.slice(n.from, n.to) === badName) {
            const pos = lineIndex.positionAt(n.from);
            if (pos.line === finding.startLine && pos.column === finding.startColumn) {
              // Extra verification via Damerau-Levenshtein
              if (damerauLevenshtein(badName, goodName) <= 2) {
                edits.push({
                  from: n.from,
                  to: n.to,
                  replacement: goodName,
                  description: `Corrected misspelled variable "${badName}" to "${goodName}" on line ${pos.line}`,
                  findingId: finding.findingId,
                });
                break;
              }
            }
          }
        } while (cursor.next());
      }
      continue;
    }

    // 7. Mutable Default Argument -> default to None + insert initialization guard inside function body
    if (finding.errorType === 'MutableDefaultArgument') {
      const cursor = tree.cursor();
      let handled = false;
      do {
        if (handled) break;
        const n = cursor.node;
        if (n.type.name === 'FunctionDefinition') {
          const paramList = n.getChild('ParamList');
          const bodyNode = n.getChild('Body');
          if (!paramList || !bodyNode) continue;

          const pChildren = getChildren(paramList);
          for (let i = 0; i < pChildren.length; i++) {
            if (
              pChildren[i].type.name === 'VariableName' &&
              pChildren[i + 1]?.type.name === 'AssignOp' &&
              pChildren[i + 2]
            ) {
              const pName = code.slice(pChildren[i].from, pChildren[i].to);
              const defNode = pChildren[i + 2];
              const defPos = lineIndex.positionAt(defNode.from);
              const defText = code.slice(defNode.from, defNode.to).trim();
              if (defPos.line === finding.startLine && defPos.column === finding.startColumn) {
                // Find body start indentation after ":" (and after docstring if first statement is a String)
                const bodyChildren = getChildren(bodyNode).filter(
                  (c) => c.type.name !== ':' && c.type.name !== 'Comment' && !c.type.isError
                );
                if (bodyChildren.length === 0) break;

                let firstStmt = bodyChildren[0];
                if (
                  firstStmt.type.name === 'ExpressionStatement' &&
                  firstStmt.firstChild?.type.name === 'String' &&
                  bodyChildren.length > 1
                ) {
                  firstStmt = bodyChildren[1];
                }

                const firstStmtPos = lineIndex.positionAt(firstStmt.from);
                const firstStmtLineText = lineIndex.getLineText(firstStmtPos.line);
                const bodyIndent = (firstStmtLineText.match(/^[ \t]*/) || ['    '])[0] || '    ';

                // Edit 1: replace mutable default literal with None
                edits.push({
                  from: defNode.from,
                  to: defNode.to,
                  replacement: 'None',
                  description: `Replaced mutable default "${pName}=${defText}" with "${pName}=None" on line ${defPos.line}`,
                  findingId: finding.findingId,
                });

                // Edit 2: insert `if pName is None:\n<indent>    pName = <defText>` before firstStmt
                let stmtLineStart = 0;
                for (let ln = 0; ln < firstStmtPos.line - 1; ln++) {
                  stmtLineStart += lineIndex.lines[ln].length + 1;
                }
                const initVal = defText === 'list()' ? '[]' : defText === 'dict()' ? '{}' : defText;
                const guardBlock = `${bodyIndent}if ${pName} is None:\n${bodyIndent}    ${pName} = ${initVal}\n`;
                edits.push({
                  from: stmtLineStart,
                  to: stmtLineStart,
                  replacement: guardBlock,
                  description: `Initialized fresh "${initVal}" inside "${finding.functionName || 'function'}" when "${pName} is None"`,
                  findingId: finding.findingId,
                });

                risks.push(
                  `Callers explicitly passing "${pName}=None" will now receive a fresh "${initVal}" rather than failing with AttributeError.`
                );
                handled = true;
                break;
              }
            }
          }
        }
      } while (cursor.next());
      continue;
    }

    // 8. LogicalError arithmetic operator mismatch (when backed by user requirement)
    if (finding.errorType === 'LogicalError' && finding.suggestedRepair.startsWith('Replace "')) {
      const m = finding.suggestedRepair.match(/^Replace "([^"]+)" with "([^"]+)"/);
      if (m) {
        const wrongOp = m[1];
        const expectedOp = m[2];
        const cursor = tree.cursor();
        do {
          const n = cursor.node;
          if (n.type.name === 'ArithOp') {
            const pos = lineIndex.positionAt(n.from);
            if (
              pos.line === finding.startLine &&
              pos.column === finding.startColumn &&
              code.slice(n.from, n.to).trim() === wrongOp
            ) {
              edits.push({
                from: n.from,
                to: n.to,
                replacement: expectedOp,
                description: `Updated arithmetic operator "${wrongOp}" to "${expectedOp}" on line ${pos.line} per stated requirement`,
                findingId: finding.findingId,
              });
              break;
            }
          }
        } while (cursor.next());
      }
      continue;
    }

    // 9. TypeError string + number
    if (finding.errorType === 'TypeError' && finding.description.includes('Incompatible operands with "+"')) {
      const cursor = tree.cursor();
      do {
        const n = cursor.node;
        if (n.type.name === 'BinaryExpression') {
          const ch = getChildren(n);
          const opNode = ch.find((c) => c.type.name === 'ArithOp');
          if (opNode) {
            const pos = lineIndex.positionAt(opNode.from);
            if (pos.line === finding.startLine && pos.column === finding.startColumn) {
              const left = ch[0];
              const right = ch[ch.length - 1];
              if (left?.type.name === 'Number') {
                edits.push({
                  from: left.from,
                  to: left.to,
                  replacement: `str(${code.slice(left.from, left.to)})`,
                  description: `Converted numeric operand to str() before "+" concatenation on line ${pos.line}`,
                  findingId: finding.findingId,
                });
              } else if (right?.type.name === 'Number') {
                edits.push({
                  from: right.from,
                  to: right.to,
                  replacement: `str(${code.slice(right.from, right.to)})`,
                  description: `Converted numeric operand to str() before "+" concatenation on line ${pos.line}`,
                  findingId: finding.findingId,
                });
              }
              break;
            }
          }
        }
      } while (cursor.next());
    }
  }

  for (const f of findings) {
    if (!f.repairable && f.clarificationNeeded) {
      clarifications.push(f.clarificationNeeded);
    }
  }

  return { edits, risks, clarifications };
}

export function synthesizeDeterministicCandidatePatch(params: {
  workflowId?: string;
  attemptNumber?: number;
  language: string;
  originalCode: string;
  analysis: AnalysisResult;
  description?: string;
  previousTest?: TestResult;
  previousReview?: ReviewResult;
  seenCandidateHashes?: string[];
  filePath?: string;
}): {
  correctedCode: string;
  changes: string[];
  explanation: string;
  candidatePatch: CandidatePatch;
  noCandidateReason?: string;
  clarificationRequested?: string;
} {
  const workflowId = params.workflowId || `wf_${crypto.randomUUID().slice(0, 8)}`;
  const attemptNumber = params.attemptNumber ?? 1;
  const language = params.language || 'Python';
  const originalCode = params.originalCode;
  const origHash = computeSha256(originalCode);
  const filePath = params.filePath || (language.toLowerCase() === 'python' ? 'snippet.py' : 'snippet');
  const structuredFindings = params.analysis.structuredFindings || [];
  const clarificationsFromAnalysis = params.analysis.clarificationQuestions || [];

  const noPatchResult = (
    reason: string,
    generationMethod: CandidatePatch['generationMethod'] = 'none',
    clarification?: string,
    validationStatus: CandidatePatch['validationStatus'] = 'no_change',
    validationReasons: string[] = []
  ) => {
    const candidatePatch: CandidatePatch = {
      candidateId: `cand_${crypto.randomUUID().slice(0, 10)}`,
      workflowId,
      attemptNumber,
      findingIds: structuredFindings.map((f) => f.findingId),
      originalSourceHash: origHash,
      candidateSourceHash: origHash,
      originalCode,
      proposedCode: originalCode,
      unifiedDiff: '',
      changedLines: [],
      explanation: reason,
      expectedBehavior:
        structuredFindings[0]?.rootCause.expectedBehavior ||
        'Original source preserved without unverified modifications.',
      potentialRisks: [],
      generationMethod,
      validationStatus,
      validationReasons,
      verificationStatus: structuredFindings.length > 0 ? 'no_candidate' : 'unverified',
      ...(clarification ? { clarificationRequested: clarification } : {}),
    };
    return {
      correctedCode: originalCode,
      changes: [],
      explanation: reason,
      candidatePatch,
      noCandidateReason: reason,
      ...(clarification ? { clarificationRequested: clarification } : {}),
    };
  };

  if (structuredFindings.length === 0 && params.analysis.problems.length === 0) {
    return noPatchResult('No actionable defect detected; original source left untouched.');
  }

  if (language.toLowerCase().trim() === 'python') {
    const { edits, risks, clarifications } = buildPythonDeterministicEdits(
      originalCode,
      structuredFindings,
      params.description
    );
    const combinedClarification = clarifications[0] || clarificationsFromAnalysis[0];

    if (edits.length === 0) {
      const reason = combinedClarification
        ? `Clarification needed before modifying code: ${combinedClarification}`
        : 'Identified potential risks or issues require human intent clarification; left source untouched to avoid inventing behavior.';
      return noPatchResult(reason, 'none', combinedClarification);
    }

    const { code: proposedCode, applied, skippedOverlaps } = applyNonOverlappingSpanEdits(
      originalCode,
      edits
    );

    const validation = validateCandidatePatch({
      language,
      originalCode,
      proposedCode,
      seenCandidateHashes: params.seenCandidateHashes,
      findings: structuredFindings,
    });

    if (!validation.valid) {
      const rejectReason = `Candidate patch rejected by validation (${validation.reasons.join(' ')}).`;
      return noPatchResult(
        rejectReason,
        'deterministic_ast',
        combinedClarification,
        validation.status,
        validation.reasons
      );
    }

    const diff = computeUnifiedDiff(originalCode, proposedCode, filePath);
    const candHash = computeSha256(proposedCode);
    const changes = applied.map((e) => e.description);
    const explanation =
      `Applied ${applied.length} targeted AST repair${applied.length === 1 ? '' : 's'}: ${changes.join('; ')}.` +
      (combinedClarification ? ` Note: ${combinedClarification}` : '');

    const candidatePatch: CandidatePatch = {
      candidateId: `cand_${crypto.randomUUID().slice(0, 10)}`,
      workflowId,
      attemptNumber,
      findingIds: Array.from(new Set(applied.map((a) => a.findingId).filter(Boolean) as string[])),
      originalSourceHash: origHash,
      candidateSourceHash: candHash,
      originalCode,
      proposedCode,
      unifiedDiff: diff.unifiedDiff,
      changedLines: diff.changedLines,
      explanation,
      expectedBehavior:
        structuredFindings.find((f) => f.repairable)?.rootCause.expectedBehavior ||
        'Resolves diagnosed static defects while preserving unrelated statements and signatures.',
      potentialRisks: [...risks, ...skippedOverlaps],
      generationMethod: 'deterministic_ast',
      validationStatus: 'valid',
      validationReasons: ['Passed Python AST syntax check and patch safety invariants.'],
      verificationStatus: 'unverified',
      ...(combinedClarification ? { clarificationRequested: combinedClarification } : {}),
    };

    return {
      correctedCode: proposedCode,
      changes,
      explanation,
      candidatePatch,
      ...(combinedClarification ? { clarificationRequested: combinedClarification } : {}),
    };
  }

  // Non-Python languages are handled via StaticAnalyzerFallback rules wrapped with validation + unifiedDiff
  return noPatchResult(
    'Non-Python deterministic candidate is delegating to language static rules.',
    'none'
  );
}

/**
 * Wraps any AI-proposed fix with strict Phase C2 validation, LCS diff generation,
 * SHA-256 hashing, syntax-regression detection, and CandidatePatch construction.
 */
export function finalizeAiCandidatePatch(params: {
  workflowId?: string;
  attemptNumber?: number;
  language: string;
  originalCode: string;
  proposedCode: string;
  changes: string[];
  explanation: string;
  expectedBehavior?: string;
  potentialRisks?: string[];
  analysis: AnalysisResult;
  seenCandidateHashes?: string[];
  filePath?: string;
}): {
  valid: boolean;
  correctedCode: string;
  changes: string[];
  explanation: string;
  candidatePatch: CandidatePatch;
} {
  const workflowId = params.workflowId || `wf_${crypto.randomUUID().slice(0, 8)}`;
  const attemptNumber = params.attemptNumber ?? 1;
  const origHash = computeSha256(params.originalCode);
  const filePath =
    params.filePath || (params.language.toLowerCase() === 'python' ? 'snippet.py' : 'snippet');

  const validation = validateCandidatePatch({
    language: params.language,
    originalCode: params.originalCode,
    proposedCode: params.proposedCode,
    seenCandidateHashes: params.seenCandidateHashes,
    findings: params.analysis.structuredFindings || [],
  });

  if (!validation.valid) {
    const verificationStatus: VerificationStatus =
      params.analysis.problems.length > 0 ? 'no_candidate' : 'unverified';
    return {
      valid: false,
      correctedCode: params.originalCode,
      changes: [],
      explanation: `AI candidate rejected (${validation.reasons.join(' ')}); kept original source untouched.`,
      candidatePatch: {
        candidateId: `cand_${crypto.randomUUID().slice(0, 10)}`,
        workflowId,
        attemptNumber,
        findingIds: (params.analysis.structuredFindings || []).map((f) => f.findingId),
        originalSourceHash: origHash,
        candidateSourceHash: origHash,
        originalCode: params.originalCode,
        proposedCode: params.originalCode,
        unifiedDiff: '',
        changedLines: [],
        explanation: `AI candidate rejected: ${validation.reasons.join(' ')}`,
        expectedBehavior: params.expectedBehavior || 'Unmodified source.',
        potentialRisks: params.potentialRisks || [],
        generationMethod: 'ai_assisted',
        validationStatus: validation.status,
        validationReasons: validation.reasons,
        verificationStatus,
      },
    };
  }

  const candHash = computeSha256(params.proposedCode);
  const diff = computeUnifiedDiff(params.originalCode, params.proposedCode, filePath);

  const candidatePatch: CandidatePatch = {
    candidateId: `cand_${crypto.randomUUID().slice(0, 10)}`,
    workflowId,
    attemptNumber,
    findingIds: (params.analysis.structuredFindings || []).map((f) => f.findingId),
    originalSourceHash: origHash,
    candidateSourceHash: candHash,
    originalCode: params.originalCode,
    proposedCode: params.proposedCode,
    unifiedDiff: diff.unifiedDiff,
    changedLines: diff.changedLines,
    explanation: params.explanation,
    expectedBehavior:
      params.expectedBehavior || 'Addresses diagnosed issue while preserving public API compatibility.',
    potentialRisks: params.potentialRisks || [],
    generationMethod: 'ai_assisted',
    validationStatus: 'valid',
    validationReasons: ['Passed AST syntax check, deduplication, and safety invariants.'],
    verificationStatus: 'unverified',
  };

  return {
    valid: true,
    correctedCode: params.proposedCode,
    changes: params.changes,
    explanation: params.explanation,
    candidatePatch,
  };
}
