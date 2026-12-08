import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { cliEnv } from "./claudeEnvironment.js";
import { claudeTools, type ClaudeFunction } from "./claudeTools.js";
import { resolveLinks } from "./links.js";
import { event, errorDetail } from "./events.js";
import { DEFAULT_TOOL_ROUNDS, type RunArgs, type RunFile, type RunResult } from "./providers.js";

type Args = Omit<RunArgs, "client">;
type Message = Record<string, any>;
const OUTPUT_LIMIT = 16 * 1024 * 1024;

function attachment(file: RunFile): Message {
  const match = /^data:([^;,]+);base64,([\s\S]*)$/.exec(file.dataUrl);
  if (!match) throw new Error(`Attachment "${file.name}" must contain base64 data.`);
  const [, mime, data] = match;
  const source = { type: "base64", media_type: mime, data };
  if (["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mime)) return { type: "image", source };
  if (mime === "application/pdf") return { type: "document", source, title: file.name };
  if (mime.startsWith("image/")) throw new Error(`Claude does not support ${mime} attachments. Use PNG, JPEG, GIF, or WebP.`);
  return { type: "text", text: `<file name=${JSON.stringify(file.name)}>\n${Buffer.from(data, "base64").toString("utf8")}\n</file>` };
}

/** All model requests go through the official CLI and its saved subscription login. */
export async function runClaude(args: Args, command = "claude"): Promise<RunResult> {
  args.signal?.throwIfAborted();
  const maxRounds = args.maxRounds ?? DEFAULT_TOOL_ROUNDS;
  if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error("Max Tool Turns must be a positive integer.");
  const tools = args.tools as (ClaudeFunction | { type: "web_search"; filters?: { allowed_domains?: string[] } })[];
  const functions = tools.filter((tool): tool is ClaudeFunction => tool.type === "function");
  const search = tools.find((tool) => tool.type === "web_search");
  const domains = search?.type === "web_search" ? search.filters?.allowed_domains ?? [] : [];
  // WebSearch's domain filter is supplied by the model, not enforced by the CLI configuration.
  if (domains.length) throw new Error("Anthropic web search does not enforce allowed domains. Clear the domain filter or disable web search.");
  const links = await resolveLinks(args.links ?? [], args.signal, args.transport);
  args.signal?.throwIfAborted();
  const textLinks = links.filter((link) => link.kind === "text" || link.kind === "error").map((link) =>
    `<link href=${JSON.stringify(link.url)}>\n${link.text}\n</link>`).join("\n\n");
  const files = [...(args.files ?? []), ...links.flatMap((link): RunFile[] =>
    link.kind === "image" ? [{ name: "linked-image", mime: link.dataUrl.slice(5, link.dataUrl.indexOf(";")), dataUrl: link.dataUrl }] :
    link.kind === "pdf" ? [{ name: link.name, mime: "application/pdf", dataUrl: link.dataUrl }] : [])];
  const composedInput = [args.input, textLinks].filter(Boolean).join("\n\n");
  const content = [{ type: "text", text: composedInput }, ...files.map(attachment)];
  const message = JSON.stringify({ type: "user", message: { role: "user", content }, parent_tool_use_id: null, session_id: "" });
  if (Buffer.byteLength(message) > 10 * 1024 * 1024) throw new Error("Claude Code input exceeds 10MB. Reduce the attached files or linked content.");
  const bridge = await claudeTools(functions, args.dispatch, args.signal, args.onEvent);
  let dir: string | undefined;
  const started = Date.now();
  try {
    dir = await mkdtemp(path.join(tmpdir(), "mnemonic-claude-run-"));
    const systemFile = path.join(dir, "system.txt");
    const mcpFile = path.join(dir, "mcp.json");
    await writeFile(systemFile, args.instructions?.trim() || "Complete the user's request using the supplied context and tools.", { mode: 0o600 });
    await writeFile(mcpFile, JSON.stringify(bridge.config), { mode: 0o600 });
    const flags = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--model", args.model, "--max-turns", String(maxRounds), "--no-session-persistence",
      "--setting-sources", "", "--strict-mcp-config", "--mcp-config", mcpFile,
      "--settings", JSON.stringify({ disableAllHooks: true }), "--no-chrome",
      "--system-prompt-file", systemFile, "--tools", search ? "WebSearch" : "",
      "--permission-mode", "dontAsk"];
    const allowed = [...bridge.allowed, ...(search ? ["WebSearch"] : [])];
    if (allowed.length) flags.push("--allowedTools", allowed.join(","));
    const effort = args.effort === "off" || args.effort === "minimal" ? "low" : args.effort;
    if (effort && ["low", "medium", "high"].includes(effort)) flags.push("--effort", effort);
    const env = cliEnv();
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_EFFORT_LEVEL;
    delete env.MAX_THINKING_TOKENS;
    if (args.effort === "off") env.MAX_THINKING_TOKENS = "0";
    args.signal?.throwIfAborted();
    args.onEvent?.(event("proxy", "model.started", { model: args.model, provider: "anthropic" }));
    let servedModel = args.model;
    let rounds = 0;
    let result: Message | undefined;
    let denied = false;
    const parse = (line: string) => {
      if (!line.trim()) return;
      let msg: Message;
      try { msg = JSON.parse(line); } catch { throw new Error("Claude Code returned invalid JSON. Update Claude Code and retry."); }
      if (msg.type === "assistant" && msg.message) {
        servedModel = msg.message.model || servedModel;
        const response = { model: msg.message.model, content: msg.message.content?.filter((block: Message) => block.type !== "thinking" && block.type !== "redacted_thinking"), usage: msg.message.usage };
        args.onRound({ request: { provider: "anthropic", model: args.model, round: ++rounds }, response, ms: Date.now() - started });
        for (const block of msg.message.content ?? []) {
          if (block.type === "tool_use" && block.name === "WebSearch") bridge.calls.push({ name: "web_search", detail: JSON.stringify(block.input) });
        }
      }
      if (msg.type === "result") { result = msg; denied = !!msg.permission_denials?.length; }
    };
    await new Promise<void>((resolve, reject) => {
      const child = spawn(command, flags, { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
      let pending = "";
      let bytes = 0;
      let stderr = "";
      let failure: Error | undefined;
      let timer: NodeJS.Timeout | undefined;
      const decoder = new StringDecoder("utf8");
      const stop = () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill("SIGTERM");
        timer ??= setTimeout(() => child.kill("SIGKILL"), 2000);
        timer.unref();
      };
      const abort = () => { failure = args.signal?.reason instanceof Error ? args.signal.reason : new Error("Claude inference cancelled"); stop(); };
      args.signal?.addEventListener("abort", abort, { once: true });
      if (args.signal?.aborted) abort();
      child.stdout.on("data", (chunk: Buffer) => {
        try {
          bytes += chunk.length;
          if (bytes > OUTPUT_LIMIT) throw new Error("Claude Code output exceeded 16MB.");
          pending += decoder.write(chunk);
          let index: number;
          while ((index = pending.indexOf("\n")) >= 0) { const line = pending.slice(0, index); pending = pending.slice(index + 1); parse(line); }
        } catch (err) { failure = err as Error; stop(); }
      });
      child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString()).slice(-4096); });
      child.stdin.on("error", () => { /* The close/error handlers report early CLI exits. */ });
      child.on("error", (err: NodeJS.ErrnoException) => {
        failure = new Error(err.code === "ENOENT" ? "Install Claude Code on the backend machine and connect it in Settings > Anthropic." : `Could not start Claude Code: ${err.message}`);
      });
      child.on("close", (code) => {
        args.signal?.removeEventListener("abort", abort);
        clearTimeout(timer);
        if (!failure) { try { parse(pending + decoder.end()); } catch (err) { failure = err as Error; } }
        if (failure) reject(failure);
        else if (code !== 0 && !result) reject(new Error(`Claude Code failed${stderr.trim() ? `: ${stderr.trim()}` : ` (exit ${code})`}`));
        else if (!result) reject(new Error("Claude Code exited without an inference result."));
        else if (result.is_error || result.subtype !== "success") reject(new Error(result.result || result.errors?.join("\n") || `Claude Code stopped: ${result.subtype ?? "unknown error"}`));
        else if (code !== 0) reject(new Error(`Claude Code failed (exit ${code}).`));
        else if (denied) reject(new Error("Claude Code denied a tool request. Check the node's enabled tools and your Claude Code managed permissions."));
        else resolve();
      });
      child.stdin.end(message + "\n");
    });
    args.signal?.throwIfAborted();
    const usage = result!.usage ?? {};
    const modelUsage = Object.keys(result!.modelUsage ?? {});
    if (servedModel === args.model && modelUsage.length === 1) servedModel = modelUsage[0];
    args.onEvent?.(event("proxy", "model.completed", { provider: "anthropic", model: servedModel, ms: Date.now() - started }));
    return {
      text: typeof result!.result === "string" ? result!.result : "", model: servedModel,
      usage: { input: (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0), output: usage.output_tokens ?? 0 },
      toolCalls: bridge.calls, composedInput: [composedInput, ...content.slice(1).filter((block) => block.type === "text").map((block) => block.text)].join("\n\n"),
      links: links.map((link) => ({ url: link.url, kind: link.kind, note: link.kind === "text" ? `${link.text.length} characters` : link.kind === "error" ? link.text : "sent as content" })),
    };
  } catch (err) {
    args.onEvent?.(event("proxy", "model.failed", { provider: "anthropic", error: errorDetail(err), ms: Date.now() - started }));
    throw err;
  } finally {
    await bridge.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

