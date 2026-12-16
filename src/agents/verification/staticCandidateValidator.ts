import { parser } from '@lezer/python';
import {
  AnalysisResult,
  StaticCandidateValidationCheck,
  StaticCandidateValidationReport,
  StructuredFinding,
} from '../../types';
import { analyzePythonWithAst } from '../analysis/pythonAstAnalyzer';
import { computeSha256 } from '../analysis/candidatePatchEngine';

function checkBalancedDelimiters(code: string, isPython: boolean): { balanced: boolean; reason?: string } {
  const stack: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let escapeNext = false;

  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    const next = code[i + 1];

    if (escapeNext) {
      escapeNext = false;
      continue;
    }

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inSingle || inDouble) {
      if (ch === '\\') {
        escapeNext = true;
        continue;
      }
      if (inSingle && ch === "'") inSingle = false;
      else if (inDouble && ch === '"') inDouble = false;
      continue;
    }

    if (isPython && ch === '#') {
      inLineComment = true;
      continue;
    }
    if (!isPython && ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (!isPython && ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') {
      stack.push(ch);
    } else if (ch === ')' || ch === ']' || ch === '}') {
      const top = stack.pop();
      const expected = ch === ')' ? '(' : ch === ']' ? '[' : '{';
      if (top !== expected) {
        return { balanced: false, reason: `Unmatched closing delimiter "${ch}".` };
      }
    }
  }

  if (stack.length > 0) {
    return { balanced: false, reason: `Unclosed opening delimiter "${stack[stack.length - 1]}".` };
  }
  return { balanced: true };
}

function countPythonAstErrors(code: string): number {
  const tree = parser.parse(code);
  let errs = 0;
  const cursor = tree.cursor();
  do {
    if (cursor.node.type.isError) errs++;
  } while (cursor.next());
  return errs;
}

function isBlockingFinding(f: StructuredFinding): boolean {
  return f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium';
}

function findingSignatureKey(f: StructuredFinding): string {
  return `${f.errorType}::${f.functionName || ''}::${f.category}`;
}

export function validateCandidateStatically(params: {
  language: string;
  originalCode: string;
  candidateCode: string;
  analysis?: AnalysisResult;
  priorAttemptHashes?: string[];
}): StaticCandidateValidationReport {
  const {
    language,
    originalCode,
    candidateCode,
    analysis,
    priorAttemptHashes = [],
  } = params;
  const lang = (language || '').toLowerCase().trim();
  const isPython = lang === 'python';
  const checks: StaticCandidateValidationCheck[] = [];

  // 1. Candidate non-empty
  const nonEmpty = Boolean(candidateCode && candidateCode.trim().length > 0);
  checks.push({
    id: 'candidate_non_empty',
    label: 'Candidate Non-Empty',
    passed: nonEmpty,
    details: nonEmpty
      ? 'Candidate source is non-empty.'
      : 'Candidate source is empty or whitespace-only.',
  });

  // 2. Not duplicate of a prior attempt
  const candHash = computeSha256(candidateCode || '');
  const isDup = priorAttemptHashes.includes(candHash);
  checks.push({
    id: 'not_duplicate',
    label: 'Distinct Candidate Hash',
    passed: !isDup,
    details: isDup
      ? `Candidate SHA-256 (${candHash.slice(0, 12)}) duplicates a previously tested attempt.`
      : `Unique candidate hash (${candHash.slice(0, 12)}).`,
  });

  // 3. Syntax Validity
  let syntaxValid = true;
  let syntaxDetails = 'Delimiters and structural syntax passed validation.';
  if (!nonEmpty) {
    syntaxValid = false;
    syntaxDetails = 'Empty source cannot pass syntax validation.';
  } else if (isPython) {
    const astErrCount = countPythonAstErrors(candidateCode);
    const delims = checkBalancedDelimiters(candidateCode, true);
    syntaxValid = astErrCount === 0 && delims.balanced;
    syntaxDetails = syntaxValid
      ? 'Candidate parsed cleanly with @lezer/python AST (0 parse error nodes).'
      : `Python AST reported ${astErrCount} error node(s)${delims.reason ? ` (${delims.reason})` : ''}.`;
  } else if (lang === 'javascript' || lang === 'typescript' || lang === 'css' || lang === 'java' || lang === 'c' || lang === 'cpp' || lang === 'c++') {
    const delims = checkBalancedDelimiters(candidateCode, false);
    syntaxValid = delims.balanced;
    syntaxDetails = syntaxValid
      ? `Balanced delimiters verified for ${language}.`
      : delims.reason || `Unbalanced delimiters detected in ${language} candidate.`;
  }
  checks.push({
    id: 'syntax_validity',
    label: 'AST / Structural Syntax Validity',
    passed: syntaxValid,
    details: syntaxDetails,
  });

  // 4. Silent Exception Suppression Check
  let noSilentSuppression = true;
  let suppressionDetails = 'No broad error-suppression wrappers introduced.';
  if (isPython) {
    const origBare = (
      originalCode.match(/except(?:\s+(?:Exception|BaseException))?\s*:\s*\n\s*(?:pass|return\s+None)\b/g) || []
    ).length;
    const candBare = (
      candidateCode.match(/except(?:\s+(?:Exception|BaseException))?\s*:\s*\n\s*(?:pass|return\s+None)\b/g) || []
    ).length;
    if (candBare > origBare) {
      noSilentSuppression = false;
      suppressionDetails = 'Candidate introduced silent try/except pass or return None suppression without fixing root cause.';
    }
  } else if (lang === 'javascript' || lang === 'typescript') {
    const origEmptyCatch = (originalCode.match(/catch\s*(?:\([^)]*\))?\s*\{\s*\}/g) || []).length;
    const candEmptyCatch = (candidateCode.match(/catch\s*(?:\([^)]*\))?\s*\{\s*\}/g) || []).length;
    if (candEmptyCatch > origEmptyCatch) {
      noSilentSuppression = false;
      suppressionDetails = 'Candidate introduced an empty catch {} block suppressing runtime errors.';
    }
  }
  checks.push({
    id: 'no_silent_suppression',
    label: 'No Silent Error Suppression',
    passed: noSilentSuppression,
    details: suppressionDetails,
  });

  // 5. Re-analyze original vs candidate to compute resolved findings & regressions
  let origAst: ReturnType<typeof analyzePythonWithAst> | null = null;
  let candAst: ReturnType<typeof analyzePythonWithAst> | null = null;
  if (isPython && nonEmpty) {
    origAst = analyzePythonWithAst(originalCode);
    candAst = analyzePythonWithAst(candidateCode);
  }

  // API / Function signature preservation
  let apiPreserved = true;
  let apiDetails = 'Top-level function signatures preserved.';
  if (isPython && origAst && candAst && origAst.syntaxValid) {
    const missingFns = origAst.functions.filter((fn) => !candAst!.functions.includes(fn));
    if (missingFns.length > 0) {
      apiPreserved = false;
      apiDetails = `Missing previously defined function(s): ${missingFns.join(', ')}.`;
    }
  } else if ((lang === 'javascript' || lang === 'typescript') && nonEmpty) {
    const extractNames = (src: string) =>
      Array.from(src.matchAll(/function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/g)).map((m) => m[1]);
    const origFns = extractNames(originalCode);
    const candFns = extractNames(candidateCode);
    const missing = origFns.filter((fn) => !candFns.includes(fn));
    if (missing.length > 0) {
      apiPreserved = false;
      apiDetails = `Missing previously defined function(s): ${missing.join(', ')}.`;
    }
  }
  checks.push({
    id: 'api_signature_preserved',
    label: 'API / Signature Preservation',
    passed: apiPreserved,
    details: apiDetails,
  });

  // 6. No new static regressions introduced
  let newlyIntroducedCount = 0;
  const newIssueDescriptions: string[] = [];
  if (isPython && origAst && candAst) {
    const origSigCounts = new Map<string, number>();
    for (const f of origAst.findings) {
      const k = findingSignatureKey(f);
      origSigCounts.set(k, (origSigCounts.get(k) || 0) + 1);
    }
    const candSigSeen = new Map<string, number>();
    for (const f of candAst.findings) {
      if (!isBlockingFinding(f)) continue;
      const k = findingSignatureKey(f);
      const countSoFar = (candSigSeen.get(k) || 0) + 1;
      candSigSeen.set(k, countSoFar);
      const origCount = origSigCounts.get(k) || 0;
      if (countSoFar > origCount) {
        newlyIntroducedCount++;
        newIssueDescriptions.push(`${f.errorType} on line ${f.startLine}: ${f.description}`);
      }
    }
  }
  const noRegressions = newlyIntroducedCount === 0;
  checks.push({
    id: 'no_regressions_introduced',
    label: 'No New Static Regressions',
    passed: noRegressions,
    details: noRegressions
      ? 'Candidate introduces zero new static AST defects.'
      : `Introduced ${newlyIntroducedCount} new static defect(s): ${newIssueDescriptions[0]}`,
  });

  // 7. Defect resolution verification
  const inputFindings = analysis?.structuredFindings || [];
  const repairableBlockingInput = inputFindings.filter(
    (f) => f.repairable && isBlockingFinding(f)
  );
  const resolvedFindingIds: string[] = [];
  let remainingFindingsCount = 0;
  let remainingBlockingDefects = 0;

  if (isPython && candAst) {
    const candSigs = new Set(candAst.findings.map(findingSignatureKey));
    const candBlocking = candAst.findings.filter(isBlockingFinding);
    remainingFindingsCount = candAst.findings.length;
    remainingBlockingDefects = candBlocking.length;

    for (const f of inputFindings) {
      if (!candSigs.has(findingSignatureKey(f))) {
        resolvedFindingIds.push(f.findingId);
      }
    }
  } else {
    if (originalCode.trim() !== candidateCode.trim()) {
      for (const f of inputFindings) {
        resolvedFindingIds.push(f.findingId);
      }
    } else if (repairableBlockingInput.length > 0) {
      remainingBlockingDefects = repairableBlockingInput.length;
      remainingFindingsCount = inputFindings.length;
    }
  }

  const hasRemainingRepairableAstDefect =
    isPython && candAst
      ? repairableBlockingInput.some((origF) =>
          candAst!.findings.some((cf) => findingSignatureKey(cf) === findingSignatureKey(origF))
        )
      : false;

  const defectResolved = !hasRemainingRepairableAstDefect;
  checks.push({
    id: 'defect_resolution',
    label: 'Diagnosed Defect Resolution',
    passed: defectResolved,
    details: defectResolved
      ? resolvedFindingIds.length > 0
        ? `Resolved ${resolvedFindingIds.length} diagnosed static finding(s).`
        : repairableBlockingInput.length === 0
        ? 'No unresolved repairable static blocking defects in candidate.'
        : 'Candidate addresses diagnosed defects.'
      : `Repairable blocking defect still present in candidate (${remainingBlockingDefects} blocking finding(s) remain).`,
  });

  const passed = checks.every((c) => c.passed);
  const failedChecks = checks.filter((c) => !c.passed).map((c) => c.label);
  const summary = passed
    ? `Static candidate validation passed all ${checks.length} checks${
        resolvedFindingIds.length > 0 ? ` (${resolvedFindingIds.length} defect(s) resolved)` : ''
      }.`
    : `Static candidate validation failed: ${failedChecks.join(', ')}.`;

  return {
    passed,
    syntaxValid,
    resolvedFindingIds,
    remainingFindingsCount,
    remainingBlockingDefects,
    newlyIntroducedFindingsCount: newlyIntroducedCount,
    checks,
    summary,
  };
}
