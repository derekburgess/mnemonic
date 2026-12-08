import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, chmod, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { reviewWorkspaceChanges, acceptWorkspaceChanges } from "../server/workspaceChanges.ts";
import { runInSandbox, sandboxStatus } from "../server/sandbox.ts";
import { withLocalModel, localCompletion } from "../server/localModels.ts";
import { modelDownloaded } from "../server/modelCache.ts";
import { sandboxModelUrl } from "../server/settings.ts";
import type { ContainerTrace } from "../server/containerTrace.ts";

test("real Docker: model networking, mounted workspace, logs, exit inspection and cancellation", {
  skip: process.env.MNEMONIC_TEST_DOCKER !== "1", timeout: 12 * 60 * 1000,
}, async (t) => {
  assert.equal((await sandboxStatus()).available, true, "Start Docker before running test:docker");
  const workspace = await mkdtemp(path.join(tmpdir(), "mnemonic-docker-workspace-"));
  await chmod(workspace, 0o777);
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const mock = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    const called = request.messages.some((m: {role: string}) => m.role === "tool");
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ id: "chat", model: "test", choices: [{ index: 0, finish_reason: "stop", message: called
      ? { role: "assistant", content: "container finished" }
      : { role: "assistant", content: null, tool_calls: [
        { id: "write", type: "function", function: { name: "workspace_write", arguments: JSON.stringify({ path: "test/output.txt", content: "written in container" }) } },
        { id: "log", type: "function", function: { name: "log_tool", arguments: "{}" } },
      ] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  mock.listen(0, "0.0.0.0"); await once(mock, "listening");
  t.after(() => { mock.closeAllConnections(); mock.close(); });
  const port = (mock.address() as {port: number}).port;
  const job = { apiKey: "test-only", baseUrl: `http://host.docker.internal:${port}/v1`, provider: "compatible" as const,
    model: "test", input: "test", timeoutSec: 30, workspaces: ["/workspaces/test"],
    tools: [{ kind: "custom" as const, fnName: "log_tool", fnCode: 'console.log("tool diagnostic"); return "ok";' }] };
  let diagnostics: ContainerTrace | undefined;
  const result = await runInSandbox(job, [{ host: workspace, container: "/workspaces/test", name: "test" }], {
    timeoutSec: 30, onTrace: (trace) => { diagnostics = trace; },
  });
  assert.equal(result.result.ok, true);
  await assert.rejects(readFile(path.join(workspace, "output.txt")), { code: "ENOENT" });
  assert.ok(result.workspaceChanges);
  t.after(() => rm(path.resolve("data/workspace-changes", `${result.workspaceChanges}.json`), { force: true }));
  const proposal = await reviewWorkspaceChanges(result.workspaceChanges);
  assert.equal(proposal.changes[0].after?.text, "written in container");
  await acceptWorkspaceChanges(result.workspaceChanges, proposal.changes.map((c) => c.id));
  assert.equal(await readFile(path.join(workspace, "output.txt"), "utf8"), "written in container");
  assert.match(diagnostics!.stderr, /tool diagnostic/);
  assert.equal(diagnostics!.oomKilled, false);
  assert.equal(diagnostics!.exitCode, 0);
  const controller = new AbortController();
  await assert.rejects(runInSandbox(job, [], { timeoutSec: 30, signal: controller.signal,
    onEvent: (entry) => { if (entry.kind === "model.started") controller.abort(); },
    onTrace: (trace) => { diagnostics = trace; },
  }), /cancelled|aborted/i);
  assert.match(diagnostics!.termination ?? "", /cancelled/);
});


test("real Docker node connects to its local inference worker and unloads it", {
  skip: process.env.MNEMONIC_TEST_DOCKER !== "1", timeout: 62 * 60 * 1000,
}, async (t) => {
  const gateway = createServer(async (req, res) => {
    try {
      let body = ""; for await (const chunk of req) body += chunk;
      const result = await localCompletion(req.headers.authorization?.replace(/^Bearer /, "") ?? "", JSON.parse(body));
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(result));
    } catch (err) { res.writeHead(400); res.end(JSON.stringify({ error: { message: (err as Error).message } })); }
  });
  gateway.listen(0, "0.0.0.0"); await once(gateway, "listening");
  t.after(() => { gateway.closeAllConnections(); gateway.close(); });
  const port = (gateway.address() as { port: number }).port;
  const events: string[] = [];
  const gguf = !!process.env.MNEMONIC_TEST_GGUF;
  const vision = !!process.env.MNEMONIC_TEST_VLM;
  const pix2struct = process.env.MNEMONIC_TEST_VLM === "google/pix2struct-base";
  const blip = process.env.MNEMONIC_TEST_VLM === "Salesforce/blip-image-captioning-large";
  const real = vision || gguf || !!process.env.MNEMONIC_TEST_TRANSFORMERS;
  const model = blip ? "Salesforce/blip-image-captioning-large" : pix2struct ? "google/pix2struct-base" : vision ? "HuggingFaceTB/SmolVLM-Instruct"
    : gguf ? "caveman-so/caveling-2-mini-GSQ-RCO-GGUF" : real ? "HuggingFaceTB/SmolLM2-135M-Instruct" : "test";
  if (real && !modelDownloaded(model)) {
    await withLocalModel({ model, mode: "download", signal: AbortSignal.timeout(3_000_000), emit: () => {} }, async () => {}, 0);
  }
  const useGpu = vision ? process.env.MNEMONIC_TEST_VLM_GPU === "1" : gguf && process.env.MNEMONIC_TEST_GGUF_GPU === "1";
  await withLocalModel({ model, useGpu,
    ...(real ? {} : { testWorker: { command: "python3", script: path.resolve("tests/fixtures/local-worker.py") } }),
    signal: AbortSignal.timeout(600_000), emit: (e) => events.push(e.kind) }, async ({ apiKey, baseUrl }) => {
    const job = { apiKey, baseUrl: sandboxModelUrl(baseUrl), provider: "huggingface" as const, model,
      effort: gguf ? "low" as const : "off" as const, input: "Say hello in one sentence.", timeoutSec: 300 };
    if (vision) {
      const colors = {
        red: "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAARUlEQVR4nO3OsQEAEADAMPz/M7slI0NzQeYef1mvA7dCUkgKSSEpJIWkkBSSQlJICkkhKSSFpJAUkkJSSApJISkkhaSQHEnhAV+0eRpfAAAAAElFTkSuQmCC",
        blue: "iVBORw0KGgoAAAANSUhEUgAAADAAAAAwCAIAAADYYG7QAAAASElEQVR4nO3OoQHAIBAAsYf9d249JhLEZYKsmW9esm8HToWkkBSSQlJICkkhKSSFpJAUkkJSSApJISkkhaSQFJJCUkgKSSH5AUfjAV8gKmuXAAAAAElFTkSuQmCC",
      };
      for (const [color, png] of Object.entries(colors)) {
        const { result } = await runInSandbox({ ...job, input: (pix2struct || blip) ? "" : "What color is the image? Answer in one word.",
          files: [{ name: "sketch.png", mime: "image/png", dataUrl: `data:image/png;base64,${png}` }] }, [], { timeoutSec: 300 });
        assert.ok(result.ok, JSON.stringify(result));
        if (pix2struct || blip) {
          assert.ok(result.result.text.trim());
          break;
        }
        assert.match(result.result.text.toLowerCase(), new RegExp(color));
      }
    } else {
      const { result } = await runInSandbox(job, [], { timeoutSec: 300 });
      assert.ok(result.ok, JSON.stringify(result));
      assert.ok(result.result.text);
    }
  }, port);
  assert.ok(events.includes("local.unloaded"));
});

test("sandbox discovers and calls only enabled, selected tools on a loopback MCP server", {
  skip: process.env.MNEMONIC_TEST_DOCKER !== "1", timeout: 12 * 60 * 1000,
}, async (t) => {
  const calls: string[] = [];
  const mcp = createServer(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    if (req.url !== "/mcp" || req.headers.authorization !== "Bearer sandbox-test") {
      res.writeHead(401).end(); return;
    }
    let body = ""; for await (const chunk of req) body += chunk;
    const { method, id, params } = JSON.parse(body);
    if (id === undefined) { res.writeHead(202).end(); return; }
    const definitions = ["status", "unused"].map(name => ({ name, inputSchema: { type: "object", properties: {} } }));
    let result;
    if (method === "initialize") result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "local", version: "1" } };
    else if (method === "tools/list") result = { tools: definitions };
    else if (method === "tools/call") {
      calls.push(params.name);
      result = { content: [{ type: "text", text: "MCP is ready" }] };
    } else { res.writeHead(404).end(); return; }
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
  });
  mcp.listen(0, "127.0.0.1"); await once(mcp, "listening");
  t.after(() => { mcp.closeAllConnections(); mcp.close(); });
  const serverUrl = `http://127.0.0.1:${(mcp.address() as {port: number}).port}/mcp`;
  const advertised: string[][] = [];
  const model = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const { tools, messages } = JSON.parse(body);
    advertised.push(tools.map((tool: { function: { name: string } }) => tool.function.name));
    const output = messages.find((m: { role: string }) => m.role === "tool");
    const message = output ? { role: "assistant", content: output.content } : {
      role: "assistant", content: null, tool_calls: [{ id: "mcptest", type: "function", function: { name: "mcp_local_status", arguments: "{}" } }],
    };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ model: "test", choices: [{ index: 0, finish_reason: output ? "stop" : "tool_calls", message }] }));
  });
  model.listen(0, "0.0.0.0"); await once(model, "listening");
  t.after(() => { model.closeAllConnections(); model.close(); });
  const port = (model.address() as {port: number}).port;
  const job = { provider: "compatible" as const, apiKey: "test", baseUrl: `http://host.docker.internal:${port}/v1`,
    model: "test", input: "Check status", tools: [
      { kind: "mcp" as const, label: "local", serverUrl, authorization: "Bearer sandbox-test", selectedTools: ["status"] },
      { kind: "mcp" as const, enabled: false, label: "disabled", serverUrl: "http://127.0.0.1:1/mcp" },
    ] };
  const response = await runInSandbox(job, [], { timeoutSec: 30 });
  assert.equal(response.result.ok, true, JSON.stringify(response.result));
  if (response.result.ok) assert.match(response.result.result.text, /MCP is ready/);
  assert.deepEqual(calls, ["status"]);
  assert.deepEqual(advertised, [["mcp_local_status"], ["mcp_local_status"]]);
  await assert.rejects(runInSandbox(job, [], { timeoutSec: 30, sandboxConfig: '{"sandbox":{"network":"none"}}' }), /bridge network/);
});
