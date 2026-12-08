import { readFileSync } from "node:fs";
import { event, sanitize, type TraceEvent } from "./events.js";
import { createInterface } from "node:readline";
import { Console } from "node:console";
import { ExecutionBudget, executionClient } from "./execution.js";
import { buildTools, type Dispatch, type ToolSpec } from "./tools.js";
import { TIMEOUT_MESSAGE, runChat, runResponses, type RunFile } from "./providers.js";

// stdout is the result protocol. Tool console.log/info/debug must not corrupt it.
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

/**
 * The whole of one step, executed inside a container.
 *
 * The proxy stays outside: it owns the graph, the trace database and the HTTP surface, none of
 * which belong in something ephemeral. What crosses the boundary is a job on stdin and a result
 * on stdout. Enabled host MCP tools also use these pipes for calls and replies.
 *
 * The credentials arrive on stdin rather than in the environment: `docker inspect` and
 * `/proc/self/environ` would both otherwise hand them to anything running in here, and custom
 * tool code runs in here too.
 */

export type Job = {
  apiKey: string;
  baseUrl?: string;
  provider: "openai" | "compatible" | "huggingface";
  model: string;
  effort?: string;
  input: string;
  instructions?: string;
  tools?: ToolSpec[];
  /** Definitions discovered by the host for this job’s loopback MCP servers. */
  hostMcpTools?: { name: string }[];
  maxRounds?: number;
  timeoutSec?: number;
  deadlineMs?: number;
  managedLocal?: boolean;
  files?: RunFile[];
  links?: string[];
  /** Already rewritten to the paths they are mounted at in here. */
  workspaces?: string[];
  workspaceTools?: import("../src/toolSettings.js").WorkspaceToolSettings;
};

/** Rounds travel back with the result so the trace outside is as complete as an uncontained run. */
export type JobResult =
  | { ok: true; result: Awaited<ReturnType<typeof runResponses>>; rounds: unknown[] }
  | { ok: false; error: string; status?: number; rounds: unknown[] };

async function main() {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const input = lines[Symbol.asyncIterator]();
  const job: Job = JSON.parse((await input.next()).value ?? "");
  console.info("[sandbox] Job received; preparing tools");
  const rounds: unknown[] = [];
  const emit = (entry: TraceEvent) => process.stderr.write(`\x1e${JSON.stringify({ ...entry, detail: sanitize(entry.detail, [job.apiKey]) })}\n`);
  emit(event("container", "runner.accepted"));

  const budget = new ExecutionBudget(job.timeoutSec ?? 300, undefined, job.deadlineMs);

  try {
    budget.remainingMs();
    const client = executionClient(job, budget, job.managedLocal);

    const local = await budget.wait(buildTools(job.tools ?? [], job.workspaces ?? [], (e) => emit({ ...e, source: "container" }), budget, job.workspaceTools ?? {}));
    const tools = [...local.tools, ...(job.hostMcpTools ?? [])];
    const hostNames = new Set(job.hostMcpTools?.map(tool => tool.name));
    // Chat and Responses execute tool calls sequentially. Each host call has one reply.
    const dispatch: Dispatch = async (name, args, context) => {
      if (!hostNames.has(name)) return local.dispatch(name, args, context);
      process.stdout.write("\x1e" + JSON.stringify({ name, args, context }) + "\n");
      const reply = await budget.wait(input.next());
      if (reply.done) throw new Error("The host MCP connection closed before the tool replied.");
      return JSON.parse(reply.value) as string;
    };
    console.info(`[sandbox] Tools ready (${tools.length}); starting model run`);
    const run = job.provider !== "openai" ? runChat : runResponses;

    const result = await budget.wait(run({
      onEvent: emit,
      eventSource: "container",
      signal: budget.signal,
      client,
      transport: budget.fetch,
      model: job.model,
      effort: job.effort,
      input: job.input,
      instructions: job.instructions,
      tools,
      dispatch,
      maxRounds: job.maxRounds,
      files: job.files,
      links: job.links,
      onRound: (round) => {
        rounds.push(round);
        emit(event("container", "round.recorded", { round: rounds.length, ...round }));
        console.info(`[sandbox] Round ${rounds.length} completed`);
      },
    }));

    console.info("[sandbox] Run completed; returning result");
    emit(event("container", "runner.completed"));
    write({ ok: true, result, rounds });
  } catch (err) {
    const raw = err as { status?: number; message?: string; name?: string };
    const e = Object.assign(new Error(raw.message ?? "request failed", { cause: err }), { name: raw.name ?? "Error", status: raw.status });
    if (budget.signal.aborted || /abort|timeout/i.test(`${e.name} ${e.message}`)) {
      e.message = TIMEOUT_MESSAGE;
      e.status = 504;
    }
    emit(event("container", "runner.failed", { error: e.message, status: e.status }));
    write({ ok: false, error: e.message ?? "request failed", status: e.status, rounds });
  } finally {
    await budget.dispose();
    let peakMemoryBytes: number | undefined;
    for (const file of ["/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"]) {
      try { const value = Number(readFileSync(file, "utf8")); if (Number.isFinite(value)) { peakMemoryBytes = value; break; } } catch { /* unavailable */ }
    }
    emit(event("container", "runner.resources", { peakMemoryBytes, available: peakMemoryBytes !== undefined }));
    lines.close();
    process.stdin.pause();
  }
}

/**
 * The final JSON result follows any framed MCP requests on stdout. Tool logs go to stderr.
 */
function write(payload: JobResult) {
  process.stdout.write(JSON.stringify(payload));
}

main().catch((err) => {
  write({ ok: false, error: (err as Error).message, rounds: [] });
  process.exitCode = 1;
});
