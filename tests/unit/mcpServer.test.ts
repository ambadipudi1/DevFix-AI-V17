import assert from 'assert';
import { mcpServer } from '../../mcp-server/server';
import { ExecutionPolicy } from '../../server/security/executionPolicy';

export async function runMcpServerTests() {
  console.log('  ▶ Running MCPServer tests...');
  ExecutionPolicy.resetTestOverrides();

  try {
    // Test 1: Tools inventory
    const tools = mcpServer.listTools();
    assert.strictEqual(tools.length >= 4, true, 'At least 4 MCP tools must be registered');
    const toolNames = tools.map((t) => t.name);
    assert.strictEqual(toolNames.includes('run_code'), true, 'run_code tool must exist');
    assert.strictEqual(toolNames.includes('search_documentation'), true, 'search_documentation tool must exist');
    assert.strictEqual(toolNames.includes('read_project_file'), true, 'read_project_file tool must exist');
    assert.strictEqual(toolNames.includes('inspect_project'), true, 'inspect_project tool must exist');

    // Test 2: Search documentation execution
    const docResult = await mcpServer.executeTool({
      tool: 'search_documentation',
      arguments: { query: 'list index', technology: 'Python' },
    });
    assert.strictEqual(docResult.success, true, 'search_documentation should succeed');
    assert.strictEqual(docResult.data.technology, 'Python', 'Documentation must match technology');

    // Test 3: Path traversal protection on read_project_file
    const badPathResult = await mcpServer.executeTool({
      tool: 'read_project_file',
      arguments: { path: '../../etc/passwd' },
    });
    assert.strictEqual(badPathResult.success, false, 'Path traversal must be rejected by tool');

    // Test 4: run_code is gated by default and works with mock adapter
    if (!ExecutionPolicy.isHostExecutionEnabled()) {
      const gatedRes = await mcpServer.executeTool({
        tool: 'run_code',
        arguments: { language: 'Python', code: 'print(1)' },
      });
      assert.strictEqual(gatedRes.data?.attempted, false, 'run_code must not attempt host execution when disabled');
      assert.strictEqual(gatedRes.data?.success, false, 'run_code must report success: false when disabled');
      assert.strictEqual(gatedRes.data?.unavailable, true, 'run_code must return data.unavailable: true when disabled');
    }

    ExecutionPolicy.setMockCodeExecutionAdapter(async () => ({
      attempted: true,
      success: true,
      stdout: 'mock_ok',
      stderr: '',
      exitCode: 0,
      executionTime: 3,
    }));

    const mockedRes = await mcpServer.executeTool({
      tool: 'run_code',
      arguments: { language: 'Python', code: 'print("mock_ok")' },
    });
    assert.strictEqual(mockedRes.success, true, 'run_code should succeed when mock adapter is installed');
    assert.strictEqual(mockedRes.data?.stdout, 'mock_ok');
  } finally {
    ExecutionPolicy.resetTestOverrides();
  }

  console.log('  ✔ MCPServer tests passed.');
}
