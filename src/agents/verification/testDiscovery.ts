import fs from 'fs';
import path from 'path';
import {
  DiscoveredTestArtifact,
  TestDiscoveryReport,
  TestFrameworkKind,
} from '../../types';

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '__pycache__',
  '.venv',
  'venv',
  '.pytest_cache',
  '.next',
]);

interface WorkspaceManifestHints {
  hasPackageJson: boolean;
  packageTestScript: string | null;
  hasVitest: boolean;
  hasJest: boolean;
  hasMocha: boolean;
  hasTsx: boolean;
  hasPytestConfig: boolean;
}

function readManifestHints(workspacePath: string): WorkspaceManifestHints {
  const hints: WorkspaceManifestHints = {
    hasPackageJson: false,
    packageTestScript: null,
    hasVitest: false,
    hasJest: false,
    hasMocha: false,
    hasTsx: false,
    hasPytestConfig: false,
  };

  const pkgPath = path.join(workspacePath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    hints.hasPackageJson = true;
    try {
      const raw = fs.readFileSync(pkgPath, 'utf8');
      const pkg = JSON.parse(raw);
      const testScript = typeof pkg?.scripts?.test === 'string' ? pkg.scripts.test.trim() : '';
      if (
        testScript &&
        !/no test specified/i.test(testScript) &&
        !/^exit\s+1$/i.test(testScript)
      ) {
        hints.packageTestScript = testScript;
      }
      const allDeps = {
        ...(pkg?.dependencies || {}),
        ...(pkg?.devDependencies || {}),
      };
      hints.hasVitest = Boolean(allDeps.vitest) || /vitest/i.test(testScript);
      hints.hasJest = Boolean(allDeps.jest) || /jest/i.test(testScript);
      hints.hasMocha = Boolean(allDeps.mocha) || /mocha/i.test(testScript);
      hints.hasTsx = Boolean(allDeps.tsx) || /tsx\b/i.test(testScript);
    } catch {
      // Malformed package.json must not crash discovery
    }
  }

  for (const pyMarker of ['pytest.ini', 'pyproject.toml', 'conftest.py', 'setup.cfg']) {
    if (fs.existsSync(path.join(workspacePath, pyMarker))) {
      hints.hasPytestConfig = true;
      break;
    }
  }

  return hints;
}

function walkWorkspaceFiles(
  rootDir: string,
  currentDir: string,
  depth: number,
  maxDepth: number,
  outFiles: string[]
): void {
  if (depth > maxDepth || outFiles.length >= 400) return;

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (outFiles.length >= 400) break;
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;

    const fullPath = path.join(currentDir, entry.name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(fullPath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) continue;

    if (stat.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkWorkspaceFiles(rootDir, fullPath, depth + 1, maxDepth, outFiles);
    } else if (stat.isFile()) {
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      outFiles.push(rel);
    }
  }
}

function classifyTestFile(
  workspacePath: string,
  relPath: string,
  hints: WorkspaceManifestHints
): DiscoveredTestArtifact | null {
  const lower = relPath.toLowerCase();
  const baseName = path.basename(lower);
  const inTestDir =
    lower.startsWith('tests/') ||
    lower.startsWith('test/') ||
    lower.includes('/tests/') ||
    lower.includes('/test/') ||
    lower.includes('/__tests__/');

  // Python test files
  if (
    lower.endsWith('.py') &&
    (baseName.startsWith('test_') || baseName.endsWith('_test.py') || inTestDir)
  ) {
    let snippet = '';
    try {
      snippet = fs.readFileSync(path.join(workspacePath, relPath), 'utf8').slice(0, 4096);
    } catch {
      snippet = '';
    }
    const usesUnittest = /\bunittest\b|unittest\.TestCase/.test(snippet);
    const framework: TestFrameworkKind =
      usesUnittest && !hints.hasPytestConfig && !/\bpytest\b/.test(snippet) ? 'unittest' : 'pytest';
    const command =
      framework === 'unittest' ? `python3 -m unittest ${relPath}` : `pytest ${relPath}`;
    return {
      filePath: relPath,
      framework,
      language: 'Python',
      command,
      reason:
        framework === 'unittest'
          ? 'Detected Python unittest TestCase conventions.'
          : 'Detected Python pytest naming/test conventions.',
    };
  }

  // JS/TS test files
  const isJsTs = /\.(js|ts|jsx|tsx|mjs|cjs)$/.test(lower);
  const isExplicitJsTestName = /\.(test|spec)\.(js|ts|jsx|tsx|mjs|cjs)$/.test(baseName);
  if (isJsTs && (isExplicitJsTestName || inTestDir)) {
    let snippet = '';
    try {
      snippet = fs.readFileSync(path.join(workspacePath, relPath), 'utf8').slice(0, 4096);
    } catch {
      snippet = '';
    }

    let framework: TestFrameworkKind = 'custom_script';
    let command = lower.endsWith('.ts') || lower.endsWith('.tsx')
      ? `npx tsx ${relPath}`
      : `node ${relPath}`;
    let reason = 'Detected JavaScript/TypeScript test script.';

    if (/\bfrom\s+['"]vitest['"]|\bvitest\b/.test(snippet) || hints.hasVitest) {
      framework = 'vitest';
      command = `npx vitest run ${relPath}`;
      reason = 'Matched Vitest imports or workspace vitest dependency.';
    } else if (/\bfrom\s+['"]node:test['"]|require\(['"]node:test['"]\)/.test(snippet)) {
      framework = 'node_test';
      command = `node --test ${relPath}`;
      reason = 'Matched native node:test runner usage.';
    } else if (
      /\bdescribe\s*\(|\bit\s*\(|\btest\s*\(/.test(snippet) &&
      (hints.hasJest || /\bjest\b/.test(snippet))
    ) {
      framework = 'jest';
      command = `npx jest ${relPath}`;
      reason = 'Matched Jest test suite syntax/dependency.';
    } else if (/\brequire\(['"]assert['"]\)|from\s+['"]assert['"]/.test(snippet)) {
      framework = 'custom_script';
      command = `node ${relPath}`;
      reason = 'Detected standalone assertion script runnable via Node.';
    } else if (hints.packageTestScript) {
      command = 'npm test';
    }

    return {
      filePath: relPath,
      framework,
      language: lower.endsWith('.ts') || lower.endsWith('.tsx') ? 'TypeScript' : 'JavaScript',
      command,
      reason,
    };
  }

  return null;
}

/**
 * Automatically inspects a repository workspace to discover existing test files,
 * test frameworks (pytest, unittest, vitest, jest, node:test, custom assertion scripts),
 * and recommended execution commands without hardcoding fixed file paths.
 */
export function discoverRepositoryTests(
  workspacePath: string,
  preferredCommand?: string
): TestDiscoveryReport {
  if (!workspacePath || !fs.existsSync(workspacePath)) {
    return {
      mode: 'repository',
      workspacePath,
      detectedFrameworks: [],
      recommendedCommand: preferredCommand || null,
      discoveredFiles: [],
      inlineAssertionCount: 0,
      inlineAssertions: [],
      notes: ['Workspace directory does not exist on disk; no test files discovered.'],
    };
  }

  const hints = readManifestHints(workspacePath);
  const allFiles: string[] = [];
  walkWorkspaceFiles(workspacePath, workspacePath, 0, 5, allFiles);

  const discoveredFiles: DiscoveredTestArtifact[] = [];
  for (const rel of allFiles.sort()) {
    const classified = classifyTestFile(workspacePath, rel, hints);
    if (classified) {
      discoveredFiles.push(classified);
    }
  }

  const detectedFrameworks = Array.from(
    new Set(discoveredFiles.map((d) => d.framework))
  );

  let recommendedCommand: string | null = preferredCommand?.trim() || null;
  if (!recommendedCommand) {
    if (discoveredFiles.length === 1 && discoveredFiles[0].framework === 'custom_script') {
      recommendedCommand = discoveredFiles[0].command;
    } else if (hints.packageTestScript) {
      recommendedCommand = 'npm test';
    } else if (detectedFrameworks.includes('vitest')) {
      recommendedCommand = 'npx vitest run';
    } else if (detectedFrameworks.includes('jest')) {
      recommendedCommand = 'npx jest';
    } else if (detectedFrameworks.includes('node_test')) {
      recommendedCommand = 'node --test';
    } else if (detectedFrameworks.includes('pytest')) {
      recommendedCommand = 'pytest';
    } else if (detectedFrameworks.includes('unittest')) {
      recommendedCommand = 'python3 -m unittest discover';
    } else if (discoveredFiles.length > 0) {
      recommendedCommand = discoveredFiles[0].command;
    }
  }

  const notes: string[] = [];
  if (discoveredFiles.length === 0) {
    notes.push('No existing repository test files matched standard test naming conventions.');
  } else {
    notes.push(
      `Discovered ${discoveredFiles.length} test artifact(s) using ${detectedFrameworks.join(', ')}.`
    );
  }
  if (hints.packageTestScript) {
    notes.push(`package.json defines test script: "${hints.packageTestScript}".`);
  }

  return {
    mode: 'repository',
    workspacePath,
    detectedFrameworks,
    recommendedCommand,
    discoveredFiles,
    inlineAssertionCount: 0,
    inlineAssertions: [],
    notes,
  };
}

/**
 * Extracts inline assertions embedded directly within a standalone code snippet.
 */
export function extractInlineAssertions(code: string, language: string): string[] {
  const lines = (code || '').split('\n');
  const lang = (language || '').toLowerCase().trim();
  const assertions: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    if (lang === 'python') {
      if (
        /^assert\b/.test(trimmed) ||
        /\bself\.assert(?:Equal|True|False|Raises|In|Is|IsNone|NotEqual)\b/.test(trimmed)
      ) {
        assertions.push(`Line ${i + 1}: ${trimmed}`);
      }
    } else if (lang === 'javascript' || lang === 'typescript') {
      if (
        /\bassert(?:\.(?:strictEqual|deepStrictEqual|equal|ok|throws|rejects))?\s*\(/.test(trimmed) ||
        /\bexpect\s*\(.+\)\s*\./.test(trimmed) ||
        /\bconsole\.assert\s*\(/.test(trimmed)
      ) {
        assertions.push(`Line ${i + 1}: ${trimmed}`);
      }
    }
  }

  return assertions;
}

export function discoverTestsForTarget(params: {
  workspacePath?: string;
  code: string;
  language: string;
  preferredCommand?: string;
}): TestDiscoveryReport {
  if (params.workspacePath) {
    return discoverRepositoryTests(params.workspacePath, params.preferredCommand);
  }

  const inlineAssertions = extractInlineAssertions(params.code, params.language);
  const detectedFrameworks: string[] =
    inlineAssertions.length > 0 ? ['inline_assertion'] : [];

  return {
    mode: 'snippet',
    detectedFrameworks,
    recommendedCommand: null,
    discoveredFiles: inlineAssertions.length > 0
      ? [
          {
            filePath:
              (params.language || '').toLowerCase() === 'python'
                ? 'snippet.py'
                : 'snippet.js',
            framework: 'inline_assertion',
            language: params.language,
            command: 'sandbox:run_code',
            reason: `Found ${inlineAssertions.length} inline assertion statement(s) inside snippet.`,
          },
        ]
      : [],
    inlineAssertionCount: inlineAssertions.length,
    inlineAssertions,
    notes:
      inlineAssertions.length > 0
        ? [`Detected ${inlineAssertions.length} inline assertion(s) in submitted snippet.`]
        : [
            'Submitted standalone snippet contains no inline assertions; synthetic regression & edge-case tests are required for behavioral verification.',
          ],
  };
}
