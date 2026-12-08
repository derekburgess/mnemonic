import { query, type SDKUserMessage, type ModelInfo, type Query } from "@anthropic-ai/claude-agent-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { cliEnv } from "./claudeEnvironment.js";
import { waitForSignal } from "./execution.js";

export type ClaudeModel = Pick<ModelInfo, "value" | "displayName" | "description" | "resolvedModel">;
let revision = 0;
let cached: { command: string; expires: number; models: ClaudeModel[] } | undefined;
let pending: { command: string; result: Promise<ClaudeModel[]> } | undefined;

export function invalidateClaudeModels() {
  revision++; cached = undefined; pending = undefined;
}

/** Initializes the official CLI without sending a user prompt or making an inference request. */
export async function loadClaudeModels(command = "claude"): Promise<ClaudeModel[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "mnemonic-claude-models-"));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("Fetching Claude models timed out. Check your Claude Code connection.")), 20_000);
  let release!: () => void;
  const idle = new Promise<void>(resolve => { release = resolve; });
  async function* input(): AsyncGenerator<SDKUserMessage> { await idle; }
  const env = cliEnv();
  delete env.CLAUDECODE;
  let session: Query | undefined;
  try {
    session = query({ prompt: input(), options: {
      pathToClaudeCodeExecutable: command, cwd: dir, env, abortController: controller,
      tools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [],
      settings: { disableAllHooks: true }, persistSession: false, permissionMode: "dontAsk",
      extraArgs: { "no-chrome": null },
    } });
    const models = await waitForSignal(session.supportedModels(), controller.signal);
    const seen = new Set<string>();
    const available: ClaudeModel[] = [];
    for (const model of models) {
      if (typeof model.value !== "string" || !model.value || seen.has(model.value)) continue;
      seen.add(model.value);
      available.push({ value: model.value, displayName: model.displayName || model.value,
        description: model.description || "", ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}) });
    }
    return available;
  } finally {
    clearTimeout(timer); release(); session?.close(); controller.abort();
    await rm(dir, { recursive: true, force: true });
  }
}

/** Share concurrent reads and refresh at least once a minute; authentication changes clear the cache. */
export function claudeModels(command = "claude"): Promise<ClaudeModel[]> {
  if (cached?.command === command && cached.expires > Date.now()) return Promise.resolve(cached.models);
  if (pending?.command === command) return pending.result;
  const current = revision;
  const result = loadClaudeModels(command).then(models => {
    if (revision === current) cached = { command, expires: Date.now() + 60_000, models };
    return models;
  }).finally(() => { if (pending?.result === result) pending = undefined; });
  pending = { command, result };
  return result;
}
