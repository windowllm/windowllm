// A read-only MCP fixture backed by a single disposable browser page.
import { createInterface } from 'node:readline';
import { chromium } from 'playwright';

for await (const line of createInterface({ input: process.stdin })) {
  const {id, method, params} = JSON.parse(line);
  if (id === undefined) continue;
  let result = {};
  if (method === 'initialize') {
    result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'sheet', version: '1' } };
  } else if (method === 'tools/list') {
    result = { tools: [{ name: 'read_cell', description: 'Read fixture cell B2',
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: { cell: { type: 'string', enum: ['B2'] } },
        required: ['cell'], additionalProperties: false } }] };
  } else if (method === 'tools/call' && params.name === 'read_cell' && params.arguments.cell === 'B2') {
    const browser = await chromium.launch({ executablePath: process.env.WINDOWLLM_CHROMIUM });
    try {
      const page = await browser.newPage();
      await page.setContent('<table><tr><td id="B2">89778</td></tr></table><script>window.read_cell = key => document.getElementById(key).textContent</script>');
      const text = await page.evaluate(() => window.read_cell('B2'));
      result = { content: [{ type: 'text', text }] };
    } finally {
      await browser.close();
    }
  }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
