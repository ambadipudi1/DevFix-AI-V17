import { DebuggingResult, DebugProblem } from '../../src/types';

function findLineNumber(code: string, pattern: RegExp | string): number {
  const index = typeof pattern === 'string' ? code.indexOf(pattern) : code.search(pattern);
  if (index < 0) return 1;
  return code.slice(0, index).split('\n').length;
}

export class StaticAnalyzerFallback {
  public static analyze(language: string, code: string, _userDescription?: string): DebuggingResult {
    const lang = (language || '').toLowerCase().trim();
    const problems: DebugProblem[] = [];
    const changes: string[] = [];
    let correctedCode = code;
    let summary = 'Limited heuristic static analysis completed.';
    let learningTip =
      'Verify boundary checks, types, null handling, and runtime behavior with targeted tests.';

    // ==========================================
    // 1. PYTHON ANALYZER
    // ==========================================
    if (lang === 'python') {
      const offByOneMatch = /range\(\s*len\(([^)]+)\)\s*\+\s*1\s*\)/;
      if (offByOneMatch.test(code)) {
        problems.push({
          line: findLineNumber(code, offByOneMatch),
          title: 'IndexError: list index out of range',
          description:
            'range(len(...) + 1) iterates one step past the end of the sequence. Use range(len(...)) or iterate directly.',
          severity: 'high',
        });
        correctedCode = correctedCode.replace(
          /range\(\s*len\(([^)]+)\)\s*\+\s*1\s*\)/g,
          'range(len($1))'
        );
        changes.push('Removed "+ 1" from range(len(...)) upper bound to prevent IndexError');
        summary = 'Detected off-by-one loop boundary in range(len(...) + 1).';
        learningTip =
          'Python sequences are 0-indexed. A list of length N has valid indices 0 through N-1, which range(N) produces.';
      }

      const missingColonRe = /^([ \t]*def\s+[a-zA-Z_][a-zA-Z0-9_]*\s*\([^()\n]*\))\s*$/m;
      if (missingColonRe.test(correctedCode)) {
        problems.push({
          line: findLineNumber(code, missingColonRe),
          title: 'SyntaxError: expected ":" in function definition',
          description: 'Python def header must end with a colon (:).',
          severity: 'high',
        });
        correctedCode = correctedCode.replace(missingColonRe, '$1:');
        changes.push('Appended missing colon (:) to Python function definition header');
        summary = 'Detected missing colon in Python function definition header.';
        learningTip =
          'In Python, compound statement headers such as def, if, for, while, and class must end with a colon (:).';
      }

      const zeroDivRe = /\/\s*0(?![0-9.])/;
      if (zeroDivRe.test(code)) {
        problems.push({
          line: findLineNumber(code, zeroDivRe),
          title: 'ZeroDivisionError: literal division by zero',
          description:
            'Dividing by literal 0 raises ZeroDivisionError at runtime. Handle zero denominators explicitly rather than substituting an arbitrary divisor.',
          severity: 'high',
        });
        // Do not rewrite / 0 to / 1 because altering arithmetic semantics without domain context is unsafe.
        if (changes.length === 0) {
          summary =
            'Detected literal division by zero; left arithmetic unrewritten pending explicit denominator guard.';
          learningTip =
            'Guard division expressions with an explicit zero check (if denominator == 0: ...) based on intended domain behavior.';
        }
      }
    }

    // ==========================================
    // 2. JAVASCRIPT & TYPESCRIPT ANALYZER
    // ==========================================
    else if (lang === 'javascript' || lang === 'typescript') {
      const loopOffByOneRe = /<=\s*([a-zA-Z_$][a-zA-Z0-9_$.]*)\.length\b/;
      if (loopOffByOneRe.test(code)) {
        problems.push({
          line: findLineNumber(code, loopOffByOneRe),
          title: 'Array index out-of-bounds (Off-by-one)',
          description:
            'Loop condition uses <= array.length, accessing undefined at index array.length. Use < array.length.',
          severity: 'high',
        });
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
        problems.push({
          line: findLineNumber(code, nestedProfileRe),
          title: 'TypeError: Cannot read properties of undefined',
          description:
            'Direct dereference of user.profile.name throws a TypeError when user or profile is nullish.',
          severity: 'high',
        });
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
        problems.push({
          line: findLineNumber(code, unawaitedFetchRe),
          title: 'Unhandled Promise / Missing await',
          description:
            'fetch() and response.json() return Promises that should be awaited inside async functions.',
          severity: 'high',
        });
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
        problems.push({
          line: findLineNumber(code, stringCounterRe),
          title: 'Type Coercion Bug: String Concatenation',
          description:
            'Adding string "1" to a number coerces the result to a string instead of numeric addition.',
          severity: 'medium',
        });
        correctedCode = correctedCode.replace(/count\s*=\s*count\s*\+\s*["']1["']/g, 'count = count + 1');
        changes.push('Changed string literal "1" to numeric literal 1 in counter increment');
        summary = 'Detected unintended string coercion in numeric counter.';
        learningTip =
          'In JavaScript/TypeScript, the + operator performs concatenation if either operand is a string.';
      }
    }

    // ==========================================
    // 3. HTML ANALYZER
    // ==========================================
    else if (lang === 'html') {
      const idMatches = code.match(/id="([^"]+)"/g) || [];
      const ids = idMatches.map((m) => m.replace(/id="([^"]+)"/, '$1'));
      const duplicateIds = ids.filter((item, index) => ids.indexOf(item) !== index);
      if (duplicateIds.length > 0) {
        const dupId = duplicateIds[0];
        const firstIdx = code.indexOf(`id="${dupId}"`);
        const secondIdx = code.indexOf(`id="${dupId}"`, firstIdx + 1);
        const dupLine =
          secondIdx >= 0 ? code.slice(0, secondIdx).split('\n').length : findLineNumber(code, `id="${dupId}"`);
        problems.push({
          line: dupLine,
          title: 'Duplicate ID Attribute Violation',
          description: `The id attribute "${dupId}" appears multiple times. HTML id attributes must be unique in a document.`,
          severity: 'medium',
        });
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
        problems.push({
          line: findLineNumber(code, missingAltRe),
          title: 'Accessibility Violation: Missing alt Attribute',
          description: '<img> elements require an alt attribute for screen readers.',
          severity: 'medium',
        });
        correctedCode = correctedCode.replace(/<img\s+([^>]*?)>/gi, '<img $1 alt="Image">');
        changes.push('Added placeholder alt attribute to <img> element');
      }

      const evalHandlerRe = /onclick=["'][^"']*eval\([^"']*["']/i;
      if (evalHandlerRe.test(code)) {
        problems.push({
          line: findLineNumber(code, evalHandlerRe),
          title: 'Security Vulnerability: Inline eval() in Event Handler',
          description: 'Using eval() inside inline event handlers introduces XSS and code-injection risks.',
          severity: 'high',
        });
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
        problems.push({
          line: findLineNumber(code, unclosedPRe),
          title: 'Unclosed <p> Tag',
          description: '<p> block is opened immediately before a block <div> without </p>.',
          severity: 'medium',
        });
        correctedCode = correctedCode.replace(/(<p>[^<\n]+)(\n\s*<div)/i, '$1</p>$2');
        changes.push('Added closing </p> tag before sibling <div>');
      }

      if (problems.length > 0) {
        summary = `Limited HTML heuristic scan identified ${problems.length} issue(s).`;
        learningTip =
          'Ensure HTML element IDs are unique, images provide alt attributes, and inline handlers never call eval().';
      }
    }

    // ==========================================
    // 4. CSS ANALYZER
    // ==========================================
    else if (lang === 'css') {
      const missingSemiRe = /([a-z-]+:\s*[^;\n{}]+)(\n\s*[a-z-]+:)/i;
      if (missingSemiRe.test(code)) {
        problems.push({
          line: findLineNumber(code, missingSemiRe),
          title: 'CSS Syntax Error: Missing Semicolons',
          description: 'CSS declarations must terminate with a semicolon (;).',
          severity: 'high',
        });
        correctedCode = correctedCode.replace(/([a-z-]+:\s*[^;\n{}]+)(\n\s*[a-z-]+:)/gi, '$1;$2');
        changes.push('Inserted missing semicolons between CSS declarations');
      }

      if (code.includes('colour:')) {
        problems.push({
          line: findLineNumber(code, 'colour:'),
          title: 'Invalid CSS Property: "colour"',
          description: 'Standard CSS property spelling is "color".',
          severity: 'medium',
        });
        correctedCode = correctedCode.replace(/colour:/g, 'color:');
        changes.push('Corrected "colour:" property name to "color:"');
      }

      const unitlessRe = /(margin|padding|width|height|top|left):\s*([1-9][0-9]*)\s*;/i;
      if (unitlessRe.test(code)) {
        problems.push({
          line: findLineNumber(code, unitlessRe),
          title: 'Invalid CSS Unit: Unitless Dimension',
          description: 'Non-zero CSS length values require an explicit unit (such as px or rem).',
          severity: 'medium',
        });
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
        problems.push({
          line,
          title: 'Unclosed CSS Block / Missing Closing Brace',
          description: `Detected ${openBraces} opening '{' braces and ${closeBraces} closing '}' braces.`,
          severity: 'high',
        });
        correctedCode = correctedCode.trimEnd() + '\n}\n';
        changes.push('Appended missing closing brace "}"');
      }

      if (problems.length > 0) {
        summary = `Limited CSS heuristic scan identified ${problems.length} syntax or unit issue(s).`;
        learningTip = 'Terminate CSS declarations with semicolons and include explicit units on non-zero lengths.';
      }
    }

    // No known defect patterns matched — leave input completely untouched and avoid claiming verification
    if (problems.length === 0) {
      summary = `No known defect patterns matched by limited heuristic static analysis for ${language || 'code'}. Runtime execution was not performed by the static scanner.`;
      return {
        language: language as any,
        status: 'no_error',
        summary,
        errorTypes: [],
        problems: [],
        changes: [],
        correctedCode: code,
        example: {
          input: code,
          expectedOutput: 'Static heuristic scan only; run targeted tests to verify behavior.',
        },
        learningTip,
        attempts: 1,
      };
    }

    const hasBlockingDefect = problems.some((p) => p.severity === 'high' || p.severity === 'medium');

    return {
      language: language as any,
      status: hasBlockingDefect ? 'error_found' : 'warning',
      summary,
      errorTypes: problems.map((p) => p.title),
      problems,
      changes,
      correctedCode,
      example: {
        input: code,
        expectedOutput:
          correctedCode !== code
            ? 'Candidate fix generated by limited heuristic rules; verify with runtime tests.'
            : 'Heuristic warning reported without automated rewrite.',
      },
      learningTip,
      attempts: 1,
    };
  }
}
