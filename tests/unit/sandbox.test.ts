import assert from 'assert';
import { SecureSandbox } from '../../server/security/sandbox';
import { ExecutionPolicy } from '../../server/security/executionPolicy';

export async function runSandboxTests() {
  console.log('  ▶ Running SecureSandbox tests...');

  ExecutionPolicy.resetTestOverrides();

  try {
    // Test 0: Default policy disables host code execution
    if (!ExecutionPolicy.isHostExecutionEnabled()) {
      const disabledRes = await SecureSandbox.execute('Python', 'print(10 + 20)');
      assert.strictEqual(disabledRes.attempted, false, 'Default policy must not attempt host execution');
      assert.strictEqual(disabledRes.unavailable, true, 'Disabled execution must mark unavailable: true');
      assert.strictEqual(disabledRes.error, 'EXECUTION_UNAVAILABLE');
    }

    // Install deterministic offline mock adapter for execution behavior tests
    ExecutionPolicy.setMockCodeExecutionAdapter(async (_language, code) => {
      if (code.includes('1 / 0')) {
        return {
          attempted: true,
          success: false,
          stdout: '',
          stderr: 'ZeroDivisionError: division by zero',
          exitCode: 1,
          executionTime: 4,
        };
      }
      return {
        attempted: true,
        success: true,
        stdout: '30',
        stderr: '',
        exitCode: 0,
        executionTime: 5,
      };
    });

    // Test 1: Successful Python execution via mock adapter
    const res1 = await SecureSandbox.execute('Python', 'print(10 + 20)');
    assert.strictEqual(res1.attempted, true, 'Execution must be attempted under mock adapter');
    assert.strictEqual(res1.success, true, 'Clean arithmetic must succeed');
    assert.strictEqual(res1.stdout, '30', 'Stdout must contain output 30');
    assert.strictEqual(res1.exitCode, 0, 'Exit code must be 0');

    // Test 2: Runtime error capture via mock adapter
    const res2 = await SecureSandbox.execute('Python', 'print(1 / 0)');
    assert.strictEqual(res2.attempted, true, 'Execution must be attempted');
    assert.strictEqual(res2.success, false, 'ZeroDivisionError must exit with error');
    assert.strictEqual(res2.stderr.includes('ZeroDivisionError'), true, 'Stderr must contain ZeroDivisionError');

    // Test 3: Language rejection always triggers before adapter/execution
    const res3 = await SecureSandbox.execute('Bash', 'rm -rf /');
    assert.strictEqual(res3.attempted, false, 'Unsupported language execution must not be attempted');
    assert.strictEqual(res3.success, false);
    assert.strictEqual(res3.unavailable, true);
  } finally {
    ExecutionPolicy.resetTestOverrides();
  }

  console.log('  ✔ SecureSandbox tests passed.');
}
