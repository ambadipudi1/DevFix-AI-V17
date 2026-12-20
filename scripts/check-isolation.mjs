import { pythonChecks } from '../server/security/pythonChecks.ts';
import { projectTests } from '../server/security/projectTests.ts';
import assert from 'node:assert/strict';
process.env.DEVFIX_PYTHON_RUNNER = 'bubblewrap';
const original = 'def add(a,b): return a-b\n';
const candidate = original.replace('-', '+');
const add = await pythonChecks(original, candidate, 'Return the sum');
assert.ok(add?.baseline && add.passed === 4, 'Python isolation unavailable or sum check failed');
const bubble =
  'def order(a):\n    n=len(a)\n    for i in range(n):\n        for j in range(n-i):\n            if a[j]>a[j+1]: a[j],a[j+1]=a[j+1],a[j]\n    return a';
const sort = await pythonChecks(bubble, bubble.replace('n-i', 'n-i-1'), 'Sort in ascending order');
assert.ok(sort?.baseline && sort.passed === 5);
const files = new Map([
  ['wrapper/calc.py', Buffer.from(original)],
  [
    'wrapper/tests/test_calc.py',
    Buffer.from(
      'import unittest\nfrom calc import add\nclass Math(unittest.TestCase):\n    def test_add(self): self.assertEqual(add(2,3),5)\n',
    ),
  ],
]);
const result = await projectTests(
  files,
  [{ path: 'wrapper/calc.py', code: candidate }],
  new AbortController().signal,
);
assert.equal(result?.baseline.status, 'failed');
assert.equal(result?.candidate.status, 'passed');
assert.equal(result?.candidate.count, 1);
console.log(
  'Isolated baselines reproduced. Corrections passed 4 addition cases, 5 sorting cases and 1 unittest.',
);
