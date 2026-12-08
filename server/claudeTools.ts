import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import express from "express";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Dispatch } from "./tools.js";
import { event, errorDetail, type EmitEvent } from "./events.js";
import type { ToolCallRecord } from "./providers.js";

export type ClaudeFunction = { type: "function"; name: string; description?: string; parameters: Record<string, unknown> };

/** Per-execution loopback bridge. Only the node's enabled tools are advertised or dispatched. */
export async function claudeTools(tools: ClaudeFunction[], dispatch: Dispatch, signal?: AbortSignal, emit?: EmitEvent) {
  const token = randomBytes(32).toString("hex");
  const calls: ToolCallRecord[] = [];
  const names = new Map(tools.map((tool, index) => [`tool_${index}`, tool]));
  const app = express();
  const server = createServer(app);
  const sessions = new Set<Server>();
  let count = 0;
  let closed = false;
  app.use(express.json({ limit: "4mb" }));
  app.post("/mcp", async (req, res) => {
    if (closed || signal?.aborted || req.headers.authorization !== `Bearer ${token}`) { res.sendStatus(403); return; }
    const mcp = new Server({ name: "mnemonic", version: "1.0.0" }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    sessions.add(mcp);
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [...names].map(([name, tool]) => ({
      name, description: `${tool.name}: ${tool.description ?? ""}`, inputSchema: tool.parameters as { type: "object" },
    })) }));
    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      signal?.throwIfAborted();
      const tool = names.get(params.name);
      if (!tool) throw new Error("Unknown node tool");
      const started = Date.now();
      const context = { callId: `claude-tool-${++count}`, round: count };
      const input = JSON.stringify(params.arguments ?? {});
      calls.push({ name: tool.name, detail: input });
      emit?.(event("proxy", "tool.started", { name: tool.name, ...context, arguments: input }));
      try {
        const output = await dispatch(tool.name, input, context);
        signal?.throwIfAborted();
        let isError = false;
        try { const parsed = JSON.parse(output); isError = !!(parsed?.error || parsed?.isError); } catch { /* plain text */ }
        emit?.(event("proxy", "tool.completed", { name: tool.name, ...context, ms: Date.now() - started, status: isError ? "error" : "ok", output }));
        return { content: [{ type: "text" as const, text: output }], isError };
      } catch (err) {
        emit?.(event("proxy", "tool.failed", { name: tool.name, ...context, ms: Date.now() - started, error: errorDetail(err) }));
        throw err;
      }
    });
    res.on("close", () => { sessions.delete(mcp); void mcp.close(); });
    try { await mcp.connect(transport); await transport.handleRequest(req, res, req.body); }
    catch { if (!res.headersSent) res.sendStatus(500); }
  });
  app.all("/mcp", (_req, res) => res.sendStatus(405));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  const address = server.address() as { port: number };
  const close = async () => {
    closed = true;
    await Promise.allSettled([...sessions].map((session) => session.close()));
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return {
    config: { mcpServers: tools.length ? { mnemonic: { type: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: { Authorization: `Bearer ${token}` } } } : {} },
    allowed: [...names.keys()].map((name) => `mcp__mnemonic__${name}`), calls, close,
  };
}
