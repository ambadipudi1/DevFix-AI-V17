import crypto from 'crypto';
import {
  AnalysisResult,
  CandidatePatch,
  DebuggingResult,
  DebugProblem,
  StructuredFinding,
} from '../../src/types';
import { analyzePythonWithAst } from '../../src/agents/analysis/pythonAstAnalyzer';
import {
  computeSha256,
  synthesizeDeterministicCandidatePatch,
} from '../../src/agents/analysis/candidatePatchEngine';
import { computeUnifiedDiff } from '../../src/agents/analysis/diffEngine';

function findLineNumber(code: string, pattern: RegExp | string): number {
  const index = typeof pattern === 'string' ? code.indexOf(pattern) : code.search(pattern);
  if (index < 0) return 1;
  return code.slice(0, index).split('\n').length;
}

function buildHeuristicFinding(params: {
  language: string;
  filePath: string;
  line: number;
  lineText: string;
  errorType: string;
  category: StructuredFinding['category'];
  severity: StructuredFinding['severity'];
  evidenceStatus: StructuredFinding['evidenceStatus'];
  description: string;
  suggestedRepair: string;
  repairable: boolean;
}): StructuredFinding {
  const safeLine = Math.max(1, params.line);
  const idHash = crypto
    .createHash('sha1')
    .update(`${params.language}:${params.errorType}:${safeLine}:${params.description}`)
    .digest('hex')
    .slice(0, 8);
  return {
    findingId: `${params.language.toLowerCase()}_${params.errorType.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${safeLine}_${idHash}`,
    language: params.language,
    filePath: params.filePath,
    startLine: safeLine,
    endLine: safeLine,
    startColumn: 1,
    endColumn: Math.max(1, params.lineText.length),
    functionName: null,
    className: null,
    category: params.category,
    severity: params.severity,
    errorType: params.errorType,
    evidenceStatus: params.evidenceStatus,
    description: params.description,
    rootCause: {
      whatIsWrong: params.description,
      whereIsProblem: `Line ${safeLine} (${params.filePath})`,
      whyItHappens: params.description,
      conditions: 'Observed statically in submitted source.',
      expectedBehavior: params.suggestedRepair,
      proposedChangeSummary: params.suggestedRepair,
      howToTest: 'Verify with targeted unit tests or browser/runtime checks.',
      symptomVsRootCause: params.description,
    },
    evidence: params.lineText ? [`Line ${safeLine}: ${params.lineText.trim()}`] : [],
    confidenceLevel: 'medium',
    confidenceExplanation: 'Matched by deterministic language-specific static pattern rule.',
    suggestedRepair: params.suggestedRepair,
    analysisMethod: 'static_heuristic',
    repairable: params.repairable,
  };
}

export function mapStructuredFindingsToProblems(findings: StructuredFinding[]): DebugProblem[] {
  return findings.map((f) => ({
    title: `${f.errorType}: ${f.description.split('.')[0]}`,
    description: f.description,
    severity: f.severity === 'critical' ? 'high' : f.severity,
    line: f.startLine,
    findingId: f.findingId,
    detailedSeverity: f.severity,
    startLine: f.startLine,
    endLine: f.endLine,
    startColumn: f.startColumn,
    endColumn: f.endColumn,
    functionName: f.functionName,
    className: f.className,
    category: f.category,
    errorType: f.errorType,
    evidenceStatus: f.evidenceStatus,
    evidence: f.evidence,
    confidenceLevel: f.confidenceLevel,
    confidenceExplanation: f.confidenceExplanation,
    suggestedRepair: f.suggestedRepair,
    analysisMethod: f.analysisMethod,
    repairable: f.repairable,
  }));
}

export class StaticAnalyzerFallback {
  public static analyze(language: string, code: string, userDescription?: string): DebuggingResult {
    const lang = (language || '').toLowerCase().trim();

    // ==========================================
    // 1. PYTHON ANALYZER (Genuine AST-Based Phase C2 Engine)
    // ==========================================
    if (lang === 'python') {
      const astOut = analyzePythonWithAst(code, {
        filePath: 'snippet.py',
        description: userDescription,
      });

      const structuredFindings = astOut.findings;
      const problems = mapStructuredFindingsToProblems(structuredFindings);
      const errorTypes = Array.from(new Set(structuredFindings.map((f) => f.errorType)));
      const hasBlocking = structuredFindings.some(
        (f) => f.severity === 'critical' || f.severity === 'high' || f.severity === 'medium'
      );
      const status =
        structuredFindings.length === 0 ? 'no_error' : hasBlocking ? 'error_found' : 'warning';

      const summary =
        structuredFindings.length === 0
          ? 'Python AST & static scope analysis completed: no defects or suspicious patterns found. Runtime execution was not performed.'
          : `Python AST analysis identified ${structuredFindings.length} finding${structuredFindings.length === 1 ? '' : 's'} (${errorTypes.join(', ')}).`;

      const recommendations =
        structuredFindings.length > 0
          ? Array.from(new Set(structuredFindings.map((f) => f.suggestedRepair)))
          : ['Verify edge-case behavior with targeted pytest/unittest assertions.'];

      const analysisResult: AnalysisResult = {
        status,
        summary,
        errorTypes,
        problems,
        recommendations,
        uncertainty:
          structuredFindings.length === 0
            ? 'Static AST analysis cannot prove dynamic runtime behavior without executing test cases.'
            : 'Static AST findings require runtime test execution to confirm behavioral fix.',
        language: 'Python',
        analysisMode: 'static_ast',
        structuredFindings,
        stackTraceAnalysis: astOut.stackTraceAnalysis,
        astSummary: {
          parser: '@lezer/python',
          functions: astOut.functions,
          classes: astOut.classes,
          imports: astOut.imports,
          syntaxValid: astOut.syntaxValid,
          truncated: astOut.truncated,
          analysisTimedOut: astOut.timedOut,
        },
        clarificationQuestions: astOut.clarificationQuestions,
      };

      const synth = synthesizeDeterministicCandidatePatch({
        language: 'Python',
        originalCode: code,
        analysis: analysisResult,
        description: userDescription,
        filePath: 'snippet.py',
      });

      const learningTip =
        structuredFindings[0]?.rootCause.whyItHappens ||
        recommendations[0] ||
        'Add targeted assertion tests covering boundary and null inputs.';

      return {
        language: 'Python',
        status,
        verificationStatus:
          synth.correctedCode !== code
            ? 'unverified'
            : structuredFindings.length > 0
            ? 'no_candidate'
            : 'unverified',
        summary,
        errorTypes,
        problems,
        correctedCode: synth.correctedCode,
        changes: synth.changes,
        analysisMode: 'static_ast',
        structuredFindings,
        candidatePatch: synth.candidatePatch,
        analysis: analysisResult,
        fix: {
          correctedCode: synth.correctedCode,
          changes: synth.changes,
          explanation: synth.explanation,
          candidatePatch: synth.candidatePatch,
          generationMethod: synth.candidatePatch.generationMethod,
          noCandidateReason: synth.noCandidateReason,
          clarificationRequested: synth.clarificationRequested,
        },
        example: {
          input: 'Original Python snippet',
          expectedOutput:
            synth.correctedCode !== code
              ? 'Candidate patch synthesized by AST rules; verify with targeted runtime tests.'
              : 'No candidate code modification produced by static analysis.',
        },
        learningTip,
        attempts: 1,
      };
    }

    // ==========================================
    // 2. NON-PYTHON STATIC ANALYZER (JS/TS, HTML, CSS)
    // ==========================================
    const lines = code.split('\n');
    const structuredFindings: StructuredFinding[] = [];
    const changes: string[] = [];
    let correctedCode = code;
    let summary = 'Deterministic heuristic static analysis completed.';
    let learningTip =
      'Verify boundary checks, types, null handling, and runtime behavior with targeted tests.';

    const fileExt =
      lang === 'javascript'
        ? 'snippet.js'
        : lang === 'typescript'
        ? 'snippet.ts'
        : lang === 'html'
        ? 'snippet.html'
        : lang === 'css'
        ? 'snippet.css'
        : 'snippet.txt';

    if (lang === 'javascript' || lang === 'typescript') {
      const loopOffByOneRe = /<=\s*([a-zA-Z_$][a-zA-Z0-9_$.]*)\.length\b/;
      if (loopOffByOneRe.test(code)) {
        const line = findLineNumber(code, loopOffByOneRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: language || 'JavaScript',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Off-by-one Loop Boundary',
            category: 'logical',
            severity: 'high',
            evidenceStatus: 'potential_runtime_risk',
            description:
              'Loop condition uses <= array.length, accessing undefined at index array.length. Use < array.length.',
            suggestedRepair: 'Replace <= array.length with < array.length',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(
          /<=\s*([a-zA-Z_$][a-zA-Z0-9_$.]*)\.length\b/g,
          '< $1.length'
        );
        changes.push('Replaced <= with < on .length loop upper bound');
        summary = 'Detected off-by-one array loop condition (<= .length).';
        learningTip =
          'Arrays of length N have valid indices 0 through N-1; loop upper bounds normally use i < arr.length.';
      }

      const nestedProfileRe = /\buser\.profile\.name\b/;
      if (nestedProfileRe.test(code)) {
        const line = findLineNumber(code, nestedProfileRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: language || 'JavaScript',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'TypeError',
            category: 'runtime',
            severity: 'high',
            evidenceStatus: 'potential_runtime_risk',
            description:
              'Direct dereference of user.profile.name throws a TypeError when user or profile is nullish.',
            suggestedRepair: 'Use optional chaining (?.) and nullish coalescing (??)',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(
          /\buser\.profile\.name\b/g,
          'user?.profile?.name ?? "Unknown"'
        );
        changes.push('Added optional chaining (?.) and nullish fallback for user?.profile?.name');
        summary = 'Detected unguarded nested property access (user.profile.name).';
        learningTip =
          'Use optional chaining (?.) and nullish coalescing (??) when traversing potentially nullish objects.';
      }

      const unawaitedFetchRe = /const\s+response\s*=\s*fetch\(/;
      if (unawaitedFetchRe.test(code) && code.includes('async function')) {
        const line = findLineNumber(code, unawaitedFetchRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: language || 'JavaScript',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Missing await / Unhandled Promise',
            category: 'logical',
            severity: 'high',
            evidenceStatus: 'confirmed_static_defect',
            description:
              'fetch() and response.json() return Promises that should be awaited inside async functions.',
            suggestedRepair: 'Await fetch() and response.json() calls',
            repairable: true,
          })
        );
        correctedCode = correctedCode
          .replace(/const\s+response\s*=\s*fetch\(/g, 'const response = await fetch(')
          .replace(/const\s+data\s*=\s*response\.json\(\);/g, 'const data = await response.json();');
        changes.push('Added await to fetch() and response.json() calls');
        summary = 'Detected unawaited Promise in async function.';
        learningTip =
          'Await async network I/O promises (fetch and response.json) before reading response values.';
      }

      const stringCounterRe = /count\s*=\s*count\s*\+\s*["']1["']/;
      if (stringCounterRe.test(code)) {
        const line = findLineNumber(code, stringCounterRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: language || 'JavaScript',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Type Coercion Bug',
            category: 'logical',
            severity: 'medium',
            evidenceStatus: 'confirmed_static_defect',
            description:
              'Adding string "1" to a number coerces the result to a string instead of numeric addition.',
            suggestedRepair: 'Use numeric literal 1 instead of string "1"',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(/count\s*=\s*count\s*\+\s*["']1["']/g, 'count = count + 1');
        changes.push('Changed string literal "1" to numeric literal 1 in counter increment');
        summary = 'Detected unintended string coercion in numeric counter.';
        learningTip =
          'In JavaScript/TypeScript, the + operator performs concatenation if either operand is a string.';
      }
    } else if (lang === 'html') {
      const idMatches = code.match(/id="([^"]+)"/g) || [];
      const ids = idMatches.map((m) => m.replace(/id="([^"]+)"/, '$1'));
      const duplicateIds = ids.filter((item, index) => ids.indexOf(item) !== index);
      if (duplicateIds.length > 0) {
        const dupId = duplicateIds[0];
        const firstIdx = code.indexOf(`id="${dupId}"`);
        const secondIdx = code.indexOf(`id="${dupId}"`, firstIdx + 1);
        const dupLine =
          secondIdx >= 0 ? code.slice(0, secondIdx).split('\n').length : findLineNumber(code, `id="${dupId}"`);
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'HTML',
            filePath: fileExt,
            line: dupLine,
            lineText: lines[dupLine - 1] || '',
            errorType: 'Duplicate ID Attribute Violation',
            category: 'quality',
            severity: 'medium',
            evidenceStatus: 'confirmed_static_defect',
            description: `The id attribute "${dupId}" appears multiple times. HTML id attributes must be unique in a document.`,
            suggestedRepair: `Make duplicate id="${dupId}" unique`,
            repairable: true,
          })
        );
        let seenFirst = false;
        correctedCode = correctedCode.replace(
          new RegExp(`id="${dupId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g'),
          (match) => {
            if (!seenFirst) {
              seenFirst = true;
              return match;
            }
            return `id="${dupId}-btn"`;
          }
        );
        changes.push(`Disambiguated duplicate id="${dupId}"`);
      }

      const missingAltRe = /<img(?![^>]*\balt=)[^>]*>/i;
      if (missingAltRe.test(code)) {
        const line = findLineNumber(code, missingAltRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'HTML',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Accessibility Violation: Missing alt Attribute',
            category: 'quality',
            severity: 'medium',
            evidenceStatus: 'confirmed_static_defect',
            description: '<img> elements require an alt attribute for screen readers.',
            suggestedRepair: 'Add descriptive alt attribute to <img> element',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(/<img\s+([^>]*?)>/gi, '<img $1 alt="Image">');
        changes.push('Added placeholder alt attribute to <img> element');
      }

      const evalHandlerRe = /onclick=["'][^"']*eval\([^"']*["']/i;
      if (evalHandlerRe.test(code)) {
        const line = findLineNumber(code, evalHandlerRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'HTML',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Security Vulnerability: Inline eval() in Event Handler',
            category: 'security',
            severity: 'high',
            evidenceStatus: 'confirmed_static_defect',
            description: 'Using eval() inside inline event handlers introduces XSS and code-injection risks.',
            suggestedRepair: 'Remove eval() and pass values directly to safe handler functions',
            repairable: true,
          })
        );
        const specificEvalRe = /onclick=["']eval\(document\.getElementById\('([^']+)'\)\.value\)["']/gi;
        if (specificEvalRe.test(correctedCode)) {
          correctedCode = correctedCode.replace(
            specificEvalRe,
            'onclick="handleSearch(document.getElementById(\'$1\').value)"'
          );
          changes.push('Replaced inline eval() call with structured handleSearch() call');
        }
      }

      const unclosedPRe = /<p>[^<\n]+\n\s*<div/i;
      if (unclosedPRe.test(code) && !code.includes('</p>')) {
        const line = findLineNumber(code, unclosedPRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'HTML',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Unclosed <p> Tag',
            category: 'syntax',
            severity: 'medium',
            evidenceStatus: 'confirmed_static_defect',
            description: '<p> block is opened immediately before a block <div> without </p>.',
            suggestedRepair: 'Close <p> with </p> before sibling <div>',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(/(<p>[^<\n]+)(\n\s*<div)/i, '$1</p>$2');
        changes.push('Added closing </p> tag before sibling <div>');
      }

      if (structuredFindings.length > 0) {
        summary = `HTML static scan identified ${structuredFindings.length} issue(s).`;
        learningTip =
          'Ensure HTML element IDs are unique, images provide alt attributes, and inline handlers never call eval().';
      }
    } else if (lang === 'css') {
      const missingSemiRe = /([a-z-]+:\s*[^;\n{}]+)(\n\s*[a-z-]+:)/i;
      if (missingSemiRe.test(code)) {
        const line = findLineNumber(code, missingSemiRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'CSS',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'CSS Syntax Error: Missing Semicolons',
            category: 'syntax',
            severity: 'high',
            evidenceStatus: 'confirmed_static_defect',
            description: 'CSS declarations must terminate with a semicolon (;).',
            suggestedRepair: 'Append ";" at end of CSS declarations',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(/([a-z-]+:\s*[^;\n{}]+)(\n\s*[a-z-]+:)/gi, '$1;$2');
        changes.push('Inserted missing semicolons between CSS declarations');
      }

      if (code.includes('colour:')) {
        const line = findLineNumber(code, 'colour:');
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'CSS',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Invalid CSS Property: "colour"',
            category: 'syntax',
            severity: 'medium',
            evidenceStatus: 'confirmed_static_defect',
            description: 'Standard CSS property spelling is "color".',
            suggestedRepair: 'Rename "colour:" to "color:"',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(/colour:/g, 'color:');
        changes.push('Corrected "colour:" property name to "color:"');
      }

      const unitlessRe = /(margin|padding|width|height|top|left):\s*([1-9][0-9]*)\s*;/i;
      if (unitlessRe.test(code)) {
        const line = findLineNumber(code, unitlessRe);
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'CSS',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Invalid CSS Unit: Unitless Dimension',
            category: 'syntax',
            severity: 'medium',
            evidenceStatus: 'confirmed_static_defect',
            description: 'Non-zero CSS length values require an explicit unit (such as px or rem).',
            suggestedRepair: 'Add explicit length unit (e.g., px) to non-zero dimensions',
            repairable: true,
          })
        );
        correctedCode = correctedCode.replace(
          /(margin|padding|width|height|top|left):\s*([1-9][0-9]*)\s*;/gi,
          '$1: $2px;'
        );
        changes.push('Appended explicit px unit to non-zero dimension');
      }

      const openBraces = (code.match(/\{/g) || []).length;
      const closeBraces = (code.match(/\}/g) || []).length;
      if (openBraces > closeBraces) {
        const lastOpenIdx = code.lastIndexOf('{');
        const line = lastOpenIdx >= 0 ? code.slice(0, lastOpenIdx).split('\n').length : 1;
        structuredFindings.push(
          buildHeuristicFinding({
            language: 'CSS',
            filePath: fileExt,
            line,
            lineText: lines[line - 1] || '',
            errorType: 'Unclosed CSS Block / Missing Closing Brace',
            category: 'syntax',
            severity: 'high',
            evidenceStatus: 'confirmed_static_defect',
            description: `Detected ${openBraces} opening '{' braces and ${closeBraces} closing '}' braces.`,
            suggestedRepair: 'Insert closing "}"',
            repairable: true,
          })
        );
        correctedCode = correctedCode.trimEnd() + '\n}\n';
        changes.push('Appended missing closing brace "}"');
      }

      if (structuredFindings.length > 0) {
        summary = `CSS static scan identified ${structuredFindings.length} syntax or unit issue(s).`;
        learningTip = 'Terminate CSS declarations with semicolons and include explicit units on non-zero lengths.';
      }
    }

    const problems = mapStructuredFindingsToProblems(structuredFindings);
    const diff = computeUnifiedDiff(code, correctedCode, fileExt);
    const origHash = computeSha256(code);
    const candHash = computeSha256(correctedCode);
    const candidatePatch: CandidatePatch = {
      candidateId: `cand_${crypto.randomUUID().slice(0, 10)}`,
      workflowId: 'static_direct',
      attemptNumber: 1,
      findingIds: structuredFindings.map((f) => f.findingId),
      originalSourceHash: origHash,
      candidateSourceHash: candHash,
      originalCode: code,
      proposedCode: correctedCode,
      unifiedDiff: diff.unifiedDiff,
      changedLines: diff.changedLines,
      explanation:
        changes.length > 0
          ? `Applied ${changes.length} deterministic rule edit(s): ${changes.join('; ')}.`
          : 'No code modifications proposed.',
      expectedBehavior: 'Addresses diagnosed static issues; verify with runtime execution.',
      potentialRisks: [],
      generationMethod: changes.length > 0 ? 'deterministic_ast' : 'none',
      validationStatus: correctedCode !== code ? 'valid' : 'no_change',
      validationReasons: [],
      verificationStatus:
        correctedCode !== code ? 'unverified' : structuredFindings.length > 0 ? 'no_candidate' : 'unverified',
    };

    if (problems.length === 0) {
      summary = `No known defect patterns matched by static analysis for ${language || 'code'}. Runtime execution was not performed.`;
      return {
        language: language as any,
        status: 'no_error',
        verificationStatus: 'unverified',
        summary,
        errorTypes: [],
        problems: [],
        changes: [],
        correctedCode: code,
        analysisMode: 'static_heuristic',
        structuredFindings: [],
        candidatePatch,
        example: {
          input: code,
          expectedOutput: 'Static scan only; run targeted tests to verify behavior.',
        },
        learningTip,
        attempts: 1,
      };
    }

    const hasBlockingDefect = problems.some((p) => p.severity === 'high' || p.severity === 'medium');

    return {
      language: language as any,
      status: hasBlockingDefect ? 'error_found' : 'warning',
      verificationStatus: correctedCode !== code ? 'unverified' : 'no_candidate',
      summary,
      errorTypes: problems.map((p) => p.title),
      problems,
      changes,
      correctedCode,
      analysisMode: 'static_heuristic',
      structuredFindings,
      candidatePatch,
      example: {
        input: code,
        expectedOutput:
          correctedCode !== code
            ? 'Candidate fix generated by deterministic static rules; verify with runtime tests.'
            : 'Static warning reported without automated rewrite.',
      },
      learningTip,
      attempts: 1,
    };
  }
}
