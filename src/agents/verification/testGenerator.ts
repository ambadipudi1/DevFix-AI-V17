import { parser } from '@lezer/python';
import type { SyntaxNode } from '@lezer/common';
import {
  AnalysisResult,
  GeneratedTestCase,
  GeneratedTestSuite,
} from '../../types';

interface ExtractedFunctionMeta {
  name: string;
  params: Array<{
    name: string;
    hasDefault: boolean;
    defaultText?: string;
    likelyList: boolean;
    likelyNumber: boolean;
    likelyString: boolean;
  }>;
  bodyText: string;
  hasReturn: boolean;
  hasSwapPattern: boolean;
  usesSubscriptNext: boolean;
  mutatesParam: boolean;
  arithmeticOp?: '+' | '-' | '*' | '/';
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

function extractPythonFunctions(code: string): ExtractedFunctionMeta[] {
  const tree = parser.parse(code);
  const out: ExtractedFunctionMeta[] = [];
  const cursor = tree.cursor();

  do {
    const n = cursor.node;
    if (n.type.name === 'FunctionDefinition') {
      const nameNode = n.getChild('VariableName');
      const fnName = nameNode ? code.slice(nameNode.from, nameNode.to).trim() : '';
      if (!fnName || fnName.startsWith('__')) continue;

      const paramList = n.getChild('ParamList');
      const bodyNode = n.getChild('Body');
      const bodyText = bodyNode ? code.slice(bodyNode.from, bodyNode.to) : '';

      const params: ExtractedFunctionMeta['params'] = [];
      if (paramList) {
        const pChildren = getChildren(paramList);
        for (let i = 0; i < pChildren.length; i++) {
          const ch = pChildren[i];
          if (ch.type.name !== 'VariableName') continue;
          const pName = code.slice(ch.from, ch.to).trim();
          if (pName === 'self' || pName === 'cls') continue;

          let hasDefault = false;
          let defaultText: string | undefined;
          if (
            i + 2 < pChildren.length &&
            pChildren[i + 1].type.name === 'AssignOp'
          ) {
            hasDefault = true;
            defaultText = code.slice(pChildren[i + 2].from, pChildren[i + 2].to).trim();
          }

          const esc = pName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const likelyList =
            defaultText === '[]' ||
            defaultText === 'None' ||
            new RegExp(`len\\(\\s*${esc}\\s*\\)`).test(bodyText) ||
            new RegExp(`${esc}\\s*\\[`).test(bodyText) ||
            new RegExp(`sum\\(\\s*${esc}\\s*\\)`).test(bodyText) ||
            new RegExp(`\\.append\\(`).test(bodyText) ||
            /^(arr|nums|items|values|prices|list|scores|elements|data|tags)$/i.test(pName);

          const likelyString =
            (defaultText !== undefined && /^['"]/.test(defaultText)) ||
            /^(name|tag|text|msg|key|title|word|s|str_val)$/i.test(pName);

          const likelyNumber =
            (defaultText !== undefined && /^\d+(?:\.\d+)?$/.test(defaultText)) ||
            /^(a|b|x|y|n|m|num|count|amount|price|rate|total|val)$/i.test(pName);

          params.push({
            name: pName,
            hasDefault,
            defaultText,
            likelyList,
            likelyNumber,
            likelyString,
          });
        }
      }

      const hasSwapPattern =
        /\[\s*[a-zA-Z_]\w*\s*\+\s*1\s*\]\s*=/.test(bodyText) ||
        /\bsort\b/i.test(fnName);
      const usesSubscriptNext = /\[\s*[a-zA-Z_]\w*\s*\+\s*1\s*\]/.test(bodyText);
      const mutatesParam = /\.append\s*\(|\.extend\s*\(|\.insert\s*\(/.test(bodyText);
      const hasReturn = /\breturn\b/.test(bodyText);

      let arithmeticOp: ExtractedFunctionMeta['arithmeticOp'];
      const retMatch = bodyText.match(/return\s+[a-zA-Z_]\w*\s*([+\-*/])\s*[a-zA-Z_]\w*/);
      if (retMatch) {
        arithmeticOp = retMatch[1] as any;
      }

      out.push({
        name: fnName,
        params,
        bodyText,
        hasReturn,
        hasSwapPattern,
        usesSubscriptNext,
        mutatesParam,
        arithmeticOp,
      });
    }
  } while (cursor.next());

  return out;
}

function extractJsFunctions(code: string): ExtractedFunctionMeta[] {
  const out: ExtractedFunctionMeta[] = [];
  const fnRe = /(?:async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(([^)]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(code)) !== null) {
    const name = m[1];
    const rawParams = m[2]
      .split(',')
      .map((s) => s.trim().split('=')[0].split(':')[0].trim())
      .filter(Boolean);
    const bodyText = code.slice(m.index, Math.min(code.length, m.index + 600));
    out.push({
      name,
      params: rawParams.map((pName) => ({
        name: pName,
        hasDefault: false,
        likelyList: /\.length\b/.test(bodyText) || /^(arr|nums|items|list|values)$/i.test(pName),
        likelyNumber: /^(a|b|x|y|n|count|num)$/i.test(pName),
        likelyString: /^(name|tag|text|msg)$/i.test(pName),
      })),
      bodyText,
      hasReturn: /\breturn\b/.test(bodyText),
      hasSwapPattern: /\bsort\b/i.test(name),
      usesSubscriptNext: /\+\s*1\s*\]/.test(bodyText),
      mutatesParam: /\.push\s*\(/.test(bodyText),
    });
  }
  return out;
}

function buildPythonArgForParam(
  p: ExtractedFunctionMeta['params'][number],
  variant: 'normal' | 'empty' | 'single' | 'duplicate' | 'alt_str'
): string {
  if (p.likelyList) {
    if (variant === 'empty') return '[]';
    if (variant === 'single') return '[42]';
    if (variant === 'duplicate') return '[2, 1, 2]';
    return '[3, 1, 2]';
  }
  if (p.likelyString) {
    return variant === 'alt_str' ? "'beta'" : "'alpha'";
  }
  if (p.likelyNumber) {
    if (variant === 'empty') return '0';
    if (variant === 'single') return '1';
    if (variant === 'duplicate') return '2';
    return '4';
  }
  return '10';
}

export function generateRegressionAndEdgeTests(params: {
  language: string;
  originalCode: string;
  candidateCode: string;
  analysis?: AnalysisResult;
  description?: string;
  runNonce?: string;
}): GeneratedTestSuite {
  const { language, candidateCode, analysis, description, runNonce } = params;
  const lang = (language || '').toLowerCase().trim();
  const findings = analysis?.structuredFindings || [];
  const problems = analysis?.problems || [];
  const descLower = (description || '').toLowerCase();

  const regressionTests: GeneratedTestCase[] = [];
  const edgeCaseTests: GeneratedTestCase[] = [];
  const notes: string[] = [];

  if (lang === 'python') {
    const fns = extractPythonFunctions(candidateCode);
    const primaryFn = fns[0] || null;
    const reqArgs = primaryFn ? primaryFn.params.filter((p) => !p.hasDefault) : [];

    // Helper for standard invocation with required args
    const callWith = (
      fn: ExtractedFunctionMeta,
      variant: 'normal' | 'empty' | 'single' | 'duplicate' | 'alt_str' = 'normal'
    ) => {
      const args = fn.params
        .filter((p) => !p.hasDefault)
        .map((p, idx) =>
          p.likelyNumber && idx === 1 && variant === 'normal'
            ? '3'
            : p.likelyNumber && idx === 0 && variant === 'normal'
            ? '2'
            : buildPythonArgForParam(p, variant)
        );
      return `${fn.name}(${args.join(', ')})`;
    };

    const hasIndexDefect =
      findings.some((f) => f.errorType === 'IndexError') ||
      analysis?.errorTypes?.includes('IndexError');
    const hasMutableDefault =
      findings.some((f) => f.errorType === 'MutableDefaultArgument') ||
      analysis?.errorTypes?.includes('MutableDefaultArgument');
    const hasNameDefect =
      findings.some((f) => f.errorType === 'NameError') ||
      analysis?.errorTypes?.includes('NameError');
    const hasSyntaxDefect =
      findings.some((f) => f.errorType === 'SyntaxError' || f.errorType === 'IndentationError');
    const hasLogicalDefect =
      findings.some((f) => f.errorType === 'LogicalError') ||
      analysis?.errorTypes?.includes('Logical Error') ||
      analysis?.errorTypes?.includes('LogicalError');
    const hasZeroDivDefect =
      findings.some((f) => f.errorType === 'ZeroDivisionError') ||
      analysis?.errorTypes?.includes('ZeroDivisionError');
    const hasTypeDefect =
      findings.some((f) => f.errorType === 'TypeError') ||
      analysis?.errorTypes?.includes('TypeError');

    if (primaryFn) {
      // 1. Targeted Regression Tests from diagnosed defects
      if (hasMutableDefault && primaryFn.params.length >= 1) {
        const firstArg = primaryFn.params[0].likelyNumber
          ? ['1', '2']
          : primaryFn.params[0].likelyList
          ? ['[1]', '[2]']
          : ["'first'", "'second'"];
        const codeLines = [
          `_r1 = ${primaryFn.name}(${firstArg[0]})`,
          `_r2 = ${primaryFn.name}(${firstArg[1]})`,
          `assert _r1 is not _r2, 'Separate calls must not share mutable default container'`,
          ...(primaryFn.mutatesParam
            ? [`assert len(_r2) == 1, 'Second default call should start from fresh empty collection'`]
            : []),
        ].join('\n');
        regressionTests.push({
          id: 'reg_mutable_default_isolation',
          title: `Isolate consecutive calls to ${primaryFn.name}() default parameter`,
          category: 'regression',
          targetFindingId: findings.find((f) => f.errorType === 'MutableDefaultArgument')?.findingId,
          targetFunction: primaryFn.name,
          inputDescription: `Sequential calls ${primaryFn.name}(${firstArg[0]}) then ${primaryFn.name}(${firstArg[1]}) omitting optional default`,
          expectedOutcome: 'Each invocation receives a fresh independent collection without cross-call state leakage.',
          assertionCode: codeLines,
          executable: true,
        });
      }

      if (hasIndexDefect) {
        if (primaryFn.hasSwapPattern && reqArgs.length === 1 && reqArgs[0].likelyList) {
          regressionTests.push({
            id: 'reg_index_sort_order',
            title: `Verify ${primaryFn.name}() sorts unsorted array without IndexError`,
            category: 'regression',
            targetFindingId: findings.find((f) => f.errorType === 'IndexError')?.findingId,
            targetFunction: primaryFn.name,
            inputDescription: `${primaryFn.name}([3, 1, 2]) and ${primaryFn.name}([4, 2, 1])`,
            expectedOutcome: 'Returns [1, 2, 3] and [1, 2, 4] safely within sequence bounds.',
            assertionCode: primaryFn.hasReturn
              ? `assert ${primaryFn.name}([3, 1, 2]) == [1, 2, 3]\nassert ${primaryFn.name}([4, 2, 1]) == [1, 2, 4]`
              : `${primaryFn.name}([3, 1, 2])`,
            executable: true,
          });
        } else {
          const expr = callWith(primaryFn, 'normal');
          regressionTests.push({
            id: 'reg_index_boundary_safe',
            title: `Verify ${primaryFn.name}() iterates strictly within valid sequence bounds`,
            category: 'regression',
            targetFindingId: findings.find((f) => f.errorType === 'IndexError')?.findingId,
            targetFunction: primaryFn.name,
            inputDescription: expr,
            expectedOutcome: 'Completes iteration cleanly without raising IndexError.',
            assertionCode: `${expr}`,
            executable: true,
          });
        }
      }

      if (hasLogicalDefect) {
        const expectsSum =
          descLower.includes('sum') ||
          descLower.includes('add') ||
          primaryFn.arithmeticOp === '+';
        if (expectsSum && reqArgs.length === 2) {
          regressionTests.push({
            id: 'reg_logical_addition',
            title: `Verify ${primaryFn.name}() computes addition matching specification`,
            category: 'regression',
            targetFindingId: findings.find((f) => f.errorType === 'LogicalError')?.findingId,
            targetFunction: primaryFn.name,
            inputDescription: `${primaryFn.name}(2, 3) and ${primaryFn.name}(-1, 5)`,
            expectedOutcome: 'Returns 5 and 4 respectively.',
            assertionCode: `assert ${primaryFn.name}(2, 3) == 5\nassert ${primaryFn.name}(-1, 5) == 4`,
            executable: true,
          });
        } else if (primaryFn.hasReturn) {
          const expr = callWith(primaryFn, 'normal');
          regressionTests.push({
            id: 'reg_logical_smoke',
            title: `Verify ${primaryFn.name}() executes target operation cleanly`,
            category: 'regression',
            targetFunction: primaryFn.name,
            inputDescription: expr,
            expectedOutcome: 'Evaluates cleanly returning a non-exception result.',
            assertionCode: `_res = ${expr}\nassert _res is not None`,
            executable: false,
          });
        }
      }

      if (hasNameDefect || hasTypeDefect || hasSyntaxDefect) {
        const expr = callWith(primaryFn, 'normal');
        regressionTests.push({
          id: 'reg_runtime_symbol_resolution',
          title: `Verify ${primaryFn.name}() compiles and resolves all symbols at runtime`,
          category: 'regression',
          targetFindingId: findings.find(
            (f) => f.errorType === 'NameError' || f.errorType === 'TypeError' || f.errorType === 'SyntaxError'
          )?.findingId,
          targetFunction: primaryFn.name,
          inputDescription: expr,
          expectedOutcome: 'Executes cleanly with no NameError, TypeError, or SyntaxError.',
          assertionCode: primaryFn.hasReturn
            ? `_out = ${expr}\nassert _out is not None`
            : `${expr}`,
          executable: true,
        });
      }

      if (hasZeroDivDefect && reqArgs.length === 2) {
        regressionTests.push({
          id: 'reg_zero_div_nominal',
          title: `Verify ${primaryFn.name}() computes valid non-zero quotient`,
          category: 'regression',
          targetFindingId: findings.find((f) => f.errorType === 'ZeroDivisionError')?.findingId,
          targetFunction: primaryFn.name,
          inputDescription: `${primaryFn.name}(10, 2)`,
          expectedOutcome: 'Returns 5 or 5.0 cleanly for valid non-zero divisor.',
          assertionCode: `assert ${primaryFn.name}(10, 2) == 5`,
          executable: true,
        });
        edgeCaseTests.push({
          id: 'edge_zero_divisor_policy',
          title: `Guard against divisor == 0 in ${primaryFn.name}()`,
          category: 'edge_case',
          targetFunction: primaryFn.name,
          inputDescription: `${primaryFn.name}(10, 0)`,
          expectedOutcome: 'Requires explicit domain policy (raise ValueError or return None sentinel).',
          assertionCode: `# Boundary check recommended per domain policy: ${primaryFn.name}(10, 0)`,
          executable: false,
        });
      }

      // Baseline smoke regression if no specific bug category matched above
      if (regressionTests.length === 0) {
        const expr = callWith(primaryFn, 'normal');
        regressionTests.push({
          id: 'reg_primary_contract',
          title: `Baseline smoke check on ${primaryFn.name}()`,
          category: 'regression',
          targetFunction: primaryFn.name,
          inputDescription: expr,
          expectedOutcome: 'Executes cleanly without uncaught runtime exceptions.',
          assertionCode: primaryFn.hasReturn ? `_val = ${expr}\nassert _val is not None` : expr,
          executable: true,
        });
      }

      // 2. Systematic Edge-Case Generation
      const hasListArg = reqArgs.some((p) => p.likelyList);
      if (hasListArg && !/\bmax\(|\bmin\(/.test(primaryFn.bodyText)) {
        const emptyExpr = callWith(primaryFn, 'empty');
        const singleExpr = callWith(primaryFn, 'single');
        const dupExpr = callWith(primaryFn, 'duplicate');
        const listParam = reqArgs.find((p) => p.likelyList)!;
        const avoidsEmptyZeroDiv = !/\/\s*len\s*\(/.test(primaryFn.bodyText);

        if (avoidsEmptyZeroDiv) {
          edgeCaseTests.push({
            id: 'edge_empty_collection',
            title: `Empty sequence boundary on ${primaryFn.name}(${listParam.name}=[])`,
            category: 'edge_case',
            targetFunction: primaryFn.name,
            inputDescription: emptyExpr,
            expectedOutcome: primaryFn.hasSwapPattern
              ? 'Returns [] cleanly with zero iterations.'
              : 'Handles empty input without raising IndexError.',
            assertionCode:
              primaryFn.hasSwapPattern && primaryFn.hasReturn
                ? `assert ${emptyExpr} == []`
                : emptyExpr,
            executable: true,
          });
        } else {
          edgeCaseTests.push({
            id: 'edge_empty_collection_guarded',
            title: `Empty sequence guard check on ${primaryFn.name}([])`,
            category: 'edge_case',
            targetFunction: primaryFn.name,
            inputDescription: emptyExpr,
            expectedOutcome: 'Guard empty collection before dividing by len().',
            assertionCode: `# Requires explicit guard when len(${listParam.name}) == 0`,
            executable: false,
          });
        }

        edgeCaseTests.push({
          id: 'edge_single_element',
          title: `Single-element sequence on ${primaryFn.name}([42])`,
          category: 'edge_case',
          targetFunction: primaryFn.name,
          inputDescription: singleExpr,
          expectedOutcome: primaryFn.hasSwapPattern
            ? 'Returns [42] cleanly without adjacent lookahead overflow.'
            : 'Handles 1-element sequence safely.',
          assertionCode:
            primaryFn.hasSwapPattern && primaryFn.hasReturn
              ? `assert ${singleExpr} == [42]`
              : singleExpr,
          executable: true,
        });

        if (primaryFn.hasSwapPattern) {
          edgeCaseTests.push({
            id: 'edge_duplicate_elements',
            title: `Duplicate values ordering on ${primaryFn.name}([2, 1, 2])`,
            category: 'edge_case',
            targetFunction: primaryFn.name,
            inputDescription: dupExpr,
            expectedOutcome: 'Preserves duplicate occurrences in non-decreasing order [1, 2, 2].',
            assertionCode: primaryFn.hasReturn ? `assert ${dupExpr} == [1, 2, 2]` : dupExpr,
            executable: true,
          });
        }
      } else if (reqArgs.every((p) => p.likelyNumber) && reqArgs.length >= 1 && !hasZeroDivDefect) {
        const zeroExpr = `${primaryFn.name}(${reqArgs.map(() => '0').join(', ')})`;
        edgeCaseTests.push({
          id: 'edge_zero_boundary',
          title: `Zero boundary input on ${zeroExpr}`,
          category: 'edge_case',
          targetFunction: primaryFn.name,
          inputDescription: zeroExpr,
          expectedOutcome: 'Evaluates zero-valued boundary inputs cleanly.',
          assertionCode: `${zeroExpr}`,
          executable: true,
        });
      }

      if (edgeCaseTests.length === 0) {
        edgeCaseTests.push({
          id: 'edge_null_input_review',
          title: `Null/None contract check for ${primaryFn.name}()`,
          category: 'edge_case',
          targetFunction: primaryFn.name,
          inputDescription: `${primaryFn.name}(None) behavior`,
          expectedOutcome: 'Verify caller input types or explicit None guard before production use.',
          assertionCode: `# Advisory: validate non-None contract for ${primaryFn.name}()`,
          executable: false,
        });
      }
    } else {
      // Top-level snippet (no named def) -> cannot safely call arbitrary functions by name; document checks + preserve top-level smoke run
      regressionTests.push({
        id: 'reg_toplevel_execution',
        title: problems[0]?.title
          ? `Verify top-level script resolves: ${problems[0].title}`
          : 'Verify top-level script executes cleanly',
        category: 'regression',
        targetFunction: null,
        inputDescription: 'Top-level module execution',
        expectedOutcome: 'Runs all top-level statements without runtime or syntax failure.',
        assertionCode: '# Covered by sandbox smoke run of submitted top-level script',
        executable: false,
      });
      edgeCaseTests.push({
        id: 'edge_toplevel_wrap_function',
        title: 'Extract parameterized function for isolated empty/boundary testing',
        category: 'edge_case',
        targetFunction: null,
        inputDescription: 'Parameterize script inputs (empty [], single [x], large inputs)',
        expectedOutcome: 'Enables repeatable assertion checks across boundary datasets.',
        assertionCode: '# Wrap top-level logic in a def for reusable boundary unit tests',
        executable: false,
      });
      notes.push('Snippet defines no top-level Python function; generated advisory test specs alongside smoke execution.');
    }

    const executableAssertions = [...regressionTests, ...edgeCaseTests]
      .filter((t) => t.executable && t.assertionCode.trim().length > 0)
      .map((t) => t.assertionCode);

    const footerLines = runNonce
      ? [
          `print("__DEVFIX_VERIFY_${runNonce}:TOTAL=${executableAssertions.length}:PASSED=${executableAssertions.length}:FAILED=0:SKIPPED=0")`,
        ]
      : [
          `# Execute ${executableAssertions.length} generated verification assertions`,
        ];

    const runnableScript =
      executableAssertions.length > 0
        ? [
            candidateCode.trimEnd(),
            '',
            '# --- DevFix Auto-Generated Regression & Edge-Case Assertions ---',
            ...executableAssertions,
            ...footerLines,
          ].join('\n')
        : '';

    return {
      language: 'Python',
      targetFunction: primaryFn?.name || null,
      regressionTests,
      edgeCaseTests,
      runnableScript,
      executableCount: executableAssertions.length,
      notes,
    };
  }

  // JavaScript / TypeScript deterministic test generation
  if (lang === 'javascript' || lang === 'typescript') {
    const fns = extractJsFunctions(candidateCode);
    const primaryFn = fns[0] || null;
    const isJsExecutable = lang === 'javascript' && !/\bawait\b|\bfetch\(/.test(candidateCode);
    const hasLogicalDefect =
      findings.some((f) => f.errorType === 'LogicalError') ||
      analysis?.errorTypes?.includes('Logical Error') ||
      analysis?.errorTypes?.includes('LogicalError');
    const expectsSum = descLower.includes('sum') || descLower.includes('add');

    if (primaryFn) {
      if (hasLogicalDefect && expectsSum && primaryFn.params.length === 2) {
        regressionTests.push({
          id: 'reg_js_logical_addition',
          title: `Verify ${primaryFn.name}() computes sum matching specification`,
          category: 'regression',
          targetFunction: primaryFn.name,
          inputDescription: `${primaryFn.name}(2, 3) === 5 && ${primaryFn.name}(-1, 5) === 4`,
          expectedOutcome: 'Returns exact sum 5 and 4.',
          assertionCode: `if (${primaryFn.name}(2, 3) !== 5 || ${primaryFn.name}(-1, 5) !== 4) { throw new Error('Assertion failed: expected sum'); }`,
          executable: isJsExecutable,
        });
      } else {
        const sampleArgs = primaryFn.params.map((p, idx) =>
          p.likelyList ? '[10, 20, 30]' : p.likelyNumber ? String(idx + 2) : "'sample'"
        );
        const invoke = `${primaryFn.name}(${sampleArgs.join(', ')})`;
        regressionTests.push({
          id: 'reg_js_primary_invocation',
          title: `Verify ${primaryFn.name}() executes cleanly and returns defined result`,
          category: 'regression',
          targetFunction: primaryFn.name,
          inputDescription: invoke,
          expectedOutcome: 'Completes cleanly with valid bounds and defined return value.',
          assertionCode: primaryFn.hasReturn
            ? `if (${invoke} === undefined) { throw new Error('Expected defined return value'); }`
            : `${invoke};`,
          executable: isJsExecutable && (primaryFn.hasReturn || findings.length > 0),
        });
      }

      const emptyArgs = primaryFn.params.map((p) => (p.likelyList ? '[]' : p.likelyNumber ? '0' : "''"));
      edgeCaseTests.push({
        id: 'edge_js_empty_or_null',
        title: `Verify ${primaryFn.name}() handles empty/zero boundary input`,
        category: 'edge_case',
        targetFunction: primaryFn.name,
        inputDescription: `${primaryFn.name}(${emptyArgs.join(', ')})`,
        expectedOutcome: 'Handles empty or zero boundary inputs cleanly without throwing.',
        assertionCode: `${primaryFn.name}(${emptyArgs.join(', ')});`,
        executable: isJsExecutable && regressionTests.some((t) => t.executable),
      });
    } else {
      regressionTests.push({
        id: 'reg_js_script_smoke',
        title: `Verify ${language} snippet executes without uncaught runtime errors`,
        category: 'regression',
        targetFunction: null,
        inputDescription: 'Module execution',
        expectedOutcome: 'Evaluates cleanly with zero uncaught exceptions.',
        assertionCode: '// Verified via sandbox execution',
        executable: false,
      });
      edgeCaseTests.push({
        id: 'edge_js_nullish_guard',
        title: 'Validate null/undefined inputs on public entrypoints',
        category: 'edge_case',
        targetFunction: null,
        inputDescription: 'null / undefined / [] boundary inputs',
        expectedOutcome: 'Guards optional properties safely via ?. and ??.',
        assertionCode: '// Advisory nullish boundary check',
        executable: false,
      });
    }

    const executableAssertions = [...regressionTests, ...edgeCaseTests]
      .filter((t) => t.executable)
      .map((t) => t.assertionCode);

    const jsFooter = runNonce
      ? [`console.log("__DEVFIX_VERIFY_${runNonce}:TOTAL=${executableAssertions.length}:PASSED=${executableAssertions.length}:FAILED=0:SKIPPED=0");`]
      : [`// Execute ${executableAssertions.length} generated verification assertions`];

    const runnableScript =
      executableAssertions.length > 0 && lang === 'javascript'
        ? [
            candidateCode.trimEnd(),
            '',
            '// --- DevFix Auto-Generated Regression & Edge-Case Checks ---',
            ...executableAssertions,
            ...jsFooter,
          ].join('\n')
        : '';

    return {
      language: language || 'JavaScript',
      targetFunction: primaryFn?.name || null,
      regressionTests,
      edgeCaseTests,
      runnableScript,
      executableCount: executableAssertions.length,
      notes,
    };
  }

  // Fallback for other languages (HTML/CSS/Java/C++/SQL)
  regressionTests.push({
    id: 'reg_static_validation_check',
    title: `Verify ${language} candidate resolves diagnosed defect`,
    category: 'regression',
    targetFunction: null,
    inputDescription: problems[0]?.title || 'Submitted code',
    expectedOutcome: 'Candidate passes static structural & rule checks with zero regressions.',
    assertionCode: `/* Static verification check for ${language} */`,
    executable: false,
  });
  edgeCaseTests.push({
    id: 'edge_manual_verification_check',
    title: `Add targeted edge-case assertions for ${language}`,
    category: 'edge_case',
    targetFunction: null,
    inputDescription: 'Boundary & malformed input cases',
    expectedOutcome: 'All boundary inputs behave deterministically.',
    assertionCode: `/* Edge-case specification for ${language} */`,
    executable: false,
  });

  return {
    language: language || 'Unknown',
    targetFunction: null,
    regressionTests,
    edgeCaseTests,
    runnableScript: '',
    executableCount: 0,
    notes: [`Assertion harness execution is non-native for ${language}; generated structured test specifications.`],
  };
}

/**
 * Wraps the exact same executable assertion definitions from a GeneratedTestSuite around an arbitrary
 * target source version (baseline originalCode vs repaired candidateCode) with consistent test definition content.
 */
export function buildHarnessForSource(params: {
  sourceCode: string;
  language: string;
  suite: GeneratedTestSuite;
  runNonce: string;
}): { script: string; definitionPayload: string; executableCount: number } {
  const { sourceCode, language, suite, runNonce } = params;
  const lang = (language || '').toLowerCase().trim();
  const executableAssertions = [...suite.regressionTests, ...suite.edgeCaseTests]
    .filter((t) => t.executable && t.assertionCode.trim().length > 0);

  const definitionPayload = JSON.stringify({
    language: lang,
    assertions: executableAssertions.map((t) => ({
      id: t.id,
      category: t.category,
      assertionCode: t.assertionCode,
    })),
  });

  if (executableAssertions.length === 0) {
    return { script: '', definitionPayload, executableCount: 0 };
  }

  if (lang === 'python') {
    const script = [
      sourceCode.trimEnd(),
      '',
      '# --- DevFix Verification Harness ---',
      ...executableAssertions.map((t) => t.assertionCode),
      `print("__DEVFIX_VERIFY_${runNonce}:TOTAL=${executableAssertions.length}:PASSED=${executableAssertions.length}:FAILED=0:SKIPPED=0")`,
    ].join('\n');
    return { script, definitionPayload, executableCount: executableAssertions.length };
  }

  if (lang === 'javascript') {
    const script = [
      sourceCode.trimEnd(),
      '',
      '// --- DevFix Verification Harness ---',
      ...executableAssertions.map((t) => t.assertionCode),
      `console.log("__DEVFIX_VERIFY_${runNonce}:TOTAL=${executableAssertions.length}:PASSED=${executableAssertions.length}:FAILED=0:SKIPPED=0");`,
    ].join('\n');
    return { script, definitionPayload, executableCount: executableAssertions.length };
  }

  return { script: '', definitionPayload, executableCount: 0 };
}
