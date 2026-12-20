import crypto from 'crypto';
import { parser } from '@lezer/python';
import type { SyntaxNode, Tree } from '@lezer/common';
import {
  ConfidenceLevel,
  DetailedRootCause,
  EvidenceStatus,
  FindingCategory,
  FindingSeverity,
  StackTraceReference,
  StructuredFinding,
} from '../../types';
import { parseAndCorrelateStackTrace } from './stackTraceParser';

export const MAX_PYTHON_INPUT_CHARS = 250_000;
export const DEFAULT_PYTHON_ANALYSIS_DEADLINE_MS = 2_000;

export interface PythonSymbolDef {
  name: string;
  kind: 'param' | 'local' | 'for' | 'import' | 'function' | 'class' | 'with' | 'except' | 'global' | 'nonlocal';
  from: number;
  to: number;
  line: number;
  column: number;
  inferredType?: 'list' | 'dict' | 'str' | 'number' | 'none' | 'len_of' | 'dict_get' | 'unknown';
  inferredTarget?: string; // e.g., when n = len(arr), inferredTarget = 'arr'
  reads: Array<{ from: number; to: number; line: number; column: number }>;
}

export interface PythonScopeInfo {
  id: string;
  kind: 'module' | 'class' | 'function';
  name: string | null;
  className: string | null;
  from: number;
  to: number;
  startLine: number;
  endLine: number;
  parentId: string | null;
  defs: Map<string, PythonSymbolDef>;
  globals: Set<string>;
  nonlocals: Set<string>;
  allReads: Array<{ name: string; from: number; to: number; line: number; column: number }>;
  allAssignments: Array<{ name: string; from: number; to: number; line: number; column: number; valueText: string }>;
}

export interface PythonAstAnalysisOutput {
  syntaxValid: boolean;
  functions: string[];
  classes: string[];
  imports: string[];
  findings: StructuredFinding[];
  stackTraceAnalysis: StackTraceReference | null;
  clarificationQuestions: string[];
  truncated: boolean;
  timedOut: boolean;
  tree: Tree;
  scopes: PythonScopeInfo[];
}

const PYTHON_BUILTINS = new Set([
  'abs', 'aiter', 'all', 'any', 'anext', 'ascii', 'bin', 'bool', 'breakpoint', 'bytearray',
  'bytes', 'callable', 'chr', 'classmethod', 'compile', 'complex', 'delattr', 'dict', 'dir',
  'divmod', 'enumerate', 'eval', 'exec', 'filter', 'float', 'format', 'frozenset', 'getattr',
  'globals', 'hasattr', 'hash', 'help', 'hex', 'id', 'input', 'int', 'isinstance', 'issubclass',
  'iter', 'len', 'list', 'locals', 'map', 'max', 'memoryview', 'min', 'next', 'object', 'oct',
  'open', 'ord', 'pow', 'print', 'property', 'range', 'repr', 'reversed', 'round', 'set',
  'setattr', 'slice', 'sorted', 'staticmethod', 'str', 'sum', 'super', 'tuple', 'type', 'vars',
  'zip', '__import__', '__name__', '__file__', '__doc__', 'True', 'False', 'None',
  'Ellipsis', 'NotImplemented', 'self', 'cls',
  'BaseException', 'Exception', 'ArithmeticError', 'AssertionError', 'AttributeError',
  'EOFError', 'FloatingPointError', 'GeneratorExit', 'ImportError', 'ModuleNotFoundError',
  'IndexError', 'KeyError', 'KeyboardInterrupt', 'LookupError', 'MemoryError', 'NameError',
  'NotImplementedError', 'OSError', 'OverflowError', 'RecursionError', 'ReferenceError',
  'RuntimeError', 'StopIteration', 'StopAsyncIteration', 'SyntaxError', 'IndentationError',
  'TabError', 'SystemError', 'SystemExit', 'TypeError', 'UnboundLocalError', 'UnicodeError',
  'ValueError', 'ZeroDivisionError', 'FileNotFoundError', 'PermissionError', 'TimeoutError',
]);

const SHADOW_SENSITIVE_BUILTINS = new Set([
  'list', 'dict', 'str', 'int', 'float', 'bool', 'set', 'tuple',
  'len', 'sum', 'min', 'max', 'id', 'type', 'input', 'open', 'filter', 'map', 'range', 'file',
]);

export class LineIndex {
  private lineStarts: number[] = [0];
  public readonly lineCount: number;
  public readonly lines: string[];

  constructor(private readonly source: string) {
    for (let i = 0; i < source.length; i++) {
      if (source.charCodeAt(i) === 10) {
        this.lineStarts.push(i + 1);
      }
    }
    this.lines = source.split('\n');
    this.lineCount = Math.max(1, this.lines.length);
  }

  public positionAt(offset: number): { line: number; column: number } {
    const clamped = Math.max(0, Math.min(offset, this.source.length));
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.lineStarts[mid] <= clamped) {
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const lineIdx = Math.max(0, high);
    return {
      line: Math.min(this.lineCount, lineIdx + 1),
      column: Math.max(1, clamped - this.lineStarts[lineIdx] + 1),
    };
  }

  public getLineText(lineOneBased: number): string {
    if (lineOneBased < 1 || lineOneBased > this.lineCount) return '';
    return this.lines[lineOneBased - 1] ?? '';
  }
}

export function damerauLevenshtein(a: string, b: string): number {
  const la = a.length;
  const lb = b.length;
  if (la === 0) return lb;
  if (lb === 0) return la;

  const dp: number[][] = Array.from({ length: la + 1 }, () => new Array(lb + 1).fill(0));
  for (let i = 0; i <= la; i++) dp[i][0] = i;
  for (let j = 0; j <= lb; j++) dp[0][j] = j;

  for (let i = 1; i <= la; i++) {
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2][j - 2] + cost);
      }
      dp[i][j] = val;
    }
  }
  return dp[la][lb];
}

function makeFindingId(errorType: string, startLine: number, startColumn: number, seed: string): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${errorType}:${startLine}:${startColumn}:${seed}`)
    .digest('hex')
    .slice(0, 8);
  return `py_${errorType.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${startLine}_${hash}`;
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

function getNodeText(node: SyntaxNode, code: string): string {
  return code.slice(node.from, node.to);
}

function findEnclosingContext(
  node: SyntaxNode,
  code: string
): { functionName: string | null; className: string | null } {
  let functionName: string | null = null;
  let className: string | null = null;
  let cur: SyntaxNode | null = node.parent;
  while (cur) {
    if (cur.type.name === 'FunctionDefinition' && functionName === null) {
      const nameNode = cur.getChild('VariableName');
      if (nameNode) functionName = getNodeText(nameNode, code);
    } else if (cur.type.name === 'ClassDefinition' && className === null) {
      const nameNode = cur.getChild('VariableName');
      if (nameNode) className = getNodeText(nameNode, code);
    }
    cur = cur.parent;
  }
  return { functionName, className };
}

function extractTargetVarNames(node: SyntaxNode, code: string, out: SyntaxNode[]) {
  if (node.type.name === 'VariableName') {
    out.push(node);
    return;
  }
  if (
    node.type.name === 'TupleExpression' ||
    node.type.name === 'ArrayExpression' ||
    node.type.name === 'ParenthesizedExpression'
  ) {
    for (const child of getChildren(node)) {
      extractTargetVarNames(child, code, out);
    }
  }
  // Ignore MemberExpression/Subscript targets (e.g., arr[j] = ...) so arr isn't treated as a brand new local variable rebinding
}

function inferValueKind(
  valNode: SyntaxNode | null,
  code: string
): { kind: PythonSymbolDef['inferredType']; target?: string } {
  if (!valNode) return { kind: 'unknown' };
  const t = valNode.type.name;
  if (t === 'None') return { kind: 'none' };
  if (t === 'ArrayExpression' || t === 'ArrayComprehensionExpression') return { kind: 'list' };
  if (t === 'DictionaryExpression' || t === 'DictionaryComprehensionExpression') return { kind: 'dict' };
  if (t === 'String' || t === 'FormatString') return { kind: 'str' };
  if (t === 'Number') return { kind: 'number' };

  if (t === 'CallExpression') {
    const callee = valNode.firstChild;
    const calleeText = callee ? getNodeText(callee, code).trim() : '';
    const argList = valNode.getChild('ArgList');
    if (calleeText === 'len' && argList) {
      const argVar = argList.getChild('VariableName');
      return {
        kind: 'len_of',
        target: argVar ? getNodeText(argVar, code) : undefined,
      };
    }
    if (calleeText === 'dict') return { kind: 'dict' };
    if (calleeText === 'list') return { kind: 'list' };
    if (calleeText.endsWith('.get')) return { kind: 'dict_get' };
  }
  return { kind: 'unknown' };
}

function collectVariableNamesInSubtree(node: SyntaxNode, code: string): Array<{ name: string; node: SyntaxNode }> {
  const out: Array<{ name: string; node: SyntaxNode }> = [];
  const walk = (n: SyntaxNode) => {
    if (n.type.name === 'VariableName') {
      out.push({ name: getNodeText(n, code), node: n });
      return;
    }
    let ch = n.firstChild;
    while (ch) {
      walk(ch);
      ch = ch.nextSibling;
    }
  };
  walk(node);
  return out;
}

function getForLoopTargetsAndIter(
  forNode: SyntaxNode,
  code: string
): { targets: string[]; iterNode: SyntaxNode | null; bodyNode: SyntaxNode | null } {
  const children = getChildren(forNode);
  const inIdx = children.findIndex((c) => c.type.name === 'in');
  const bodyNode = forNode.getChild('Body');
  const targets: string[] = [];
  let iterNode: SyntaxNode | null = null;

  if (inIdx > 0) {
    for (let i = 0; i < inIdx; i++) {
      if (children[i].type.name === 'for' || children[i].type.name === 'async' || children[i].type.name === ',') {
        continue;
      }
      const vNodes: SyntaxNode[] = [];
      extractTargetVarNames(children[i], code, vNodes);
      for (const vn of vNodes) targets.push(getNodeText(vn, code));
    }
    for (let i = inIdx + 1; i < children.length; i++) {
      if (children[i].type.name !== 'Body') {
        iterNode = children[i];
        break;
      }
    }
  }
  return { targets, iterNode, bodyNode };
}

function unwrapParens(node: SyntaxNode | null): SyntaxNode | null {
  let cur = node;
  while (cur && cur.type.name === 'ParenthesizedExpression') {
    const inner = getChildren(cur).find(
      (c) => c.type.name !== '(' && c.type.name !== ')' && !c.type.isError
    );
    if (!inner) break;
    cur = inner;
  }
  return cur;
}

function parseAdditiveExpr(
  expr: SyntaxNode | null,
  code: string
): { terms: Array<{ sign: 1 | -1; text: string; node: SyntaxNode }> } {
  const terms: Array<{ sign: 1 | -1; text: string; node: SyntaxNode }> = [];
  const visit = (n: SyntaxNode | null, sign: 1 | -1) => {
    const u = unwrapParens(n);
    if (!u) return;
    if (u.type.name === 'BinaryExpression') {
      const ch = getChildren(u);
      const arith = ch.find((c) => c.type.name === 'ArithOp');
      if (arith) {
        const op = getNodeText(arith, code).trim();
        if (op === '+' || op === '-') {
          const left = ch[0];
          const right = ch[ch.length - 1];
          visit(left, sign);
          visit(right, op === '+' ? sign : (sign === 1 ? -1 : 1));
          return;
        }
      }
    }
    terms.push({ sign, text: getNodeText(u, code).trim(), node: u });
  };
  visit(expr, 1);
  return { terms };
}

function getSubscriptAddOffset(
  subExpr: SyntaxNode | null,
  loopVar: string,
  code: string
): number | null {
  const { terms } = parseAdditiveExpr(subExpr, code);
  const hasLoopVar = terms.some((t) => t.sign === 1 && t.text === loopVar);
  if (!hasLoopVar) return null;
  let constantOffset = 0;
  for (const term of terms) {
    if (term.sign === 1 && term.text === loopVar) continue;
    if (/^\d+$/.test(term.text)) {
      constantOffset += term.sign * parseInt(term.text, 10);
    } else {
      return null;
    }
  }
  return constantOffset;
}

function checkForwardGuardInScope(bodyText: string, loopVar: string, seqName: string, offset: number): boolean {
  const escVar = loopVar.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escSeq = seqName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const guardRe = new RegExp(
    `(${escVar}\\s*\\+\\s*${offset}\\s*<\\s*len\\(${escSeq}\\)|try\\s*:)`
  );
  return guardRe.test(bodyText);
}

function getAllStatementsInBody(bodyNode: SyntaxNode | null): SyntaxNode[] {
  if (!bodyNode) return [];
  return getChildren(bodyNode).filter(
    (c) =>
      c.type.name !== ':' &&
      c.type.name !== 'Comment' &&
      c.type.name !== '⚠' &&
      !c.type.isError
  );
}

function isTerminatingStatement(stmt: SyntaxNode, code: string): boolean {
  const t = stmt.type.name;
  if (t === 'ReturnStatement' || t === 'RaiseStatement' || t === 'BreakStatement' || t === 'ContinueStatement') {
    return true;
  }
  if (t === 'IfStatement') {
    const children = getChildren(stmt);
    const hasElse = children.some((c) => c.type.name === 'else');
    if (!hasElse) return false;
    const bodies = children.filter((c) => c.type.name === 'Body');
    return bodies.length >= 2 && bodies.every((b) => bodyDefinitelyReturnsOrRaises(b, code));
  }
  return false;
}

function bodyDefinitelyReturnsOrRaises(bodyNode: SyntaxNode | null, code: string): boolean {
  const stmts = getAllStatementsInBody(bodyNode);
  for (const s of stmts) {
    if (s.type.name === 'ReturnStatement' || s.type.name === 'RaiseStatement') return true;
    if (s.type.name === 'IfStatement' && isTerminatingStatement(s, code)) return true;
  }
  return false;
}

function bodyReturnsValue(bodyNode: SyntaxNode | null, code: string): boolean {
  if (!bodyNode) return false;
  let foundValueReturn = false;
  const walk = (n: SyntaxNode) => {
    if (n.type.name === 'FunctionDefinition' || n.type.name === 'ClassDefinition') return;
    if (n.type.name === 'ReturnStatement') {
      const text = getNodeText(n, code).trim();
      if (text !== 'return' && text !== 'return None') {
        foundValueReturn = true;
      }
      return;
    }
    let ch = n.firstChild;
    while (ch) {
      walk(ch);
      ch = ch.nextSibling;
    }
  };
  let c = bodyNode.firstChild;
  while (c) {
    walk(c);
    c = c.nextSibling;
  }
  return foundValueReturn;
}

function hasLoopEscape(bodyNode: SyntaxNode | null, code: string): boolean {
  if (!bodyNode) return false;
  let escaped = false;
  const walk = (n: SyntaxNode) => {
    if (escaped) return;
    // Do not treat break/return inside nested loops or inner functions as escaping outer loop
    if (n.type.name === 'FunctionDefinition' || n.type.name === 'ClassDefinition') return;
    if (n.type.name === 'ReturnStatement' || n.type.name === 'RaiseStatement' || n.type.name === 'YieldStatement') {
      escaped = true;
      return;
    }
    if (n.type.name === 'BreakStatement' && n.parent?.parent !== bodyNode) {
      // Any break directly inside this loop body (including nested if) breaks the enclosing loop unless inside another inner loop
      let p = n.parent;
      let insideInnerLoop = false;
      while (p && p !== bodyNode) {
        if (p.type.name === 'ForStatement' || p.type.name === 'WhileStatement') {
          insideInnerLoop = true;
          break;
        }
        p = p.parent;
      }
      if (!insideInnerLoop) {
        escaped = true;
        return;
      }
    }
    if (n.type.name === 'CallExpression') {
      const txt = getNodeText(n, code);
      if (/\b(?:sys\.exit|exit|quit|os\._exit)\s*\(/.test(txt)) {
        escaped = true;
        return;
      }
    }
    let ch = n.firstChild;
    while (ch) {
      walk(ch);
      ch = ch.nextSibling;
    }
  };
  let ch = bodyNode.firstChild;
  while (ch) {
    walk(ch);
    ch = ch.nextSibling;
  }
  return escaped;
}

function buildRootCause(params: DetailedRootCause): DetailedRootCause {
  return params;
}

export function analyzePythonWithAst(
  rawCode: string,
  options?: {
    filePath?: string;
    description?: string;
    maxChars?: number;
    deadlineMs?: number;
  }
): PythonAstAnalysisOutput {
  const filePath = options?.filePath || 'snippet.py';
  const maxChars = options?.maxChars ?? MAX_PYTHON_INPUT_CHARS;
  const deadlineMs = options?.deadlineMs ?? DEFAULT_PYTHON_ANALYSIS_DEADLINE_MS;
  const startTime = Date.now();

  const truncated = rawCode.length > maxChars;
  const code = truncated ? rawCode.slice(0, maxChars) : rawCode;
  const lineIndex = new LineIndex(code);
  const tree = parser.parse(code);

  const findings: StructuredFinding[] = [];
  const addedKeys = new Set<string>();
  const clarificationQuestions: string[] = [];
  const functions: string[] = [];
  const classes: string[] = [];
  const imports: string[] = [];

  const isTimedOut = () => Date.now() - startTime > deadlineMs;

  const pushFinding = (f: Omit<StructuredFinding, 'findingId' | 'language' | 'filePath'>) => {
    const startLine = Math.max(1, Math.min(f.startLine, lineIndex.lineCount));
    const endLine = Math.max(startLine, Math.min(f.endLine, lineIndex.lineCount));
    const startColumn = Math.max(1, f.startColumn);
    const endColumn = Math.max(1, f.endColumn);
    const dedupKey = `${f.errorType}:${startLine}:${startColumn}:${f.description.slice(0, 60)}`;
    if (addedKeys.has(dedupKey)) return;
    addedKeys.add(dedupKey);

    const finding: StructuredFinding = {
      findingId: makeFindingId(f.errorType, startLine, startColumn, f.description),
      language: 'Python',
      filePath,
      ...f,
      startLine,
      endLine,
      startColumn,
      endColumn,
    };
    findings.push(finding);
    if (finding.clarificationNeeded && !clarificationQuestions.includes(finding.clarificationNeeded)) {
      clarificationQuestions.push(finding.clarificationNeeded);
    }
  };

  // --------------------------------------------------------------------------
  // PASS 1: Syntax & Error Node Analysis (AST + Bracket/Indent Validation)
  // --------------------------------------------------------------------------
  let syntaxValid = true;
  const errorLinesSeen = new Set<number>();

  const cursor1 = tree.cursor();
  do {
    if (isTimedOut()) break;
    const node = cursor1.node;
    if (node.type.isError) {
      syntaxValid = false;
      const parent = node.parent;
      const pos = lineIndex.positionAt(node.from);

      // 1a. Missing colon on compound statement header (FunctionDefinition, ClassDefinition, IfStatement, ForStatement, WhileStatement, TryStatement, WithStatement)
      if (parent?.type.name === 'Body' && parent.parent) {
        const headerParent = parent.parent;
        const headerChildren = getChildren(headerParent);
        const bodyIdx = headerChildren.findIndex((c) => c.from === parent.from && c.to === parent.to);
        const headerEndOffset = bodyIdx > 0 ? headerChildren[bodyIdx - 1].to : headerParent.from;
        const headerPos = lineIndex.positionAt(headerEndOffset);
        const headerLineText = lineIndex.getLineText(headerPos.line);

        const bodyFirst = parent.firstChild;
        const bodyStartsWithError = bodyFirst?.type.isError;
        const colonChild = headerChildren.some((c) => c.type.name === ':') || getChildren(parent).some((c) => c.type.name === ':');

        if (bodyStartsWithError && !colonChild && !headerLineText.trimEnd().endsWith(':')) {
          errorLinesSeen.add(headerPos.line);
          const trimmedHeader = headerLineText.trim();
          const kindLabel =
            headerParent.type.name === 'FunctionDefinition'
              ? 'function definition'
              : headerParent.type.name === 'ClassDefinition'
              ? 'class definition'
              : 'compound statement';
          const ctx = findEnclosingContext(parent, code);
          pushFinding({
            startLine: headerPos.line,
            endLine: headerPos.line,
            startColumn: Math.max(1, headerLineText.trimEnd().length + 1),
            endColumn: Math.max(1, headerLineText.trimEnd().length + 1),
            functionName: ctx.functionName,
            className: ctx.className,
            category: 'syntax',
            severity: 'high',
            errorType: 'SyntaxError',
            evidenceStatus: 'confirmed_static_defect',
            description: `Missing trailing colon (":") at end of ${kindLabel} header on line ${headerPos.line}.`,
            rootCause: buildRootCause({
              whatIsWrong: `The ${kindLabel} header "${trimmedHeader}" is missing its required terminating colon (":").`,
              whereIsProblem: `Line ${headerPos.line}, column ${headerLineText.trimEnd().length + 1} (${filePath}).`,
              whyItHappens: 'Python grammar requires every compound statement header (def, class, if, elif, else, for, while, try, except, finally, with) to terminate with ":".',
              conditions: 'Always occurs at parse/compile time before execution starts.',
              expectedBehavior: `Header terminates cleanly with ":" before the indented block body.`,
              proposedChangeSummary: `Append ":" at the end of line ${headerPos.line}.`,
              howToTest: 'Parse the module with Python AST/compiler (e.g., py_compile or ast.parse) and invoke the function.',
              symptomVsRootCause: 'SyntaxError at the start of the indented suite is the symptom; the missing ":" delimiter on the header line is the root cause.',
            }),
            evidence: [`Line ${headerPos.line}: ${trimmedHeader}`],
            confidenceLevel: 'high',
            confidenceExplanation: 'Confirmed directly by @lezer/python AST error node at Body start without a ":" token.',
            suggestedRepair: `Append ":" to "${trimmedHeader}"`,
            analysisMethod: 'ast_static',
            repairable: true,
          });
          continue;
        }

        // 1b. Body has ":" but Body immediately contains error -> likely IndentationError
        if (colonChild && !errorLinesSeen.has(pos.line)) {
          const colonNode = getChildren(parent).find((c) => c.type.name === ':');
          const colonLine = colonNode ? lineIndex.positionAt(colonNode.from).line : pos.line;
          const nextLineText = lineIndex.getLineText(colonLine + 1);
          const headerIndent = (lineIndex.getLineText(colonLine).match(/^[ \t]*/) || [''])[0].length;
          const nextIndent = (nextLineText.match(/^[ \t]*/) || [''])[0].length;
          if (colonLine + 1 <= lineIndex.lineCount && nextLineText.trim().length > 0 && nextIndent <= headerIndent) {
            errorLinesSeen.add(colonLine + 1);
            const ctx = findEnclosingContext(parent, code);
            pushFinding({
              startLine: colonLine + 1,
              endLine: colonLine + 1,
              startColumn: 1,
              endColumn: Math.max(2, nextIndent + 1),
              functionName: ctx.functionName,
              className: ctx.className,
              category: 'syntax',
              severity: 'high',
              errorType: 'IndentationError',
              evidenceStatus: 'confirmed_static_defect',
              description: `Expected an indented block on line ${colonLine + 1} after ":" on line ${colonLine}.`,
              rootCause: buildRootCause({
                whatIsWrong: `Statement on line ${colonLine + 1} is not indented deeper than its compound header on line ${colonLine}.`,
                whereIsProblem: `Line ${colonLine + 1}, column 1 (${filePath}).`,
                whyItHappens: 'Python uses indentation levels to delimit block suites following a ":" header.',
                conditions: 'Always occurs at parse/compile time.',
                expectedBehavior: `Block statements after line ${colonLine} must be consistently indented (typically +4 spaces).`,
                proposedChangeSummary: `Indent the suite beginning on line ${colonLine + 1} relative to line ${colonLine}.`,
                howToTest: 'Parse the updated source and verify block scope nesting.',
                symptomVsRootCause: 'Parser failure in suite body is the symptom; insufficient indentation on the following line is the root cause.',
              }),
              evidence: [
                `Line ${colonLine}: ${lineIndex.getLineText(colonLine).trimEnd()}`,
                `Line ${colonLine + 1}: ${nextLineText}`,
              ],
              confidenceLevel: 'high',
              confidenceExplanation: 'Confirmed by AST Body error immediately following ":" with non-increasing indentation.',
              suggestedRepair: `Indent line ${colonLine + 1} consistently (e.g., 4 spaces deeper than line ${colonLine}).`,
              analysisMethod: 'ast_static',
              repairable: true,
            });
            continue;
          }
        }
      }

      // 1c. Unclosed bracket / paren / brace inside expression
      if (
        parent &&
        ['ParenthesizedExpression', 'ArgList', 'ParamList', 'ArrayExpression', 'DictionaryExpression', 'SetExpression'].includes(
          parent.type.name
        )
      ) {
        const parentText = getNodeText(parent, code);
        const opener = parentText[0];
        const expectedCloser = opener === '(' ? ')' : opener === '[' ? ']' : opener === '{' ? '}' : '';
        if (expectedCloser && !parentText.trimEnd().endsWith(expectedCloser)) {
          const openPos = lineIndex.positionAt(parent.from);
          const errLine = pos.line;
          if (!errorLinesSeen.has(openPos.line)) {
            errorLinesSeen.add(openPos.line);
            const ctx = findEnclosingContext(parent, code);
            pushFinding({
              startLine: openPos.line,
              endLine: errLine,
              startColumn: openPos.column,
              endColumn: pos.column,
              functionName: ctx.functionName,
              className: ctx.className,
              category: 'syntax',
              severity: 'high',
              errorType: 'SyntaxError',
              evidenceStatus: 'confirmed_static_defect',
              description: `Unclosed "${opener}" opened on line ${openPos.line}, missing matching "${expectedCloser}".`,
              rootCause: buildRootCause({
                whatIsWrong: `Delimiter "${opener}" opened at line ${openPos.line}, column ${openPos.column} has no matching "${expectedCloser}".`,
                whereIsProblem: `Lines ${openPos.line}-${errLine} (${filePath}).`,
                whyItHappens: 'Every grouping delimiter "(", "[", or "{" must be closed in proper LIFO order.',
                conditions: 'Always occurs at parse/compile time.',
                expectedBehavior: `Expression or argument/parameter list closes cleanly with "${expectedCloser}".`,
                proposedChangeSummary: `Insert missing "${expectedCloser}" at the end of the unclosed expression on line ${openPos.line}.`,
                howToTest: 'Parse the module and verify balanced delimiters across all statements.',
                symptomVsRootCause: 'Downstream parse error on subsequent lines is the symptom; the unclosed delimiter on line ' + openPos.line + ' is the root cause.',
              }),
              evidence: [`Line ${openPos.line}: ${lineIndex.getLineText(openPos.line).trim()}`],
              confidenceLevel: 'high',
              confidenceExplanation: `Confirmed by AST error inside ${parent.type.name} lacking closing "${expectedCloser}".`,
              suggestedRepair: `Add missing "${expectedCloser}" to close "${opener}" on line ${openPos.line}.`,
              analysisMethod: 'ast_static',
              repairable: openPos.line === errLine || lineIndex.getLineText(openPos.line).includes(opener),
            });
            continue;
          }
        }
      }

      // 1d. Generic AST SyntaxError fallback for malformed expressions / defs
      if (!errorLinesSeen.has(pos.line)) {
        errorLinesSeen.add(pos.line);
        const lineText = lineIndex.getLineText(pos.line);
        const ctx = findEnclosingContext(node, code);
        const isMalformedDef = parent?.type.name === 'FunctionDefinition';
        pushFinding({
          startLine: pos.line,
          endLine: pos.line,
          startColumn: pos.column,
          endColumn: Math.max(pos.column, lineText.length),
          functionName: ctx.functionName,
          className: ctx.className,
          category: 'syntax',
          severity: 'high',
          errorType: 'SyntaxError',
          evidenceStatus: 'confirmed_static_defect',
          description: isMalformedDef
            ? `Malformed Python function definition on line ${pos.line}.`
            : `Invalid Python syntax detected near line ${pos.line}, column ${pos.column}.`,
          rootCause: buildRootCause({
            whatIsWrong: isMalformedDef
              ? `Function definition on line ${pos.line} does not conform to Python "def name(params):" grammar.`
              : `Invalid expression or token sequence near column ${pos.column} on line ${pos.line}.`,
            whereIsProblem: `Line ${pos.line}, column ${pos.column} (${filePath}).`,
            whyItHappens: 'The Python LR parser encountered an unexpected or missing token at this position.',
            conditions: 'Always fails during compilation/parsing.',
            expectedBehavior: 'Valid Python syntax conforming to statement and expression grammar rules.',
            proposedChangeSummary: 'Correct the malformed tokens or statement structure on the flagged line.',
            howToTest: 'Parse the module with Python AST/compiler and run unit tests.',
            symptomVsRootCause: 'Parse tree error node indicates the exact token boundary where valid syntax broke down.',
          }),
          evidence: [`Line ${pos.line}: ${lineText.trim()}`],
          confidenceLevel: 'high',
          confidenceExplanation: 'Confirmed by @lezer/python AST syntax error node.',
          suggestedRepair: `Review and correct the Python syntax on line ${pos.line}: "${lineText.trim()}".`,
          analysisMethod: 'ast_static',
          repairable: false,
        });
      }
    }
  } while (cursor1.next());

  // --------------------------------------------------------------------------
  // PASS 2: Build Lexical Scope Tree, Imports, Functions, Classes, Assignments, Reads
  // --------------------------------------------------------------------------
  const scopes: PythonScopeInfo[] = [];
  const scopeByNodeFrom = new Map<number, PythonScopeInfo>();

  const moduleScope: PythonScopeInfo = {
    id: 'scope_module',
    kind: 'module',
    name: '<module>',
    className: null,
    from: 0,
    to: code.length,
    startLine: 1,
    endLine: lineIndex.lineCount,
    parentId: null,
    defs: new Map(),
    globals: new Set(),
    nonlocals: new Set(),
    allReads: [],
    allAssignments: [],
  };
  scopes.push(moduleScope);
  scopeByNodeFrom.set(0, moduleScope);

  const registerDef = (
    scope: PythonScopeInfo,
    name: string,
    kind: PythonSymbolDef['kind'],
    node: SyntaxNode,
    inferred?: { kind: PythonSymbolDef['inferredType']; target?: string }
  ) => {
    const pos = lineIndex.positionAt(node.from);
    const existing = scope.defs.get(name);
    if (!existing) {
      scope.defs.set(name, {
        name,
        kind,
        from: node.from,
        to: node.to,
        line: pos.line,
        column: pos.column,
        inferredType: inferred?.kind ?? 'unknown',
        inferredTarget: inferred?.target,
        reads: [],
      });
    } else if (inferred && inferred.kind !== 'unknown') {
      if (existing.inferredType === 'unknown' || existing.inferredType === 'none') {
        existing.inferredType = inferred.kind;
      }
      if (inferred.target) existing.inferredTarget = inferred.target;
    }
  };

  // Pre-register scopes and defs via recursive AST walk
  const scopeStack: PythonScopeInfo[] = [moduleScope];
  const currentScope = () => scopeStack[scopeStack.length - 1];

  const isComprehensionNode = (n: SyntaxNode) =>
    [
      'ArrayComprehensionExpression',
      'SetComprehensionExpression',
      'DictionaryComprehensionExpression',
      'GeneratorExpression',
    ].includes(n.type.name);

  const comprehensionLocalsStack: Set<string>[] = [];

  const collectComprehensionTargets = (compNode: SyntaxNode): Set<string> => {
    const names = new Set<string>();
    const children = getChildren(compNode);
    for (let i = 0; i < children.length; i++) {
      if (children[i].type.name === 'for') {
        for (let j = i + 1; j < children.length; j++) {
          if (children[j].type.name === 'in') break;
          const vns: SyntaxNode[] = [];
          extractTargetVarNames(children[j], code, vns);
          for (const vn of vns) names.add(getNodeText(vn, code));
        }
      }
    }
    return names;
  };

  const resolveScopeForRead = (name: string): { scope: PythonScopeInfo; def: PythonSymbolDef } | null => {
    const active = currentScope();
    // If declared global in function, resolve in moduleScope
    if (active.globals.has(name)) {
      const d = moduleScope.defs.get(name);
      return d ? { scope: moduleScope, def: d } : null;
    }
    for (let idx = scopeStack.length - 1; idx >= 0; idx--) {
      const sc = scopeStack[idx];
      if (sc.kind === 'class' && idx !== scopeStack.length - 1) {
        // Python class scope is NOT enclosed for nested methods!
        continue;
      }
      const d = sc.defs.get(name);
      if (d) return { scope: sc, def: d };
    }
    return null;
  };

  const walkScopeTree = (node: SyntaxNode, insideMemberRightSide = false, insideKeywordArgName = false) => {
    if (isTimedOut()) return;
    const nodeType = node.type.name;

    if (nodeType === 'ClassDefinition') {
      const nameNode = node.getChild('VariableName');
      const clsName = nameNode ? getNodeText(nameNode, code) : '<anonymous_class>';
      if (nameNode) {
        classes.push(clsName);
        registerDef(currentScope(), clsName, 'class', nameNode);
      }
      // Visit base classes if ArgList present before pushing class scope
      const argList = node.getChild('ArgList');
      if (argList) {
        walkScopeTree(argList, false, false);
      }
      const posStart = lineIndex.positionAt(node.from);
      const posEnd = lineIndex.positionAt(node.to);
      const clsScope: PythonScopeInfo = {
        id: `scope_cls_${node.from}`,
        kind: 'class',
        name: clsName,
        className: clsName,
        from: node.from,
        to: node.to,
        startLine: posStart.line,
        endLine: posEnd.line,
        parentId: currentScope().id,
        defs: new Map(),
        globals: new Set(),
        nonlocals: new Set(),
        allReads: [],
        allAssignments: [],
      };
      scopes.push(clsScope);
      scopeByNodeFrom.set(node.from, clsScope);
      scopeStack.push(clsScope);
      const body = node.getChild('Body');
      if (body) walkScopeTree(body, false, false);
      scopeStack.pop();
      return;
    }

    if (nodeType === 'FunctionDefinition') {
      const nameNode = node.getChild('VariableName');
      const fnName = nameNode ? getNodeText(nameNode, code) : '<anonymous_fn>';
      const enclosingClass =
        currentScope().kind === 'class' ? currentScope().name : currentScope().className;
      if (nameNode) {
        functions.push(enclosingClass ? `${enclosingClass}.${fnName}` : fnName);
        registerDef(currentScope(), fnName, 'function', nameNode);
      }

      // Decorators & parameter defaults evaluate in enclosing scope
      const paramList = node.getChild('ParamList');
      const posStart = lineIndex.positionAt(node.from);
      const posEnd = lineIndex.positionAt(node.to);
      const fnScope: PythonScopeInfo = {
        id: `scope_fn_${node.from}`,
        kind: 'function',
        name: fnName,
        className: enclosingClass,
        from: node.from,
        to: node.to,
        startLine: posStart.line,
        endLine: posEnd.line,
        parentId: currentScope().id,
        defs: new Map(),
        globals: new Set(),
        nonlocals: new Set(),
        allReads: [],
        allAssignments: [],
      };
      scopes.push(fnScope);
      scopeByNodeFrom.set(node.from, fnScope);

      if (paramList) {
        const paramChildren = getChildren(paramList);
        for (let i = 0; i < paramChildren.length; i++) {
          const ch = paramChildren[i];
          if (ch.type.name === 'VariableName') {
            const pName = getNodeText(ch, code);
            let inferred: { kind: PythonSymbolDef['inferredType']; target?: string } = { kind: 'unknown' };
            if (
              i + 2 < paramChildren.length &&
              paramChildren[i + 1].type.name === 'AssignOp'
            ) {
              inferred = inferValueKind(paramChildren[i + 2], code);
              // Visit default expression in enclosing scope
              walkScopeTree(paramChildren[i + 2], false, false);
            }
            registerDef(fnScope, pName, 'param', ch, inferred);
          } else if (ch.type.name === 'TypeDef') {
            walkScopeTree(ch, false, false);
          }
        }
      }

      scopeStack.push(fnScope);
      const body = node.getChild('Body');
      if (body) walkScopeTree(body, false, false);
      scopeStack.pop();
      return;
    }

    if (nodeType === 'ImportStatement') {
      const children = getChildren(node);
      const importText = getNodeText(node, code).trim();
      imports.push(importText);

      // Handle: import a, b as c  OR  from pkg import x, y as z
      const hasFrom = children.some((c) => c.type.name === 'from');
      const importKeywordIdx = children.findIndex((c) => c.type.name === 'import');
      const startIdx = hasFrom && importKeywordIdx >= 0 ? importKeywordIdx + 1 : 1;

      for (let i = startIdx; i < children.length; i++) {
        const c = children[i];
        if (c.type.name === 'VariableName') {
          const next = children[i + 1];
          const next2 = children[i + 2];
          if (next?.type.name === 'as' && next2?.type.name === 'VariableName') {
            registerDef(currentScope(), getNodeText(next2, code), 'import', next2);
            i += 2;
          } else if (!next || next.type.name !== '.') {
            // In `import os.path` without `as`, Python binds `os`!
            const prev = children[i - 1];
            if (!prev || prev.type.name !== '.') {
              registerDef(currentScope(), getNodeText(c, code), 'import', c);
            }
          }
        }
      }
      return;
    }

    if (nodeType === 'GlobalStatement') {
      for (const ch of getChildren(node)) {
        if (ch.type.name === 'VariableName') {
          currentScope().globals.add(getNodeText(ch, code));
        }
      }
      return;
    }

    if (nodeType === 'NonlocalStatement') {
      for (const ch of getChildren(node)) {
        if (ch.type.name === 'VariableName') {
          currentScope().nonlocals.add(getNodeText(ch, code));
        }
      }
      return;
    }

    if (nodeType === 'AssignStatement') {
      const children = getChildren(node);
      const opIdx = children.findIndex((c) => c.type.name === 'AssignOp');
      if (opIdx > 0) {
        const rhsNodes = children.slice(opIdx + 1);
        for (const rhs of rhsNodes) {
          walkScopeTree(rhs, false, false);
        }
        const rhsNode = rhsNodes[0] || null;
        const rhsText = rhsNode ? getNodeText(rhsNode, code).trim() : '';
        const inferred = inferValueKind(rhsNode, code);

        for (let i = 0; i < opIdx; i++) {
          const target = children[i];
          if (target.type.name === 'TypeDef') {
            walkScopeTree(target, false, false);
            continue;
          }
          // Walk subscripts/member targets for reads (e.g. arr[j] = ... reads arr and j)
          if (target.type.name === 'MemberExpression' || target.type.name === 'Subscript') {
            walkScopeTree(target, false, false);
            continue;
          }
          const vNodes: SyntaxNode[] = [];
          extractTargetVarNames(target, code, vNodes);
          for (const vn of vNodes) {
            const vName = getNodeText(vn, code);
            const pos = lineIndex.positionAt(vn.from);
            currentScope().allAssignments.push({
              name: vName,
              from: vn.from,
              to: vn.to,
              line: pos.line,
              column: pos.column,
              valueText: rhsText,
            });
            if (!currentScope().globals.has(vName) && !currentScope().nonlocals.has(vName)) {
              registerDef(currentScope(), vName, 'local', vn, inferred);
            }
          }
        }
      }
      return;
    }

    if (nodeType === 'UpdateStatement') {
      const children = getChildren(node);
      const target = children[0];
      if (target && target.type.name === 'VariableName') {
        const vName = getNodeText(target, code);
        const pos = lineIndex.positionAt(target.from);
        // UpdateStatement (`x += 1`) both READS and ASSIGNS `x`!
        currentScope().allReads.push({
          name: vName,
          from: target.from,
          to: target.to,
          line: pos.line,
          column: pos.column,
        });
        const resolved = resolveScopeForRead(vName);
        resolved?.def.reads.push({ from: target.from, to: target.to, line: pos.line, column: pos.column });

        currentScope().allAssignments.push({
          name: vName,
          from: target.from,
          to: target.to,
          line: pos.line,
          column: pos.column,
          valueText: getNodeText(node, code),
        });
        if (!currentScope().globals.has(vName) && !currentScope().nonlocals.has(vName)) {
          registerDef(currentScope(), vName, 'local', target);
        }
      } else if (target) {
        walkScopeTree(target, false, false);
      }
      for (let i = 1; i < children.length; i++) {
        walkScopeTree(children[i], false, false);
      }
      return;
    }

    if (nodeType === 'ForStatement') {
      const children = getChildren(node);
      const inIdx = children.findIndex((c) => c.type.name === 'in');
      if (inIdx > 0) {
        for (let i = inIdx + 1; i < children.length; i++) {
          if (children[i].type.name !== 'Body') {
            walkScopeTree(children[i], false, false);
          }
        }
        for (let i = 0; i < inIdx; i++) {
          if (children[i].type.name === 'for' || children[i].type.name === 'async' || children[i].type.name === ',') {
            continue;
          }
          const vNodes: SyntaxNode[] = [];
          extractTargetVarNames(children[i], code, vNodes);
          for (const vn of vNodes) {
            const vName = getNodeText(vn, code);
            const pos = lineIndex.positionAt(vn.from);
            currentScope().allAssignments.push({
              name: vName,
              from: vn.from,
              to: vn.to,
              line: pos.line,
              column: pos.column,
              valueText: 'for_target',
            });
            registerDef(currentScope(), vName, 'for', vn);
          }
        }
        const body = node.getChild('Body');
        if (body) walkScopeTree(body, false, false);
        return;
      }
    }

    if (nodeType === 'WithStatement') {
      const children = getChildren(node);
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (ch.type.name === 'as' && children[i + 1]?.type.name === 'VariableName') {
          registerDef(currentScope(), getNodeText(children[i + 1], code), 'with', children[i + 1]);
          i++;
        } else if (ch.type.name !== 'with' && ch.type.name !== 'async') {
          walkScopeTree(ch, false, false);
        }
      }
      return;
    }

    if (nodeType === 'TryStatement') {
      const children = getChildren(node);
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (ch.type.name === 'as' && children[i + 1]?.type.name === 'VariableName') {
          registerDef(currentScope(), getNodeText(children[i + 1], code), 'except', children[i + 1]);
          i++;
        } else {
          walkScopeTree(ch, false, false);
        }
      }
      return;
    }

    if (isComprehensionNode(node)) {
      const compLocals = collectComprehensionTargets(node);
      comprehensionLocalsStack.push(compLocals);
      for (const ch of getChildren(node)) {
        walkScopeTree(ch, false, false);
      }
      comprehensionLocalsStack.pop();
      return;
    }

    if (nodeType === 'LambdaExpression') {
      const params = new Set<string>();
      const paramList = node.getChild('ParamList');
      if (paramList) {
        for (const ch of getChildren(paramList)) {
          if (ch.type.name === 'VariableName') params.add(getNodeText(ch, code));
        }
      }
      comprehensionLocalsStack.push(params);
      for (const ch of getChildren(node)) {
        if (ch !== paramList) walkScopeTree(ch, false, false);
      }
      comprehensionLocalsStack.pop();
      return;
    }

    if (nodeType === 'ArgList') {
      const argChildren = getChildren(node);
      for (let i = 0; i < argChildren.length; i++) {
        const ch = argChildren[i];
        // Handle keyword argument `foo(bar=val)` -> `bar` before `AssignOp` is NOT a local variable read
        if (
          ch.type.name === 'VariableName' &&
          argChildren[i + 1]?.type.name === 'AssignOp'
        ) {
          i++; // skip '='
          continue;
        }
        walkScopeTree(ch, false, false);
      }
      return;
    }

    if (nodeType === 'MemberExpression') {
      const children = getChildren(node);
      if (children.length > 0) {
        walkScopeTree(children[0], false, false);
      }
      for (let i = 1; i < children.length; i++) {
        const ch = children[i];
        if (ch.type.name === 'PropertyName') continue; // attribute after '.'
        walkScopeTree(ch, false, false);
      }
      return;
    }

    if (nodeType === 'VariableName' && !insideMemberRightSide && !insideKeywordArgName) {
      const name = getNodeText(node, code);
      const isCompLocal = comprehensionLocalsStack.some((set) => set.has(name));
      if (!isCompLocal) {
        const pos = lineIndex.positionAt(node.from);
        currentScope().allReads.push({
          name,
          from: node.from,
          to: node.to,
          line: pos.line,
          column: pos.column,
        });
        const resolved = resolveScopeForRead(name);
        if (resolved) {
          resolved.def.reads.push({
            from: node.from,
            to: node.to,
            line: pos.line,
            column: pos.column,
          });
        }
      }
      return;
    }

    for (const ch of getChildren(node)) {
      walkScopeTree(ch, false, false);
    }
  };

  walkScopeTree(tree.topNode);

  // --------------------------------------------------------------------------
  // PASS 3: NameError, UnboundLocalError, Typo Suggestions, Unused Imports/Vars, Shadowing
  // --------------------------------------------------------------------------
  const scopeById = new Map<string, PythonScopeInfo>();
  for (const sc of scopes) scopeById.set(sc.id, sc);

  const visibleSymbolNames = (scope: PythonScopeInfo): string[] => {
    const names = new Set<string>();
    let cur: PythonScopeInfo | undefined = scope;
    while (cur) {
      for (const k of cur.defs.keys()) names.add(k);
      if (cur.parentId) {
        const parent = scopeById.get(cur.parentId);
        if (parent?.kind === 'class') {
          cur = parent.parentId ? scopeById.get(parent.parentId) : undefined;
        } else {
          cur = parent;
        }
      } else {
        cur = undefined;
      }
    }
    return Array.from(names);
  };

  const canResolveNameInScope = (scope: PythonScopeInfo, name: string): boolean => {
    if (PYTHON_BUILTINS.has(name)) return true;
    let cur: PythonScopeInfo | undefined = scope;
    let isInner = false;
    while (cur) {
      if (isInner && cur.kind === 'class') {
        cur = cur.parentId ? scopeById.get(cur.parentId) : undefined;
        continue;
      }
      if (cur.defs.has(name)) return true;
      cur = cur.parentId ? scopeById.get(cur.parentId) : undefined;
      isInner = true;
    }
    return false;
  };

  for (const scope of scopes) {
    if (isTimedOut()) break;

    // 3a. Undefined variables & UnboundLocalError
    for (const read of scope.allReads) {
      // UnboundLocalError check: assigned locally in function, never a param/import, and read strictly before first assignment
      if (scope.kind === 'function') {
        const localDef = scope.defs.get(read.name);
        if (
          localDef &&
          localDef.kind === 'local' &&
          !scope.globals.has(read.name) &&
          !scope.nonlocals.has(read.name) &&
          read.from < localDef.from
        ) {
          pushFinding({
            startLine: read.line,
            endLine: read.line,
            startColumn: read.column,
            endColumn: read.column + read.name.length - 1,
            functionName: scope.name,
            className: scope.className,
            category: 'runtime',
            severity: 'high',
            errorType: 'UnboundLocalError',
            evidenceStatus: 'potential_runtime_risk',
            description: `Local variable "${read.name}" is referenced on line ${read.line} before its assignment on line ${localDef.line}.`,
            rootCause: buildRootCause({
              whatIsWrong: `Variable "${read.name}" is assigned on line ${localDef.line}, making it a local variable across "${scope.name}", but read earlier on line ${read.line}.`,
              whereIsProblem: `Function "${scope.name}", line ${read.line}, column ${read.column} (${filePath}).`,
              whyItHappens: 'Python determines local variables at compile time for the entire function scope; any assignment without global/nonlocal leaves prior reads unbound.',
              conditions: `Occurs whenever line ${read.line} executes before line ${localDef.line} assigns "${read.name}".`,
              expectedBehavior: `"${read.name}" must be initialized before reading, or declared global/nonlocal if mutating an outer binding.`,
              proposedChangeSummary: `Initialize "${read.name}" before line ${read.line} or add "global ${read.name}" / "nonlocal ${read.name}".`,
              howToTest: `Call ${scope.name}(...) and assert no UnboundLocalError is raised.`,
              symptomVsRootCause: 'Runtime UnboundLocalError is the symptom; compile-time local binding colliding with read-before-assignment is the root cause.',
            }),
            evidence: [
              `Line ${read.line}: ${lineIndex.getLineText(read.line).trim()}`,
              `Line ${localDef.line}: ${lineIndex.getLineText(localDef.line).trim()}`,
            ],
            confidenceLevel: 'high',
            confidenceExplanation: 'Confirmed by Python lexical scope rules: assignment in function body makes binding local.',
            suggestedRepair: `Initialize "${read.name}" before line ${read.line} (or declare global/nonlocal).`,
            analysisMethod: 'ast_static',
            repairable: false,
          });
          continue;
        }
      }

      if (!canResolveNameInScope(scope, read.name)) {
        const candidates = visibleSymbolNames(scope);
        let bestCandidate: string | null = null;
        let bestDist = Infinity;
        for (const cand of candidates) {
          if (cand === read.name) continue;
          const dist = damerauLevenshtein(read.name, cand);
          const maxAllowed = read.name.length <= 4 ? 1 : 2;
          if (dist <= maxAllowed && dist < bestDist) {
            bestDist = dist;
            bestCandidate = cand;
          }
        }
        // Also check builtins for typos of length >= 4
        if (!bestCandidate && read.name.length >= 4) {
          for (const bi of PYTHON_BUILTINS) {
            if (bi.length < 4) continue;
            const dist = damerauLevenshtein(read.name, bi);
            if (dist === 1 && dist < bestDist) {
              bestDist = dist;
              bestCandidate = bi;
            }
          }
        }

        const fnCtx = scope.kind === 'function' ? scope.name : null;
        const clsCtx = scope.className;
        pushFinding({
          startLine: read.line,
          endLine: read.line,
          startColumn: read.column,
          endColumn: read.column + read.name.length - 1,
          functionName: fnCtx,
          className: clsCtx,
          category: 'runtime',
          severity: 'high',
          errorType: 'NameError',
          evidenceStatus: 'confirmed_static_defect',
          description: bestCandidate
            ? `Undefined variable "${read.name}" on line ${read.line}; likely misspelling of "${bestCandidate}".`
            : `Undefined name "${read.name}" referenced on line ${read.line} with no visible definition or import.`,
          rootCause: buildRootCause({
            whatIsWrong: bestCandidate
              ? `Identifier "${read.name}" is not defined in any enclosing scope, while "${bestCandidate}" is defined in scope (edit distance ${bestDist}).`
              : `Identifier "${read.name}" is referenced without prior assignment, parameter, import, or built-in definition.`,
            whereIsProblem: `Line ${read.line}, column ${read.column}${fnCtx ? ` in function "${fnCtx}"` : ''} (${filePath}).`,
            whyItHappens: bestCandidate
              ? `Likely identifier typo ("${read.name}" instead of "${bestCandidate}").`
              : `Missing variable definition, parameter, or import for "${read.name}".`,
            conditions: `Triggers NameError whenever execution reaches line ${read.line}.`,
            expectedBehavior: bestCandidate
              ? `References defined symbol "${bestCandidate}".`
              : `References a valid defined identifier.`,
            proposedChangeSummary: bestCandidate
              ? `Replace misspelled identifier "${read.name}" with "${bestCandidate}" on line ${read.line}.`
              : `Define or import "${read.name}" before line ${read.line}.`,
            howToTest: `Invoke ${fnCtx || 'the code'} and assert the expected return value without raising NameError.`,
            symptomVsRootCause: 'NameError at runtime is the symptom; the undefined/misspelled identifier reference is the root cause.',
          }),
          evidence: [
            `Line ${read.line}: ${lineIndex.getLineText(read.line).trim()}`,
            ...(bestCandidate
              ? [`Closest defined symbol in scope: "${bestCandidate}" (Damerau-Levenshtein distance ${bestDist})`]
              : []),
          ],
          confidenceLevel: bestCandidate ? 'high' : 'medium',
          confidenceExplanation: bestCandidate
            ? `Identifier "${read.name}" is absent from lexical scopes and matches visible symbol "${bestCandidate}" within edit distance ${bestDist}.`
            : `Identifier "${read.name}" was not found in local, enclosing, module, or Python builtin scopes.`,
          suggestedRepair: bestCandidate
            ? `Replace "${read.name}" with "${bestCandidate}"`
            : `Define or import "${read.name}" before use`,
          analysisMethod: 'ast_static',
          repairable: Boolean(bestCandidate),
        });
      }
    }

    // 3b. Unused imports, unused local variables, shadowed builtins
    for (const [symName, def] of scope.defs.entries()) {
      if (symName.startsWith('_')) continue;

      if (def.kind === 'import' && def.reads.length === 0) {
        pushFinding({
          startLine: def.line,
          endLine: def.line,
          startColumn: def.column,
          endColumn: def.column + symName.length - 1,
          functionName: scope.kind === 'function' ? scope.name : null,
          className: scope.className,
          category: 'quality',
          severity: 'low',
          errorType: 'UnusedImport',
          evidenceStatus: 'code_quality_recommendation',
          description: `Imported symbol "${symName}" on line ${def.line} is never referenced.`,
          rootCause: buildRootCause({
            whatIsWrong: `Import "${symName}" has zero usages anywhere in the analyzed scope.`,
            whereIsProblem: `Line ${def.line}, column ${def.column} (${filePath}).`,
            whyItHappens: 'Module or symbol was imported but never used in executable statements.',
            conditions: 'Static code quality issue (adds unnecessary module load overhead).',
            expectedBehavior: 'Remove unused imports or use them if intended.',
            proposedChangeSummary: `Remove unused import on line ${def.line}.`,
            howToTest: 'Verify module still parses and existing tests pass after removing unused import.',
            symptomVsRootCause: 'Dead import statement bloats dependencies without affecting runtime output unless module has side effects.',
          }),
          evidence: [`Line ${def.line}: ${lineIndex.getLineText(def.line).trim()}`],
          confidenceLevel: 'high',
          confidenceExplanation: 'AST symbol table shows zero read references to imported binding.',
          suggestedRepair: `Remove unused import "${symName}" on line ${def.line}`,
          analysisMethod: 'ast_static',
          repairable: false, // Only treat code quality cleanup as optional, don't force unnecessary edits unless requested or sole safe cleanup
        });
      } else if (def.kind === 'local' && def.reads.length === 0 && scope.kind === 'function') {
        pushFinding({
          startLine: def.line,
          endLine: def.line,
          startColumn: def.column,
          endColumn: def.column + symName.length - 1,
          functionName: scope.name,
          className: scope.className,
          category: 'quality',
          severity: 'low',
          errorType: 'UnusedVariable',
          evidenceStatus: 'code_quality_recommendation',
          description: `Local variable "${symName}" assigned on line ${def.line} in "${scope.name}" is never read.`,
          rootCause: buildRootCause({
            whatIsWrong: `Variable "${symName}" is assigned a value on line ${def.line} but never used afterward.`,
            whereIsProblem: `Function "${scope.name}", line ${def.line}, column ${def.column} (${filePath}).`,
            whyItHappens: 'Value is computed and stored without being consumed, possibly indicating dead code or a typo elsewhere.',
            conditions: 'Static code quality warning.',
            expectedBehavior: `Either consume "${symName}" or prefix with "_" / remove if unnecessary.`,
            proposedChangeSummary: `Verify whether "${symName}" should be used (for example, in a return expression) or removed.`,
            howToTest: `Review function "${scope.name}" logic and add assertion tests.`,
            symptomVsRootCause: 'Unused local assignment often accompanies a misspelled return variable or leftover debug state.',
          }),
          evidence: [`Line ${def.line}: ${lineIndex.getLineText(def.line).trim()}`],
          confidenceLevel: 'high',
          confidenceExplanation: 'Local variable has zero reads in function scope.',
          suggestedRepair: `Check if "${symName}" was meant to be used, or remove the unused assignment.`,
          analysisMethod: 'ast_static',
          repairable: false,
        });
      }

      if (
        (def.kind === 'local' || def.kind === 'param') &&
        SHADOW_SENSITIVE_BUILTINS.has(symName)
      ) {
        pushFinding({
          startLine: def.line,
          endLine: def.line,
          startColumn: def.column,
          endColumn: def.column + symName.length - 1,
          functionName: scope.kind === 'function' ? scope.name : null,
          className: scope.className,
          category: 'quality',
          severity: 'low',
          errorType: 'ShadowedBuiltin',
          evidenceStatus: 'code_quality_recommendation',
          description: `Variable/parameter "${symName}" on line ${def.line} shadows Python built-in "${symName}".`,
          rootCause: buildRootCause({
            whatIsWrong: `Local binding "${symName}" overrides access to Python's built-in "${symName}" within this scope.`,
            whereIsProblem: `Line ${def.line}, column ${def.column} (${filePath}).`,
            whyItHappens: 'Using a built-in identifier as a variable or parameter name hides the built-in in lexical lookup.',
            conditions: `Triggers TypeError/NameError if the built-in "${symName}" is later called inside the same scope.`,
            expectedBehavior: 'Use descriptive non-builtin identifier names (e.g., items, total_sum, user_id).',
            proposedChangeSummary: `Consider renaming "${symName}" to a domain-specific name.`,
            howToTest: 'Verify builtin functions remain callable where needed.',
            symptomVsRootCause: 'Potential future TypeError when calling shadowed builtin stems from choosing a builtin identifier name.',
          }),
          evidence: [`Line ${def.line}: ${lineIndex.getLineText(def.line).trim()}`],
          confidenceLevel: 'high',
          confidenceExplanation: `"${symName}" is a core Python built-in identifier.`,
          suggestedRepair: `Rename "${symName}" to avoid shadowing Python built-in "${symName}".`,
          analysisMethod: 'ast_static',
          repairable: false,
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // PASS 4: Structural AST Detectors (Loops, Arithmetic, Division, Mutable Defaults, CFG, Runtime Risks)
  // --------------------------------------------------------------------------
  const userDescLower = (options?.description || '').toLowerCase();
  const findScopeForNode = (node: SyntaxNode): PythonScopeInfo => {
    let cur: SyntaxNode | null = node;
    while (cur) {
      const sc = scopeByNodeFrom.get(cur.from);
      if (sc) return sc;
      cur = cur.parent;
    }
    return moduleScope;
  };

  const cursor4 = tree.cursor();
  do {
    if (isTimedOut()) break;
    const node = cursor4.node;
    const nodeType = node.type.name;

    // 4a. Mutable default arguments in FunctionDefinition ParamList
    if (nodeType === 'FunctionDefinition') {
      const fnScope = scopeByNodeFrom.get(node.from);
      const fnName = fnScope?.name || '<anonymous>';
      const clsName = fnScope?.className || null;
      const paramList = node.getChild('ParamList');
      if (paramList) {
        const pChildren = getChildren(paramList);
        for (let i = 0; i < pChildren.length; i++) {
          if (
            pChildren[i].type.name === 'VariableName' &&
            pChildren[i + 1]?.type.name === 'AssignOp' &&
            pChildren[i + 2]
          ) {
            const paramName = getNodeText(pChildren[i], code);
            const defaultValNode = pChildren[i + 2];
            const valType = defaultValNode.type.name;
            const valText = getNodeText(defaultValNode, code).trim();
            const isMutableLiteral =
              valType === 'ArrayExpression' ||
              valType === 'DictionaryExpression' ||
              valType === 'SetExpression' ||
              (valType === 'CallExpression' && /^(?:list|dict|set)\(\s*\)$/.test(valText));

            if (isMutableLiteral) {
              const pPos = lineIndex.positionAt(defaultValNode.from);
              pushFinding({
                startLine: pPos.line,
                endLine: pPos.line,
                startColumn: pPos.column,
                endColumn: pPos.column + valText.length - 1,
                functionName: fnName,
                className: clsName,
                category: 'quality',
                severity: 'medium',
                errorType: 'MutableDefaultArgument',
                evidenceStatus: 'confirmed_static_defect',
                description: `Function "${fnName}" uses a mutable default argument (${paramName}=${valText}) on line ${pPos.line}, causing shared state across calls.`,
                rootCause: buildRootCause({
                  whatIsWrong: `Default value "${valText}" for parameter "${paramName}" is mutable and evaluated once at function definition time.`,
                  whereIsProblem: `Function "${fnName}", line ${pPos.line}, column ${pPos.column} (${filePath}).`,
                  whyItHappens: 'Python evaluates default parameter expressions once when "def" runs and reuses the exact same object across subsequent calls that omit the argument.',
                  conditions: `Occurs whenever "${fnName}" is called multiple times without explicitly passing "${paramName}" and the body mutates "${paramName}".`,
                  expectedBehavior: `Each call omitting "${paramName}" receives a fresh independent container.`,
                  proposedChangeSummary: `Default "${paramName}=None" and initialize "${paramName} = ${valText}" inside the function body when "${paramName} is None".`,
                  howToTest: `Call ${fnName}(1) and then ${fnName}(2) without passing ${paramName}; assert each call gets its own independent collection.`,
                  symptomVsRootCause: 'Unexpected accumulated items across separate calls is the symptom; Python single-evaluation mutable default binding is the root cause.',
                }),
                evidence: [`Line ${pPos.line}: ${lineIndex.getLineText(pPos.line).trim()}`],
                confidenceLevel: 'high',
                confidenceExplanation: 'AST ParamList directly contains a mutable container literal as default value.',
                suggestedRepair: `Change "${paramName}=${valText}" to "${paramName}=None" and initialize "${paramName} = ${valText}" if "${paramName} is None".`,
                analysisMethod: 'ast_static',
                repairable: true,
              });
            }
          }
        }
      }

      // 4b. Control-flow checks inside Function Body (Unreachable statements & Missing return path)
      const fnBody = node.getChild('Body');
      if (fnBody) {
        const stmts = getAllStatementsInBody(fnBody);
        for (let sIdx = 0; sIdx < stmts.length - 1; sIdx++) {
          if (isTerminatingStatement(stmts[sIdx], code)) {
            const unreach = stmts[sIdx + 1];
            const uPos = lineIndex.positionAt(unreach.from);
            pushFinding({
              startLine: uPos.line,
              endLine: lineIndex.positionAt(unreach.to).line,
              startColumn: uPos.column,
              endColumn: Math.max(uPos.column, lineIndex.positionAt(unreach.to).column),
              functionName: fnName,
              className: clsName,
              category: 'quality',
              severity: 'medium',
              errorType: 'UnreachableCode',
              evidenceStatus: 'confirmed_static_defect',
              description: `Unreachable statement on line ${uPos.line} in "${fnName}" after unconditional terminating statement on line ${lineIndex.positionAt(stmts[sIdx].from).line}.`,
              rootCause: buildRootCause({
                whatIsWrong: `Statement "${getNodeText(unreach, code).split('\n')[0].trim()}" can never execute.`,
                whereIsProblem: `Function "${fnName}", line ${uPos.line} (${filePath}).`,
                whyItHappens: 'Preceding control flow guarantees return/raise/break before reaching this line.',
                conditions: 'Dead code in all execution paths.',
                expectedBehavior: 'Remove unreachable statements or restructure branching logic.',
                proposedChangeSummary: `Remove unreachable statement at line ${uPos.line} or inspect control flow.`,
                howToTest: 'Verify branch coverage reaches intended statements.',
                symptomVsRootCause: 'Dead code execution skip is caused by an unconditional exit statement dominating subsequent lines.',
              }),
              evidence: [
                `Line ${lineIndex.positionAt(stmts[sIdx].from).line}: ${lineIndex.getLineText(lineIndex.positionAt(stmts[sIdx].from).line).trim()}`,
                `Line ${uPos.line}: ${lineIndex.getLineText(uPos.line).trim()}`,
              ],
              confidenceLevel: 'high',
              confidenceExplanation: 'AST block sequence places statement directly after an unconditional return/raise/break/continue.',
              suggestedRepair: `Remove unreachable code on line ${uPos.line} or move it before the exit statement.`,
              analysisMethod: 'ast_static',
              repairable: false,
            });
            break;
          }
        }

        // Missing return path check: if function returns explicit value in an if/elif branch, yet falls through without final return/else return
        if (bodyReturnsValue(fnBody, code) && !bodyDefinitelyReturnsOrRaises(fnBody, code)) {
          const endPos = lineIndex.positionAt(fnBody.to);
          pushFinding({
            startLine: endPos.line,
            endLine: endPos.line,
            startColumn: 1,
            endColumn: Math.max(1, lineIndex.getLineText(endPos.line).length),
            functionName: fnName,
            className: clsName,
            category: 'quality',
            severity: 'medium',
            errorType: 'MissingReturnPath',
            evidenceStatus: 'potential_runtime_risk',
            description: `Function "${fnName}" returns a value on some paths but falls through with implicit None on another path.`,
            rootCause: buildRootCause({
              whatIsWrong: `At least one execution branch in "${fnName}" reaches the end of the function without a return or raise statement while other branches return a value.`,
              whereIsProblem: `Function "${fnName}", lines ${lineIndex.positionAt(node.from).line}-${endPos.line} (${filePath}).`,
              whyItHappens: 'Conditional branches return explicitly, leaving the fallthrough path to return None implicitly.',
              conditions: 'Triggers implicit None return (and potential downstream TypeError/AttributeError) when the unreturned branch is taken.',
              expectedBehavior: 'All non-raising execution paths should return a consistent value (or explicitly return None / raise an exception).',
              proposedChangeSummary: `Add an explicit fallback return or raise statement at the end of "${fnName}".`,
              howToTest: `Test "${fnName}" with inputs that exercise the false/fallthrough branch.`,
              symptomVsRootCause: 'Unexpected None return value on edge inputs stems from an unhandled control-flow path.',
            }),
            evidence: [`Function "${fnName}" has conditional value returns without guaranteed exit on all paths.`],
            confidenceLevel: 'medium',
            confidenceExplanation: 'Control-flow check found explicit non-None return inside branch without dominating return/raise on fallthrough.',
            suggestedRepair: `Add an explicit fallback return or raise on the remaining path in "${fnName}".`,
            analysisMethod: 'ast_static',
            repairable: false,
          });
        }

        // Check if single-expression arithmetic function contradicts explicit user intent (Test 2 vs Test 9!)
        if (stmts.length === 1 && stmts[0].type.name === 'ReturnStatement') {
          const retExpr = unwrapParens(getChildren(stmts[0]).find((c) => c.type.name !== 'return') || null);
          if (retExpr && retExpr.type.name === 'BinaryExpression') {
            const bChildren = getChildren(retExpr);
            const opNode = bChildren.find((c) => c.type.name === 'ArithOp');
            if (opNode) {
              const op = getNodeText(opNode, code).trim();
              const pos = lineIndex.positionAt(opNode.from);
              const wantsAdd =
                /\b(sum|add|addition|plus|total)\b/.test(userDescLower) ||
                /\breturn\s+a\s*\+\s*b\b/.test(userDescLower);
              const wantsSub = /\b(subtract|subtraction|difference|minus)\b/.test(userDescLower);
              const wantsMul = /\b(multiply|multiplication|product|times)\b/.test(userDescLower);
              const wantsDiv = /\b(divide|division|quotient)\b/.test(userDescLower);

              let expectedOp: string | null = null;
              let expectedWord = '';
              if ([wantsAdd,wantsSub,wantsMul,wantsDiv].filter(Boolean).length > 1) {
                // Multiple incompatible operations require more context.
              } else if (wantsAdd && op !== '+') {
                expectedOp = '+';
                expectedWord = 'addition (+)';
              } else if (wantsSub && op !== '-') {
                expectedOp = '-';
                expectedWord = 'subtraction (-)';
              } else if (wantsMul && op !== '*') {
                expectedOp = '*';
                expectedWord = 'multiplication (*)';
              } else if (wantsDiv && op !== '/' && op !== '//') {
                expectedOp = '/';
                expectedWord = 'division (/)';
              }

              if (expectedOp) {
                pushFinding({
                  startLine: pos.line,
                  endLine: pos.line,
                  startColumn: pos.column,
                  endColumn: pos.column + op.length - 1,
                  functionName: fnName,
                  className: clsName,
                  category: 'logical',
                  severity: 'high',
                  errorType: 'LogicalError',
                  evidenceStatus: 'suspected_logical_defect',
                  description: `Arithmetic operator "${op}" on line ${pos.line} contradicts stated requirement expecting ${expectedWord}.`,
                  rootCause: buildRootCause({
                    whatIsWrong: `Function "${fnName}" uses operator "${op}" in "${getNodeText(stmts[0], code).trim()}", whereas the supplied specification requires ${expectedWord}.`,
                    whereIsProblem: `Function "${fnName}", line ${pos.line}, column ${pos.column} (${filePath}).`,
                    whyItHappens: `Wrong arithmetic operator "${op}" was written instead of "${expectedOp}".`,
                    conditions: 'Affects every call to the function with non-canceling operands.',
                    expectedBehavior: `Compute result using "${expectedOp}" (${expectedWord}).`,
                    proposedChangeSummary: `Replace operator "${op}" with "${expectedOp}" on line ${pos.line}.`,
                    howToTest: `Call ${fnName} with representative sample inputs and assert result matches ${expectedWord}.`,
                    symptomVsRootCause: 'Incorrect computed numeric output is the symptom; mismatched arithmetic operator is the root cause.',
                  }),
                  evidence: [
                    `Line ${pos.line}: ${lineIndex.getLineText(pos.line).trim()}`,
                    `Requirement context indicates ${expectedWord}.`,
                  ],
                  confidenceLevel: 'high',
                  confidenceExplanation: 'Explicit user requirement specifies expected operation that directly conflicts with AST ArithOp.',
                  suggestedRepair: `Replace "${op}" with "${expectedOp}" in "${getNodeText(retExpr, code).trim()}"`,
                  analysisMethod: 'ast_static',
                  repairable: true,
                });
              }
            }
          }
        }
      }
    }

    // 4c. ForStatement Loop Boundary + TypeError (for x in len(arr)) analysis
    if (nodeType === 'ForStatement') {
      const { targets, iterNode, bodyNode } = getForLoopTargetsAndIter(node, code);
      const enclosingScope = findScopeForNode(node);
      const enclosingCtx = findEnclosingContext(node, code);

      if (iterNode && iterNode.type.name === 'CallExpression') {
        const callee = iterNode.firstChild;
        const calleeName = callee ? getNodeText(callee, code).trim() : '';
        const argList = iterNode.getChild('ArgList');
        const posIter = lineIndex.positionAt(iterNode.from);

        // Pattern: `for i in len(arr):` (missing range)
        if (calleeName === 'len' && argList) {
          pushFinding({
            startLine: posIter.line,
            endLine: posIter.line,
            startColumn: posIter.column,
            endColumn: posIter.column + getNodeText(iterNode, code).length - 1,
            functionName: enclosingCtx.functionName,
            className: enclosingCtx.className,
            category: 'runtime',
            severity: 'high',
            errorType: 'TypeError',
            evidenceStatus: 'confirmed_static_defect',
            description: `Loop iterates directly over "${getNodeText(iterNode, code)}" (int) on line ${posIter.line}, raising TypeError: 'int' object is not iterable.`,
            rootCause: buildRootCause({
              whatIsWrong: `"len(...)" returns an integer, which cannot be iterated directly in a for-loop.`,
              whereIsProblem: `Line ${posIter.line}, column ${posIter.column} (${filePath}).`,
              whyItHappens: 'Missing "range(...)" wrapper around "len(...)".',
              conditions: 'Always raises TypeError when loop executes.',
              expectedBehavior: `Iterate over index sequence produced by range(${getNodeText(iterNode, code)}).`,
              proposedChangeSummary: `Wrap "${getNodeText(iterNode, code)}" in "range(${getNodeText(iterNode, code)})".`,
              howToTest: 'Execute loop on both empty and non-empty sequences.',
              symptomVsRootCause: 'TypeError on iteration is caused by omitting range() around len().',
            }),
            evidence: [`Line ${posIter.line}: ${lineIndex.getLineText(posIter.line).trim()}`],
            confidenceLevel: 'high',
            confidenceExplanation: 'AST shows ForStatement iterable is a direct CallExpression to builtin len().',
            suggestedRepair: `Wrap in range(${getNodeText(iterNode, code)})`,
            analysisMethod: 'ast_static',
            repairable: true,
          });
        }

        // Pattern: `for <var> in range(<bounds>):`
        if (calleeName === 'range' && argList && targets.length === 1 && bodyNode) {
          const loopVar = targets[0];
          const args = getChildren(argList).filter(
            (c) => c.type.name !== '(' && c.type.name !== ')' && c.type.name !== ',' && !c.type.isError
          );
          const stopExpr = args.length === 1 ? args[0] : args.length >= 2 ? args[1] : null;
          if (stopExpr) {
            const stopTerms = parseAdditiveExpr(stopExpr, code).terms;
            const bodyText = getNodeText(bodyNode, code);

            // Subcase 1: Direct off-by-one `range(len(seq) + 1)` with `seq[loopVar]` (or any subscript of `seq`)
            const lenTerm = stopTerms.find((t) => t.sign === 1 && /^len\(\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\)$/.test(t.text));
            const plusOneTerm = stopTerms.find((t) => t.sign === 1 && t.text === '1');
            const minusTerms = stopTerms.filter((t) => t.sign === -1);

            if (lenTerm && plusOneTerm && minusTerms.length === 0 && stopTerms.length === 2) {
              const seqName = lenTerm.text.replace(/^len\(\s*|\s*\)$/g, '').trim();
              // Verify seq is indexed inside body (or no negative-proof guard)
              const subscriptMatches: SyntaxNode[] = [];
              const cBody = bodyNode.cursor();
              do {
                if (cBody.node.type.name === 'MemberExpression') {
                  const sub = cBody.node.getChild('Subscript');
                  const base = cBody.node.firstChild;
                  if (sub && base) {
                    const baseName = getNodeText(base, code).trim();
                    const subText = getNodeText(sub, code);
                    if (
                      baseName === seqName ||
                      (damerauLevenshtein(baseName, seqName) <= 2 && subText.includes(loopVar))
                    ) {
                      subscriptMatches.push(sub);
                    }
                  }
                }
              } while (cBody.next() && cBody.node.from <= bodyNode.to);

              if (subscriptMatches.length > 0 && !checkForwardGuardInScope(bodyText, loopVar, seqName, 0)) {
                const sPos = lineIndex.positionAt(stopExpr.from);
                const endPos = lineIndex.positionAt(stopExpr.to);
                const subLine = lineIndex.positionAt(subscriptMatches[0].from).line;
                pushFinding({
                  startLine: sPos.line,
                  endLine: endPos.line,
                  startColumn: sPos.column,
                  endColumn: Math.max(sPos.column, endPos.column - 1),
                  functionName: enclosingCtx.functionName,
                  className: enclosingCtx.className,
                  category: 'logical',
                  severity: 'high',
                  errorType: 'IndexError',
                  evidenceStatus: 'potential_runtime_risk',
                  description: `Off-by-one loop bound "${getNodeText(stopExpr, code)}" on line ${sPos.line} reaches index len(${seqName}), causing IndexError when indexing "${seqName}" on line ${subLine}.`,
                  rootCause: buildRootCause({
                    whatIsWrong: `Loop upper bound "${getNodeText(stopExpr, code)}" includes index len(${seqName}), which is one element past the valid 0..len(${seqName})-1 index range.`,
                    whereIsProblem: `Line ${sPos.line} (loop bound) and line ${subLine} (subscript access "${seqName}[...]") in ${filePath}.`,
                    whyItHappens: 'Python lists/sequences are 0-indexed, so valid indices end at len(sequence) - 1; adding + 1 causes the final iteration to exceed the sequence length.',
                    conditions: `Occurs on the final iteration when ${loopVar} == len(${seqName}) for any non-empty or empty sequence if indexed.`,
                    expectedBehavior: `Iterate over indices 0 through len(${seqName}) - 1 using range(len(${seqName})).`,
                    proposedChangeSummary: `Replace "${getNodeText(stopExpr, code)}" with "len(${seqName})".`,
                    howToTest: `Test with an empty list [], a single-element list [1], and a multi-element list [10, 20, 30].`,
                    symptomVsRootCause: 'Runtime IndexError at subscript access is the symptom; the + 1 off-by-one loop bound is the root cause.',
                  }),
                  evidence: [
                    `Line ${sPos.line}: ${lineIndex.getLineText(sPos.line).trim()}`,
                    `Line ${subLine}: ${lineIndex.getLineText(subLine).trim()}`,
                  ],
                  confidenceLevel: 'high',
                  confidenceExplanation: `AST confirms range(${getNodeText(stopExpr, code)}) combined with unguarded subscript ${seqName}[...] inside the loop body.`,
                  suggestedRepair: `Change "${getNodeText(stopExpr, code)}" to "len(${seqName})"`,
                  analysisMethod: 'ast_static',
                  repairable: true,
                });
              }
            }

            // Subcase 2: Forward offset indexing inside loop (e.g. arr[j + 1] inside range(n - i) or range(len(arr)) or range(n))
            // General AST scan: collect all Subscript accesses inside body (excluding nested inner loops with shadowed vars)
            const forwardAccesses: Array<{ seqName: string; offset: number; subNode: SyntaxNode }> = [];
            const walkBodySubscripts = (n: SyntaxNode) => {
              if (n.type.name === 'ForStatement' && n !== node) {
                const inner = getForLoopTargetsAndIter(n, code);
                if (inner.targets.includes(loopVar)) return;
              }
              if (n.type.name === 'MemberExpression') {
                const base = n.firstChild;
                const sub = n.getChild('Subscript');
                if (base && sub) {
                  const seqName = getNodeText(base, code).trim();
                  const subInner = getChildren(sub).find(
                    (c) => c.type.name !== '[' && c.type.name !== ']' && !c.type.isError
                  );
                  if (subInner && !subInner.getChild(':')) {
                    const offset = getSubscriptAddOffset(subInner, loopVar, code);
                    if (offset !== null && offset > 0) {
                      forwardAccesses.push({ seqName, offset, subNode: n });
                    }
                  }
                }
              }
              let ch = n.firstChild;
              while (ch) {
                walkBodySubscripts(ch);
                ch = ch.nextSibling;
              }
            };
            walkBodySubscripts(bodyNode);

            if (forwardAccesses.length > 0) {
              const maxOffset = Math.max(...forwardAccesses.map((a) => a.offset));
              const seqName = forwardAccesses[0].seqName;
              const subLine = lineIndex.positionAt(forwardAccesses[0].subNode.from).line;

              // Determine if stopExpr already accounts for - maxOffset!
              const baseLenVars = new Set<string>([`len(${seqName})`, `len( ${seqName} )`]);
              for (const [sym, def] of enclosingScope.defs.entries()) {
                if (def.inferredType === 'len_of' && def.inferredTarget === seqName) {
                  baseLenVars.add(sym);
                }
              }

              const hasBaseLenTerm = stopTerms.some((t) => t.sign === 1 && baseLenVars.has(t.text));
              const netConst = stopTerms
                .filter((t) => /^\d+$/.test(t.text))
                .reduce((acc, t) => acc + t.sign * parseInt(t.text, 10), 0);

              // Also check if another variable subtracted in stopExpr is an outer loop variable starting at 0
              const subtractedVars = stopTerms.filter((t) => t.sign === -1 && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(t.text));
              // If netConst > -maxOffset (e.g. 0 instead of -1, or +1), and not guarded, then when subtractedVars = 0 (first iteration),
              // loopVar reaches len(seqName) - 1, making seqName[loopVar + maxOffset] out of bounds!
              if (
                hasBaseLenTerm &&
                netConst > -maxOffset &&
                !checkForwardGuardInScope(bodyText, loopVar, seqName, maxOffset)
              ) {
                const sPos = lineIndex.positionAt(stopExpr.from);
                const endPos = lineIndex.positionAt(stopExpr.to);
                const missingDiff = netConst + maxOffset;
                const currentStopText = getNodeText(stopExpr, code).trim();
                const subOp = currentStopText.includes(' - ') ? ' - ' : '-';
                const recommendedStopText =
                  netConst === 0
                    ? `${currentStopText}${subOp}${maxOffset}`
                    : `${stopTerms.filter((t) => !/^\d+$/.test(t.text)).map((t, idx) => (idx === 0 && t.sign === 1 ? t.text : `${t.sign === 1 ? '+' : '-'}${t.text}`)).join('')}${subOp}${maxOffset}`;

                const outerDesc =
                  subtractedVars.length > 0
                    ? `when outer variable "${subtractedVars.map((v) => v.text).join(', ')}" starts at 0`
                    : 'on the final iteration';

                pushFinding({
                  startLine: sPos.line,
                  endLine: endPos.line,
                  startColumn: sPos.column,
                  endColumn: Math.max(sPos.column, endPos.column - 1),
                  functionName: enclosingCtx.functionName,
                  className: enclosingCtx.className,
                  category: 'logical',
                  severity: 'high',
                  errorType: 'IndexError',
                  evidenceStatus: 'potential_runtime_risk',
                  description: `Incorrect loop boundary "${currentStopText}" on line ${sPos.line}: accessing "${getNodeText(forwardAccesses[0].subNode, code)}" on line ${subLine} goes out of bounds when ${loopVar} + ${maxOffset} >= len(${seqName}).`,
                  rootCause: buildRootCause({
                    whatIsWrong: `Loop bound "range(${currentStopText})" allows "${loopVar}" to reach len(${seqName}) - 1 (${outerDesc}), so "${getNodeText(forwardAccesses[0].subNode, code)}" accesses index len(${seqName}) + ${maxOffset - 1}.`,
                    whereIsProblem: `Line ${sPos.line} (loop boundary "${currentStopText}") and line ${subLine} (forward subscript "${getNodeText(forwardAccesses[0].subNode, code)}") in ${filePath}.`,
                    whyItHappens: `Forward indexing by +${maxOffset} requires the loop upper bound to stop ${maxOffset} step(s) earlier (missing "- ${missingDiff}") so ${loopVar} + ${maxOffset} < len(${seqName}) always holds.`,
                    conditions: `Triggers IndexError for any non-empty "${seqName}" (${outerDesc}, at ${loopVar} = len(${seqName}) - 1).`,
                    expectedBehavior: `Loop upper bound ensures ${loopVar} + ${maxOffset} < len(${seqName}) across every iteration.`,
                    proposedChangeSummary: `Adjust loop bound from "range(${currentStopText})" to "range(${recommendedStopText})".`,
                    howToTest: `Run ${enclosingCtx.functionName || 'the function'} on empty [], single-element [1], reverse-sorted [3, 2, 1], and multi-element lists.`,
                    symptomVsRootCause: `Runtime IndexError at "${getNodeText(forwardAccesses[0].subNode, code)}" is the symptom; the missing "- ${missingDiff}" offset in range(${currentStopText}) is the root cause.`,
                  }),
                  evidence: [
                    `Line ${sPos.line}: ${lineIndex.getLineText(sPos.line).trim()}`,
                    `Line ${subLine}: ${lineIndex.getLineText(subLine).trim()}`,
                    ...(enclosingScope.defs.has(seqName) || baseLenVars.size > 1
                      ? [`Loop variable "${loopVar}" reaches ${currentStopText} - 1 while subscript reads "${seqName}[${loopVar} + ${maxOffset}]".`]
                      : []),
                  ],
                  confidenceLevel: 'high',
                  confidenceExplanation: `AST proves "${seqName}" length bound "${currentStopText}" has constant offset ${netConst} while loop body reads "${seqName}[${loopVar} + ${maxOffset}]" without bounds guard.`,
                  suggestedRepair: `Change "range(${currentStopText})" to "range(${recommendedStopText})"`,
                  analysisMethod: 'ast_static',
                  repairable: true,
                });
              }
            }
          }
        }
      }
    }

    // 4d. WhileStatement Infinite Loop Risk
    if (nodeType === 'WhileStatement') {
      const children = getChildren(node);
      const condNode = children.find((c) => c.type.name !== 'while' && c.type.name !== 'Body');
      const bodyNode = node.getChild('Body');
      const enclosingCtx = findEnclosingContext(node, code);
      if (condNode && bodyNode) {
        const condText = getNodeText(condNode, code).trim();
        const escaped = hasLoopEscape(bodyNode, code);
        const wPos = lineIndex.positionAt(node.from);

        if ((condText === 'True' || condText === '1') && !escaped) {
          pushFinding({
            startLine: wPos.line,
            endLine: wPos.line,
            startColumn: wPos.column,
            endColumn: wPos.column + lineIndex.getLineText(wPos.line).trim().length,
            functionName: enclosingCtx.functionName,
            className: enclosingCtx.className,
            category: 'quality',
            severity: 'high',
            errorType: 'InfiniteLoopRisk',
            evidenceStatus: 'potential_runtime_risk',
            description: `Unbounded "while ${condText}:" loop on line ${wPos.line} contains no break, return, raise, yield, or exit statement.`,
            rootCause: buildRootCause({
              whatIsWrong: `Infinite loop condition "while ${condText}:" lacks an apparent exit path inside its loop body.`,
              whereIsProblem: `Line ${wPos.line} (${filePath}).`,
              whyItHappens: 'Loop condition never evaluates to False and body never executes break/return/raise.',
              conditions: 'Hangs indefinitely once the loop is entered (unless interrupted externally).',
              expectedBehavior: 'Loop terminates via a clear exit condition, break, or return.',
              proposedChangeSummary: 'Add an explicit termination condition or break/return path.',
              howToTest: 'Test loop termination with boundary inputs and execution timeout.',
              symptomVsRootCause: 'Non-termination stems from an invariant truthy loop condition without an exit branch.',
            }),
            evidence: [`Line ${wPos.line}: ${lineIndex.getLineText(wPos.line).trim()}`],
            confidenceLevel: 'high',
            confidenceExplanation: 'AST scan of loop body found zero break/return/raise/yield/exit nodes.',
            suggestedRepair: 'Introduce a loop termination condition or break/return exit.',
            analysisMethod: 'ast_static',
            repairable: false,
          });
        } else if (!escaped && condText !== 'False' && condText !== '0') {
          const condVars = collectVariableNamesInSubtree(condNode, code)
            .map((v) => v.name)
            .filter((n) => !PYTHON_BUILTINS.has(n));
          if (condVars.length > 0) {
            const bodyAssigned = new Set<string>();
            const cBody = bodyNode.cursor();
            do {
              if (cBody.node.type.name === 'AssignStatement' || cBody.node.type.name === 'UpdateStatement') {
                const target = cBody.node.firstChild;
                if (target) {
                  const vns: SyntaxNode[] = [];
                  extractTargetVarNames(target, code, vns);
                  for (const vn of vns) bodyAssigned.add(getNodeText(vn, code));
                }
              }
            } while (cBody.next() && cBody.node.from <= bodyNode.to);

            const anyMutated = condVars.some((cv) => bodyAssigned.has(cv));
            // Also skip if cond contains a method call like q.pop() or similar mutator
            const hasCallInCond = condNode.type.name === 'CallExpression' || Boolean(condNode.getChild('CallExpression'));
            if (!anyMutated && !hasCallInCond) {
              pushFinding({
                startLine: wPos.line,
                endLine: wPos.line,
                startColumn: wPos.column,
                endColumn: wPos.column + condText.length + 6,
                functionName: enclosingCtx.functionName,
                className: enclosingCtx.className,
                category: 'quality',
                severity: 'medium',
                errorType: 'InfiniteLoopRisk',
                evidenceStatus: 'potential_runtime_risk',
                description: `Condition variable(s) "${condVars.join(', ')}" in "while ${condText}:" on line ${wPos.line} do not appear to be updated inside the loop body.`,
                rootCause: buildRootCause({
                  whatIsWrong: `Variables tested in "while ${condText}:" are never reassigned inside the loop body and no break/return is present.`,
                  whereIsProblem: `Line ${wPos.line} (${filePath}).`,
                  whyItHappens: 'Missing state progression inside loop iteration.',
                  conditions: `Runs forever whenever "${condText}" is initially True unless mutated via aliasing.`,
                  expectedBehavior: 'Loop updates condition variables toward termination.',
                  proposedChangeSummary: `Update ${condVars.join('/')} inside the loop body or add an exit condition.`,
                  howToTest: 'Verify loop terminates after finite iterations.',
                  symptomVsRootCause: 'Infinite loop risk caused by stationary loop guard variables.',
                }),
                evidence: [`Line ${wPos.line}: ${lineIndex.getLineText(wPos.line).trim()}`],
                confidenceLevel: 'medium',
                confidenceExplanation: 'Condition variables lack direct reassignment or UpdateStatement in loop body.',
                suggestedRepair: `Ensure "${condVars.join(', ')}" is updated inside the loop or add a break condition.`,
                analysisMethod: 'ast_static',
                repairable: false,
              });
            }
          }
        }
      }
    }

    // 4e. BinaryExpression checks: Division by Zero & TypeError (String + Number)
    if (nodeType === 'BinaryExpression') {
      const children = getChildren(node);
      const arithOp = children.find((c) => c.type.name === 'ArithOp');
      if (arithOp) {
        const op = getNodeText(arithOp, code).trim();
        const left = children[0];
        const right = children[children.length - 1];
        const opPos = lineIndex.positionAt(arithOp.from);
        const enclosingCtx = findEnclosingContext(node, code);
        const enclosingScope = findScopeForNode(node);

        // Division by zero (/, //, %)
        if (op === '/' || op === '//' || op === '%') {
          const rightText = right ? getNodeText(right, code).trim() : '';
          if (/^0(?:\.0+)?$/.test(rightText)) {
            pushFinding({
              startLine: opPos.line,
              endLine: opPos.line,
              startColumn: opPos.column,
              endColumn: opPos.column + rightText.length + 1,
              functionName: enclosingCtx.functionName,
              className: enclosingCtx.className,
              category: 'runtime',
              severity: 'high',
              errorType: 'ZeroDivisionError',
              evidenceStatus: 'confirmed_static_defect',
              description: `Literal division by zero ("${op} ${rightText}") on line ${opPos.line} always raises ZeroDivisionError.`,
              rootCause: buildRootCause({
                whatIsWrong: `Expression divides directly by constant zero (${rightText}).`,
                whereIsProblem: `Line ${opPos.line}, column ${opPos.column} (${filePath}).`,
                whyItHappens: 'Division or modulo by zero is mathematically undefined in Python.',
                conditions: 'Always raises ZeroDivisionError when line executes.',
                expectedBehavior: 'Replace literal zero divisor or handle zero case explicitly according to domain requirements.',
                proposedChangeSummary: 'Do not invent an arbitrary divisor; clarify intended behavior or guard denominator.',
                howToTest: 'Test valid non-zero divisors and expected behavior when denominator is 0.',
                symptomVsRootCause: 'ZeroDivisionError runtime crash stems directly from constant 0 denominator.',
              }),
              evidence: [`Line ${opPos.line}: ${lineIndex.getLineText(opPos.line).trim()}`],
              confidenceLevel: 'high',
              confidenceExplanation: 'AST binary expression has literal 0 as divisor.',
              suggestedRepair: 'Handle zero denominator explicitly according to domain requirements (no arbitrary divisor invented).',
              analysisMethod: 'ast_static',
              repairable: false,
              clarificationNeeded: 'Literal division by zero detected: clarify the intended formula or expected error handling.',
            });
          } else if (right && right.type.name === 'VariableName') {
            const denom = getNodeText(right, code);
            // Check if guarded inside function/scope before this line
            const scopePrefix = code.slice(enclosingScope.from, node.from);
            const escDenom = denom.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const isGuarded =
              new RegExp(`if\\s+[^\\n:]*\\b${escDenom}\\s*(?:==|!=)\\s*0`).test(scopePrefix) ||
              new RegExp(`if\\s+not\\s+${escDenom}\\b`).test(scopePrefix) ||
              new RegExp(`if\\s+${escDenom}\\s*:`).test(scopePrefix) ||
              /try\s*:/.test(scopePrefix) ||
              /\bor\b|\band\b/.test(lineIndex.getLineText(opPos.line).slice(0, opPos.column));

            if (!isGuarded) {
              pushFinding({
                startLine: opPos.line,
                endLine: opPos.line,
                startColumn: opPos.column,
                endColumn: opPos.column + denom.length + 1,
                functionName: enclosingCtx.functionName,
                className: enclosingCtx.className,
                category: 'runtime',
                severity: 'medium',
                errorType: 'ZeroDivisionError',
                evidenceStatus: 'potential_runtime_risk',
                description: `Unguarded division "${getNodeText(node, code).trim()}" on line ${opPos.line}: "${denom}" could be 0, raising ZeroDivisionError.`,
                rootCause: buildRootCause({
                  whatIsWrong: `Denominator "${denom}" is used in "${getNodeText(node, code).trim()}" without checking for zero.`,
                  whereIsProblem: `Line ${opPos.line}, column ${opPos.column}${enclosingCtx.functionName ? ` in "${enclosingCtx.functionName}"` : ''} (${filePath}).`,
                  whyItHappens: `No zero guard ("if ${denom} == 0:") or ZeroDivisionError handler precedes the division.`,
                  conditions: `Raises ZeroDivisionError whenever caller or upstream logic supplies ${denom} = 0 (or 0.0).`,
                  expectedBehavior: `Zero denominators are handled explicitly (e.g., raising ValueError, returning None, or returning a domain-defined value).`,
                  proposedChangeSummary: `Clarify intended zero-denominator behavior before inserting an explicit guard.`,
                  howToTest: `Add unit tests with ${denom} = 0 alongside normal non-zero inputs.`,
                  symptomVsRootCause: 'ZeroDivisionError when denominator is 0 results from missing input guard.',
                }),
                evidence: [`Line ${opPos.line}: ${lineIndex.getLineText(opPos.line).trim()}`],
                confidenceLevel: 'medium',
                confidenceExplanation: `AST division expression divides by variable "${denom}" with no preceding zero-check or try/except guard.`,
                suggestedRepair: `Add an explicit zero-check for "${denom}" once intended fallback/exception behavior is confirmed.`,
                analysisMethod: 'ast_static',
                repairable: false,
                clarificationNeeded: `How should "${enclosingCtx.functionName || 'this expression'}" behave when "${denom}" is 0 (raise ValueError, return None, or return a specific value)?`,
              });
            }
          }
        }

        // String + Number TypeError
        if (op === '+' && left && right) {
          const leftIsStr = left.type.name === 'String' || left.type.name === 'FormatString';
          const rightIsNum = right.type.name === 'Number';
          const rightIsStr = right.type.name === 'String' || right.type.name === 'FormatString';
          const leftIsNum = left.type.name === 'Number';
          if ((leftIsStr && rightIsNum) || (rightIsStr && leftIsNum)) {
            pushFinding({
              startLine: opPos.line,
              endLine: opPos.line,
              startColumn: opPos.column,
              endColumn: opPos.column,
              functionName: enclosingCtx.functionName,
              className: enclosingCtx.className,
              category: 'runtime',
              severity: 'high',
              errorType: 'TypeError',
              evidenceStatus: 'confirmed_static_defect',
              description: `Incompatible operands with "+" on line ${opPos.line} (str and numeric literal), raising TypeError.`,
              rootCause: buildRootCause({
                whatIsWrong: 'Python does not implicitly coerce numbers to strings during "+" concatenation.',
                whereIsProblem: `Line ${opPos.line}, column ${opPos.column} (${filePath}).`,
                whyItHappens: 'String literal is added directly to numeric literal without str() or f-string formatting.',
                conditions: 'Always raises TypeError when evaluated.',
                expectedBehavior: 'Explicitly convert numeric operand with str(...) or use an f-string.',
                proposedChangeSummary: 'Convert numeric operand with str(...) or format via f-string.',
                howToTest: 'Execute expression and assert expected string output.',
                symptomVsRootCause: 'TypeError on "+" stems from mixing str and int/float operands.',
              }),
              evidence: [`Line ${opPos.line}: ${lineIndex.getLineText(opPos.line).trim()}`],
              confidenceLevel: 'high',
              confidenceExplanation: 'AST BinaryExpression directly combines String and Number AST literals with "+".',
              suggestedRepair: `Convert numeric literal using str(...) or an f-string on line ${opPos.line}.`,
              analysisMethod: 'ast_static',
              repairable: true,
            });
          }
        }
      }
    }

    // 4f. Unsafe None Access / AttributeError & Dict KeyError checks
    if (nodeType === 'MemberExpression') {
      const base = node.firstChild;
      const prop = node.getChild('PropertyName');
      const sub = node.getChild('Subscript');
      const enclosingScope = findScopeForNode(node);
      const enclosingCtx = findEnclosingContext(node, code);

      if (base && base.type.name === 'VariableName') {
        const varName = getNodeText(base, code);
        const def = enclosingScope.defs.get(varName);
        const mPos = lineIndex.positionAt(node.from);

        if (prop && def && (def.inferredType === 'none' || def.inferredType === 'dict_get')) {
          const scopePrefix = code.slice(enclosingScope.from, node.from);
          const escVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const hasNoneGuard =
            new RegExp(`if\\s+${escVar}\\s+is\\s+not\\s+None\\s*:`).test(scopePrefix) ||
            new RegExp(`if\\s+${escVar}\\s*:`).test(scopePrefix) ||
            new RegExp(`if\\s+${escVar}\\s+is\\s+None\\s*:[^\\n]*\\n[^\\n]*(?:return|raise)`).test(scopePrefix) ||
            new RegExp(`${escVar}\\s*=\\s*(?!None\\b)`).test(code.slice(def.to, node.from));

          if (!hasNoneGuard) {
            const isDefinitiveNone = def.inferredType === 'none' && def.kind === 'local';
            pushFinding({
              startLine: mPos.line,
              endLine: mPos.line,
              startColumn: mPos.column,
              endColumn: mPos.column + getNodeText(node, code).length - 1,
              functionName: enclosingCtx.functionName,
              className: enclosingCtx.className,
              category: 'runtime',
              severity: isDefinitiveNone ? 'high' : 'medium',
              errorType: 'AttributeError',
              evidenceStatus: isDefinitiveNone ? 'confirmed_static_defect' : 'potential_runtime_risk',
              description: `Unsafe attribute access "${getNodeText(node, code)}" on line ${mPos.line}: "${varName}" may be None, raising AttributeError.`,
              rootCause: buildRootCause({
                whatIsWrong: `Attribute ".${getNodeText(prop, code)}" is accessed on "${varName}", which defaults to None or comes from .get() without a None guard.`,
                whereIsProblem: `Line ${mPos.line}, column ${mPos.column} (${filePath}).`,
                whyItHappens: 'NoneType has no domain attributes; accessing a property without checking "is not None" fails when value is None.',
                conditions: `Raises AttributeError whenever "${varName}" holds None at line ${mPos.line}.`,
                expectedBehavior: `Guard with "if ${varName} is not None:" or return early if None.`,
                proposedChangeSummary: `Add an explicit None check before dereferencing "${varName}.${getNodeText(prop, code)}".`,
                howToTest: `Test with ${varName}=None as well as a valid object.`,
                symptomVsRootCause: "AttributeError: 'NoneType' object has no attribute ... is caused by missing None-check before member access.",
              }),
              evidence: [
                `Line ${def.line}: ${lineIndex.getLineText(def.line).trim()}`,
                `Line ${mPos.line}: ${lineIndex.getLineText(mPos.line).trim()}`,
              ],
              confidenceLevel: isDefinitiveNone ? 'high' : 'medium',
              confidenceExplanation: isDefinitiveNone
                ? `Variable "${varName}" is assigned None on line ${def.line} with no intervening reassignment.`
                : `Variable "${varName}" has None default or .get() origin without a preceding "is not None" guard.`,
              suggestedRepair: `Check "if ${varName} is not None:" before accessing "${varName}.${getNodeText(prop, code)}".`,
              analysisMethod: 'ast_static',
              repairable: false,
            });
          }
        }

        // KeyError risk on known dict subscript
        if (sub && def && def.inferredType === 'dict') {
          const isTargetOfAssign =
            node.parent?.type.name === 'AssignStatement' &&
            node.parent.firstChild?.from === node.from;
          if (!isTargetOfAssign) {
            const keyExpr = getChildren(sub).find(
              (c) => c.type.name !== '[' && c.type.name !== ']' && !c.type.isError
            );
            const keyText = keyExpr ? getNodeText(keyExpr, code).trim() : '';
            const scopePrefix = code.slice(enclosingScope.from, node.from);
            const escVar = varName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const escKey = keyText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const guarded =
              (keyText && new RegExp(`${escKey}\\s+in\\s+${escVar}\\b`).test(scopePrefix)) ||
              /try\s*:/.test(scopePrefix);
            if (keyText && !guarded) {
              pushFinding({
                startLine: mPos.line,
                endLine: mPos.line,
                startColumn: mPos.column,
                endColumn: mPos.column + getNodeText(node, code).length - 1,
                functionName: enclosingCtx.functionName,
                className: enclosingCtx.className,
                category: 'runtime',
                severity: 'low',
                errorType: 'KeyError',
                evidenceStatus: 'potential_runtime_risk',
                description: `Direct dictionary lookup "${getNodeText(node, code)}" on line ${mPos.line} without membership check or .get() may raise KeyError if key ${keyText} is absent.`,
                rootCause: buildRootCause({
                  whatIsWrong: `Direct subscript access ${varName}[${keyText}] raises KeyError when ${keyText} is not present in dictionary "${varName}".`,
                  whereIsProblem: `Line ${mPos.line}, column ${mPos.column} (${filePath}).`,
                  whyItHappens: 'Bracket lookup on dict assumes the key always exists.',
                  conditions: `Raises KeyError if ${keyText} is missing from "${varName}".`,
                  expectedBehavior: `Verify key presence with "${keyText} in ${varName}" or use "${varName}.get(${keyText}, default)" if missing keys are valid.`,
                  proposedChangeSummary: `Consider "${varName}.get(${keyText})" or explicit membership check.`,
                  howToTest: `Test with dictionary missing ${keyText}.`,
                  symptomVsRootCause: 'KeyError on lookup comes from unchecked dictionary subscript.',
                }),
                evidence: [
                  `Line ${def.line}: ${lineIndex.getLineText(def.line).trim()}`,
                  `Line ${mPos.line}: ${lineIndex.getLineText(mPos.line).trim()}`,
                ],
                confidenceLevel: 'medium',
                confidenceExplanation: `AST identifies "${varName}" as dictionary binding with unguarded subscript lookup.`,
                suggestedRepair: `Use "${varName}.get(${keyText})" or check "if ${keyText} in ${varName}:" when missing keys are possible.`,
                analysisMethod: 'ast_static',
                repairable: false,
              });
            }
          }
        }
      }
    }
  } while (cursor4.next());

  // --------------------------------------------------------------------------
  // PASS 5: Stack Trace Correlation (only when user supplied traceback/error logs)
  // --------------------------------------------------------------------------
  const stackTraceAnalysis = parseAndCorrelateStackTrace(options?.description, code, functions);
  if (stackTraceAnalysis) {
    for (const frame of stackTraceAnalysis.frames) {
      if (frame.matchesSubmittedSource) {
        // Attach trace evidence or raise finding if errorType wasn't already flagged at this line
        const matchingFinding = findings.find(
          (f) => frame.line >= f.startLine && frame.line <= f.endLine
        );
        if (matchingFinding) {
          matchingFinding.analysisMethod = 'ast_and_trace';
          const traceNote = `Stack trace frame (${stackTraceAnalysis.errorType || 'Exception'}) points to line ${frame.line}${frame.functionName ? ` in ${frame.functionName}` : ''}: ${frame.sourceLineText || ''}`;
          if (!matchingFinding.evidence.includes(traceNote)) {
            matchingFinding.evidence.push(traceNote);
          }
        } else if (stackTraceAnalysis.errorType) {
          const lineText = lineIndex.getLineText(frame.line);
          pushFinding({
            startLine: frame.line,
            endLine: frame.line,
            startColumn: 1,
            endColumn: Math.max(1, lineText.length),
            functionName: frame.functionName,
            className: null,
            category: 'runtime',
            severity: 'high',
            errorType: stackTraceAnalysis.errorType,
            evidenceStatus: 'potential_runtime_risk',
            description: `Supplied stack trace reports ${stackTraceAnalysis.errorType}: ${stackTraceAnalysis.errorMessage} at line ${frame.line}${frame.functionName ? ` (${frame.functionName})` : ''}.`,
            rootCause: buildRootCause({
              whatIsWrong: `${stackTraceAnalysis.errorType}: ${stackTraceAnalysis.errorMessage}`,
              whereIsProblem: `Line ${frame.line}${frame.functionName ? ` in "${frame.functionName}"` : ''} (${filePath}).`,
              whyItHappens: 'Correlated directly from the supplied runtime traceback.',
              conditions: 'Reproduced under the conditions that generated the supplied stack trace.',
              expectedBehavior: 'Line executes cleanly without raising the reported exception.',
              proposedChangeSummary: `Inspect line ${frame.line} and validate inputs/state before executing the failing operation.`,
              howToTest: 'Re-run the failing reproduction input against the patched code.',
              symptomVsRootCause: 'Stack trace identifies the failing frame; verify upstream data flow leading to line ' + frame.line + '.',
            }),
            evidence: [
              `Line ${frame.line}: ${lineText.trim()}`,
              `Trace: ${stackTraceAnalysis.errorType}: ${stackTraceAnalysis.errorMessage}`,
            ],
            confidenceLevel: 'high',
            confidenceExplanation: 'Directly correlated supplied stack trace frame with submitted source line.',
            suggestedRepair: `Guard failing operation at line ${frame.line} for ${stackTraceAnalysis.errorType}.`,
            analysisMethod: 'ast_and_trace',
            repairable: false,
          });
        }
      }
    }
  }

  // Sort findings by severity & line for deterministic reporting
  const severityOrder: Record<FindingSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
  };
  findings.sort((a, b) => {
    const sDiff = severityOrder[a.severity] - severityOrder[b.severity];
    if (sDiff !== 0) return sDiff;
    return a.startLine - b.startLine || a.startColumn - b.startColumn;
  });

  return {
    syntaxValid,
    functions,
    classes,
    imports,
    findings,
    stackTraceAnalysis,
    clarificationQuestions,
    truncated,
    timedOut: isTimedOut(),
    tree,
    scopes,
  };
}
