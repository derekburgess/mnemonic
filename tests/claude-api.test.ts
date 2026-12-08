import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, rm, symlink, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

test("Anthropic account appears as a provider and executes durable inference nodes without an API key", { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "mnemonic-claude-api-"));
  const fixture = fileURLToPath(new URL('./fixtures/claude-inference.mjs', import.meta.url));
  await chmod(fixture, 0o755);
  await symlink(fixture, path.join(dir, 'claude'));
  await writeFile(path.join(dir, 'docker'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const child = spawn(process.execPath, ['--import', fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)), fileURLToPath(new URL('../server/index.ts', import.meta.url))], {
    cwd: dir, env: { ...process.env, PORT: '0', PATH: `${dir}:${process.env.PATH}`, OPENAI_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    await rm(dir, { recursive: true, force: true });
  });
  const base = await new Promise<string>((resolve, reject) => {
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = output.match(/proxy listening on (http:\/\/localhost:\d+)/);
      if (match) resolve(match[1]);
    });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('exit', code => reject(new Error(`proxy exited ${code}: ${output}`)));
  });
  const settings = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(settings.providers.find((entry: any) => entry.provider === 'anthropic').configured, true);
  assert.deepEqual(await (await fetch(`${base}/api/models?provider=anthropic`)).json(), { models: ['claude-fixture-new', 'opus'], modelNames: { 'claude-fixture-new': 'Claude Fixture New', opus: 'Opus Fixture' } });
  const run = (overrides = {}) => fetch(`${base}/api/run`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
    provider: 'anthropic', model: 'sonnet', input: 'hello', timeoutSec: 5,
    tools: [{ kind: 'custom', fnName: 'calculate', fnCode: 'return "calculated: " + (args.value * 2);', fnParameters: '{"type":"object","properties":{"value":{"type":"number"}}}' }],
    trace: { runId: 'claude-run', execId: 'claude-step' }, ...overrides,
  }) });
  const rejected = await run({ sandbox: true });
  assert.equal(rejected.status, 400);
  assert.match((await rejected.json()).error, /Turn off Run in a sandbox/);
  assert.equal((await run()).status, 202);
  let result: any;
  for (let i = 0; i < 100; i++) {
    result = await (await fetch(`${base}/api/executions/claude-run/claude-step`)).json();
    if (result.status !== 'pending') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(result.status, 'ok', JSON.stringify(result));
  assert.equal(result.text, 'calculated: 10');
  assert.equal(result.model, 'claude-fixture');
  assert.deepEqual(result.usage, { input: 7, output: 3 });
  assert.equal(result.toolCalls[0].name, 'calculate');
});
