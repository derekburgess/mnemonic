import { test, expect } from "@playwright/test";

test("inference nodes select Anthropic models from a dropdown and submit the selected provider", async ({ page }) => {
  let submitted: any;
  const graph = { nodes: [{ id: 'step', type: 'step', position: { x: 0, y: 0 }, data: { label: 'Claude step', provider: 'openai', model: 'test', effort: 'off', outputs: 1, prompt: 'Answer this', status: 'idle' } }], edges: [], updatedMs: 1 };
  await page.addInitScript((initial) => {
    localStorage.setItem("mnemonic.graph.v1", JSON.stringify({ nodes: initial.nodes, edges: initial.edges }));
    localStorage.setItem("mnemonic.graph.sync.v1", JSON.stringify({ revision: 1, dirty: false }));
  }, graph);
  const configuration = (provider: string, configured: boolean) => ({ provider, configured, keySource: 'none', hasPanelKey: false, baseUrl: '' });
  await page.route('**/api/**', route => {
    const req = route.request(); const path = new URL(req.url()).pathname;
    if (path === '/api/settings') return route.fulfill({ json: { ...configuration('openai', true), providers: [configuration('openai', true), configuration('anthropic', true)] } });
    if (path === '/api/models') return route.fulfill({ json: req.url().includes('anthropic') ? { models: ['claude-new-model', 'opus'], modelNames: { 'claude-new-model': 'New Claude Model', opus: 'Opus (current)' } } : { models: ['test'] } });
    if (path === '/api/graph') return route.fulfill({ json: req.method() === 'GET' ? graph : { updatedMs: 2 } });
    if (path === '/api/sandbox') return route.fulfill({ json: { available: true } });
    if (path === '/api/run') { submitted = req.postDataJSON(); return route.fulfill({ status: 202, json: { runId: submitted.trace.runId, execId: submitted.trace.execId, status: 'accepted' } }); }
    if (path.startsWith('/api/executions/')) return route.fulfill({ json: { status: 'ok', text: 'Claude answered', model: 'claude-example', usage: { input: 1, output: 2 } } });
    if (path === '/api/trace/runs') return route.fulfill({ json: { runs: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto('/');
  await expect(page.locator('.app')).toHaveAttribute('aria-busy', 'false');
  const node = page.locator('.react-flow__node-step');
  await node.getByRole('combobox', { name: 'Provider', exact: true }).selectOption('anthropic');
  const model = node.getByRole('combobox', { name: 'Model', exact: true });
  await expect(model).toHaveValue('claude-new-model');
  await expect(model.locator('option')).toHaveText(['New Claude Model', 'Opus (current)']);
  await model.selectOption('opus');
  await expect(node.getByRole('checkbox', { name: 'Run in a sandbox' })).toBeDisabled();
  await node.getByRole('button', { name: 'Run', exact: true }).click();
  await expect.poll(() => submitted?.provider).toBe('anthropic');
  expect(submitted.model).toBe('opus');
  await expect(page.getByText('Claude answered', { exact: true })).toBeVisible();
});
