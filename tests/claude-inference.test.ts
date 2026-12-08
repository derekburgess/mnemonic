import test from "node:test";
import assert from "node:assert/strict";
import { chmod, access } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { runClaude } from "../server/claudeInference.js";
import type { RunArgs } from "../server/providers.js";
import { claudeTools } from "../server/claudeTools.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { parseInferenceConfiguration } from "../src/inferenceConfig.js";

const command = fileURLToPath(new URL("./fixtures/claude-inference.mjs", import.meta.url));
await chmod(command, 0o755);
const args = (overrides: Partial<Omit<RunArgs, "client">> = {}): Omit<RunArgs, "client"> => ({
  model: "sonnet", input: "hello", tools: [], dispatch: async () => "{}", onRound: () => {}, ...overrides,
});

test("Claude inference returns text, served model, usage, rounds and enabled node tool calls", async () => {
  const rounds: unknown[] = [];
  const events: string[] = [];
  const dispatches: unknown[] = [];
  const result = await runClaude(args({
    tools: [{ type: "function", name: "calculate", parameters: { type: "object", properties: { value: { type: "number" } } } }],
    dispatch: async (name, input) => { dispatches.push([name, JSON.parse(input)]); return "calculated: 10"; },
    onRound: round => rounds.push(round), onEvent: entry => events.push(entry.kind),
  }), command);
  assert.equal(result.text, "calculated: 10");
  assert.equal(result.model, "claude-fixture");
  assert.deepEqual(result.usage, { input: 7, output: 3 });
  assert.deepEqual(dispatches, [["calculate", { value: 5 }]]);
  assert.equal(result.toolCalls[0].name, "calculate");
  assert.equal(rounds.length, 1);
  assert.ok(events.includes("model.started") && events.includes("tool.completed") && events.includes("model.completed"));
});

test("Claude passes multimodal input and system instructions without retaining run files", async () => {
  const result = await runClaude(args({ input: "inspect", instructions: "Summarize this context.", effort: "minimal", maxRounds: 4,
    files: [
      { name: "brief.txt", mime: "text/plain", dataUrl: "data:text/plain;base64,aGVsbG8=" },
      { name: "diagram.png", mime: "image/png", dataUrl: "data:image/png;base64,aW1hZ2U=" },
      { name: "notes.pdf", mime: "application/pdf", dataUrl: "data:application/pdf;base64,cGRm" },
    ],
  }), command);
  const inspected = JSON.parse(result.text);
  assert.equal(inspected.system, "Summarize this context.");
  assert.equal(inspected.flags[inspected.flags.indexOf('--effort') + 1], 'low');
  assert.equal(inspected.flags[inspected.flags.indexOf('--max-turns') + 1], '4');
  assert.equal(inspected.content[1].type, "text");
  assert.match(inspected.content[1].text, /hello/);
  assert.equal(inspected.content[2].type, "image");
  assert.equal(inspected.content[3].type, "document");
  assert.match(result.composedInput, /hello/);
  await assert.rejects(access(inspected.cwd), /ENOENT/);
  assert.equal(parseInferenceConfiguration('{"provider":"anthropic","model":"opus"}').provider, "anthropic");
});

test("Claude failures and exhausted limits do not become successful node outputs", async () => {
  for (const [input, pattern] of [
    ["rate-limit", /Usage limit reached/], ["turn-limit", /error_max_turns/],
    ["denied", /denied a tool request/], ["invalid-json", /invalid JSON/], ["missing-result", /without an inference result/],
  ] as const) await assert.rejects(runClaude(args({ input }), command), pattern);
  await assert.rejects(runClaude(args(), "/missing/mnemonic-claude"), /Install Claude Code/);
  await assert.rejects(runClaude(args({ tools: [{ type: "web_search", filters: { allowed_domains: ["example.com"] } }] }), command), /does not enforce allowed domains/);
});

test("cancelling a Claude node terminates its CLI process", { timeout: 8000 }, async () => {
  const controller = new AbortController();
  let started = false;
  const result = runClaude(args({ input: "wait", signal: controller.signal, onRound: () => {
    started = true; controller.abort(new Error("test cancelled"));
  } }), command);
  await assert.rejects(result, /test cancelled/);
  assert.equal(started, true);
});

test("the node MCP bridge rejects missing credentials and unknown tools", async () => {
  let calls = 0;
  const bridge = await claudeTools([{ type: "function", name: "only-enabled", parameters: { type: "object" } }], async () => { calls++; return "ok"; });
  const config = bridge.config.mcpServers.mnemonic!;
  const client = new Client({ name: "test", version: "1" });
  try {
    assert.equal((await fetch(config.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 403);
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url), { requestInit: { headers: config.headers } }));
    await assert.rejects(client.callTool({ name: "disabled", arguments: {} }), /Unknown node tool/);
    assert.equal(calls, 0);
  } finally { await client.close(); await bridge.close(); }
});
