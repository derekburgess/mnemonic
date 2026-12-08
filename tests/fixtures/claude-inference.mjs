#!/usr/bin/env node
// An official-CLI protocol fixture: no network inference or account credentials.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const flags = process.argv.slice(2);
const flag = name => flags[flags.indexOf(name) + 1];
if (flags[0] === 'auth') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }));
  process.exit(0);
}
if (!flags.includes('--max-turns')) {
  const { createInterface } = await import('node:readline');
  const lines = createInterface({ input: process.stdin });
  for await (const line of lines) {
    const request = JSON.parse(line);
    assert.equal(request.type, 'control_request', 'catalog lookup must never submit an inference prompt');
    if (request.request.subtype === 'initialize') {
      console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: request.request_id,
        response: { commands: [], agents: [], account: {}, output_style: 'default', available_output_styles: [], models: [
          { value: 'claude-fixture-new', displayName: 'Claude Fixture New', description: 'A newly available model', resolvedModel: 'claude-fixture-new' },
          { value: 'opus', displayName: 'Opus Fixture', description: 'Current Opus', resolvedModel: 'claude-opus-fixture' },
        ] } } }));
    }
  }
  process.exit(0);
}
assert.equal(flags[0], '-p');
assert.equal(flag('--input-format'), 'stream-json');
assert.equal(flag('--setting-sources'), '');
assert.ok(flags.includes('--strict-mcp-config'));
assert.ok(flags.includes('--no-session-persistence'));
assert.equal(flag('--permission-mode'), 'dontAsk');
assert.equal(JSON.parse(flag('--settings')).disableAllHooks, true);
assert.equal(process.env.ANTHROPIC_API_KEY, undefined);
assert.equal(process.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
let input = '';
for await (const chunk of process.stdin) input += chunk;
const message = JSON.parse(input);
assert.equal(message.type, 'user');
assert.equal(message.message.role, 'user');
const prompt = message.message.content[0].text;
const emit = obj => console.log(JSON.stringify(obj));
if (prompt === 'invalid-json') { console.log('invalid'); process.exit(0); }
if (prompt === 'missing-result') process.exit(0);
if (prompt === 'rate-limit') { emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Usage limit reached'] }); process.exit(1); }
if (prompt === 'turn-limit') { emit({ type: 'result', subtype: 'error_max_turns', is_error: true }); process.exit(0); }
let answer = 'Claude output';
const mcp = JSON.parse(readFileSync(flag('--mcp-config'), 'utf8'));
if (mcp.mcpServers.mnemonic) {
  assert.equal(flag('--tools'), ''); // No built-in shell or file tools.
  const config = mcp.mcpServers.mnemonic;
  const client = new Client({ name: 'fixture', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }));
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 1);
  assert.equal(tools.tools[0].name, 'tool_0');
  assert.ok(flag('--allowedTools').includes('mcp__mnemonic__tool_0'));
  const result = await client.callTool({ name: 'tool_0', arguments: { value: 5 } });
  answer = result.content[0].text;
  await client.close();
}
if (prompt === 'inspect') answer = JSON.stringify({ flags, content: message.message.content, system: readFileSync(flag('--system-prompt-file'), 'utf8'), cwd: process.cwd() });
emit({ type: 'assistant', message: { model: 'claude-fixture', content: [{ type: 'text', text: answer }], usage: { input_tokens: 2, output_tokens: 3 } } });
if (prompt === 'wait') {
  process.on('SIGTERM', () => {}); // Exercise forced termination after graceful cancellation.
  await new Promise(resolve => setTimeout(resolve, 30_000));
}
emit({ type: 'result', subtype: 'success', is_error: false, result: answer, usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 1 },
  permission_denials: prompt === 'denied' ? [{ tool_name: 'test' }] : [] });
