import assert from 'assert';
import { ModelRouter } from '../../server/services/modelRouter';

export async function runModelRouterTests() {
  console.log('  ▶ Running ModelRouter tests...');

  // Test 1: Obsolete localTransformer preference routes to staticAnalysis with explicit metadata
  const dec1 = ModelRouter.selectModel('print("hello")', 'Python', 'localTransformer');
  assert.strictEqual(dec1.target, 'staticAnalysis', 'Obsolete localTransformer preference must route to staticAnalysis');
  assert.strictEqual(dec1.isFallback, true, 'Unsupported preference must mark isFallback');
  assert.strictEqual(dec1.unsupportedPreference, 'localTransformer', 'Must record unsupportedPreference reason');
  assert.strictEqual(dec1.engineModel, 'static-analyzer-v1');

  // Test 2: User override to staticAnalysis
  const dec2 = ModelRouter.selectModel('x = 1', 'Python', 'staticAnalysis');
  assert.strictEqual(dec2.target, 'staticAnalysis', 'Explicit staticAnalysis selection must be honored');
  assert.strictEqual(dec2.isFallback, false);

  // Test 3: Language routing logic (only executes real engines: gemini or staticAnalysis)
  const dec3 = ModelRouter.selectModel('def foo(): pass', 'Python');
  assert.strictEqual(['gemini', 'staticAnalysis'].includes(dec3.target), true);

  console.log('  ✔ ModelRouter tests passed.');
}
