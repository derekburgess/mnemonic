import { reportTraceEvent } from "./traceEvents";
import type { TraceContextSnapshot, TraceEvent } from "../server/events";
import type { ContextBlock } from "./graph";
import type { Effort, LoopOutputMode, ToolCallRecord, ToolConfig } from "./types";
import type { ContainerTrace } from "../server/containerTrace";

const FALLBACK_MODELS = ["gpt-5", "gpt-5-mini", "gpt-5-nano", "gpt-4.1", "gpt-4o", "gpt-4o-mini"];

export type ModelCatalog = { models: string[]; modelNames?: Record<string, string>; error?: string };

export async function fetchModelCatalog(provider?: Provider): Promise<ModelCatalog> {
  try {
    const res = await fetch(`/api/models${provider ? `?provider=${provider}` : ""}`);
    const body = await res.json();
    if (!res.ok) throw new Error(body.error || `Could not fetch models (${res.status}).`);
    return { models: Array.isArray(body.models) ? body.models : [], modelNames: body.modelNames };
  } catch (err) {
    return { models: !provider || provider === "openai" ? FALLBACK_MODELS : [], error: (err as Error).message };
  }
}

export type RunResponse = {
  text: string;
  model: string;
  usage?: { input?: number; output?: number };
  toolCalls?: ToolCallRecord[];
  workspaceChanges?: string;
};

export type McpTool = { name: string; description: string; inputSchema: Record<string, unknown> };

export async function fetchMcpTools(
  serverUrl: string,
  authorization?: string,
): Promise<{ tools: McpTool[]; resolvedUrl: string }> {
  const res = await fetch("/api/mcp/tools", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ serverUrl, authorization }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `request failed (${res.status})`);
  return { tools: body.tools ?? [], resolvedUrl: body.resolvedUrl ?? serverUrl };
}

/** Flatten a step's tool into the shape the proxy expects. */
export function toolSpec(d: ToolConfig): Record<string, unknown> {
  if (d.kind === "web_search") {
    return { enabled: d.enabled, kind: "web_search", contextSize: d.contextSize, allowedDomains: d.allowedDomains };
  }
  if (d.kind === "mcp") {
    return {
      enabled: d.enabled,
      kind: "mcp",
      label: d.label || "mcp",
      serverUrl: d.serverUrl ?? "",
      authorization: d.authorization,
      selectedTools: d.selectedTools ?? [],
      timeoutSec: d.timeoutSec,
    };
  }
  return {
    enabled: d.enabled,
    kind: "custom",
    fnName: d.fnName || "custom_tool",
    fnDescription: d.fnDescription,
    fnParameters: d.fnParameters,
    fnCode: d.fnCode,
    timeoutSec: d.timeoutSec,
  };
}

export type SandboxStatus = { available: boolean; gpuSupported?: boolean; runtime?: string; version?: string; reason?: string };

/** Whether the proxy could run a step in a container, so the toggle can say why not. */
export async function fetchSandboxStatus(): Promise<SandboxStatus> {
  try {
    const res = await fetch("/api/sandbox");
    if (!res.ok) throw new Error(String(res.status));
    return await res.json();
  } catch {
    return { available: false, reason: "Could not reach the proxy to ask about containers." };
  }
}

export type NativePick = { path?: string; cancelled?: boolean; unavailable?: boolean };

/**
 * Opens the desktop's folder chooser through the proxy. This is the only route that yields a
 * real absolute path; everything else is inference.
 */
export async function pickFolderNatively(start?: string): Promise<NativePick> {
  const res = await fetch("/api/fs/pick", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ start }),
  });
  if (res.status === 501) return { unavailable: true };
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `could not open a folder chooser (${res.status})`);
  return body;
}

export type FolderMatch = { path: string; score: number };

/**
 * Ask the proxy where a folder the OS dialog just chose actually lives. The browser only ever
 * learns the folder's name and what is directly inside it, so that is what gets sent.
 */
export async function resolveFolder(name: string, entries: string[]): Promise<FolderMatch[]> {
  const res = await fetch("/api/fs/resolve", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, entries }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `could not locate that folder (${res.status})`);
  return body.matches ?? [];
}

export type PathCheck = { exists: boolean; dir: boolean; suggestions: string[] };

/**
 * Whether a typed or resolved path is really a folder on the machine running the proxy, and
 * what it could be completed to. One request, because the field asks for both together.
 */
export async function checkPath(path: string): Promise<PathCheck> {
  const res = await fetch(`/api/fs/check?path=${encodeURIComponent(path)}`);
  if (!res.ok) return { exists: false, dir: false, suggestions: [] };
  const body = await res.json();
  return { exists: !!body.exists, dir: !!body.dir, suggestions: body.suggestions ?? [] };
}

export type WorkspaceFilePreview = { name: string; path: string; text: string; bytes: number };

export async function readWorkspaceFile(href: string, workspaces: string[], workspaceChanges?: string): Promise<WorkspaceFilePreview> {
  const res = await fetch("/api/fs/read", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ href, workspaces, workspaceChanges }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `could not read workspace file (${res.status})`);
  return body;
}

export type StoredGraph = { canvasId: string; nodes: unknown[]; edges: unknown[]; updatedMs: number } | null;

export async function fetchGraph(): Promise<StoredGraph> {
  const res = await fetch("/api/graph", { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`could not load the graph (${res.status})`);
  return res.json();
}

export async function pushGraph(canvasId: string, nodes: unknown[], edges: unknown[], expectedRevision: number | null): Promise<number> {
  const res = await fetch("/api/graph", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ canvasId, nodes, edges, expectedRevision }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = await res.json();
  if (!res.ok) throw Object.assign(new Error(body.error ?? `could not save the graph (${res.status})`), { status: res.status });
  return body.updatedMs;
}

export type Provider = "openai" | "compatible" | "huggingface" | "anthropic";

export type PlatformSettings = {
  providers?: (Omit<PlatformSettings, "providers"> & { configured: boolean })[];
  /** Where the key in use came from; the key itself never leaves the server. */
  keySource: "panel" | "env" | "none";
  baseUrl: string;
  provider: Provider;
  hasPanelKey: boolean;
  runLocally?: boolean;
};

export async function fetchSettings(provider?: Provider): Promise<PlatformSettings> {
  const res = await fetch(`/api/settings${provider ? `?provider=${provider}` : ""}`);
  if (!res.ok) throw new Error(`could not load settings (${res.status})`);
  return res.json();
}

export async function saveSettings(patch: {
  runLocally?: boolean;
  apiKey?: string;
  baseUrl?: string;
  provider?: Provider;
}): Promise<PlatformSettings> {
  const res = await fetch("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `could not save settings (${res.status})`);
  return body;
}

export type TraceMeta = {
  canvasId: string;
  clientSentMs?: number;
  runId: string;
  execId: string;
  kind: "run" | "next" | "step";
  seq: number;
  nodeId: string;
  label: string;
  context: ContextBlock[];
  loopOutputMode?: LoopOutputMode;
  generationIndex?: number;
  generationCount?: number;
};

export type TraceRun = {
  running?: number;
  runId: string;
  kind: string;
  startedMs: number;
  finishedMs: number;
  steps: number;
  errors: number;
  models: string;
};

export type TraceStep = {
  runId: string;
  events: TraceEvent[];
  delivery: string;
  container: ContainerTrace | null;
  execId: string;
  seq: number;
  nodeId: string;
  label: string;
  requestedModel: string;
  servedModel: string | null;
  effort: string;
  startedMs: number;
  finishedMs: number | null;
  status: string;
  error: string | null;
  systemPrompt: string | null;
  inputPrompt: string;
  context: TraceContextSnapshot | ContextBlock[] | null;
  tools: Record<string, unknown>[] | null;
  rounds: { request: Record<string, unknown>; response: Record<string, unknown>; ms: number }[] | null;
  toolCalls: ToolCallRecord[] | null;
  outputText: string | null;
  usage: { input?: number; output?: number } | null;
  params: { workspaceChanges?: string; sandboxConfig?: string | null; maxRounds: number | null; timeoutSec: number | null; deliveryTimeoutSec?: number; loopOutputMode?: LoopOutputMode | null; generationIndex?: number | null; generationCount?: number | null } | null;
  files: { name: string; mime: string; bytes: number }[] | null;
  links: { url: string; kind: string; note?: string }[] | null;
};

export type StepResult = {
  status: string;
  error: string | null;
  model: string;
  text: string;
  usage?: { input?: number; output?: number };
  toolCalls?: ToolCallRecord[];
  workspaceChanges?: string;
};

/** One step execution's result, without the rounds — small enough to poll while waiting. */
export async function fetchStepResult(runId: string, execId: string, signal?: AbortSignal): Promise<StepResult | null> {
  const res = await fetch(
    `/api/trace/result/${encodeURIComponent(runId)}/${encodeURIComponent(execId)}`,
    { signal },
  );
  if (!res.ok) throw new Error(`could not read the step result (${res.status})`);
  return res.json();
}

export async function fetchTraceRuns(canvasId: string): Promise<TraceRun[]> {
  const res = await fetch(`/api/trace/runs?canvasId=${encodeURIComponent(canvasId)}`);
  if (!res.ok) throw new Error(`could not load runs (${res.status})`);
  return (await res.json()).runs ?? [];
}

export async function fetchTraceRun(canvasId: string, runId: string): Promise<TraceStep[]> {
  const res = await fetch(`/api/trace/runs/${encodeURIComponent(runId)}?canvasId=${encodeURIComponent(canvasId)}`);
  if (!res.ok) throw new Error(`could not load run (${res.status})`);
  return (await res.json()).steps ?? [];
}

export async function deleteTraceRun(canvasId: string, runId: string): Promise<void> {
  const res = await fetch(`/api/trace/runs/${encodeURIComponent(runId)}?canvasId=${encodeURIComponent(canvasId)}`, { method: "DELETE" });
  if (!res.ok) throw new Error(`could not delete run (${res.status})`);
}

/** Used when a step does not set its own budget. */
export const DEFAULT_STEP_TIMEOUT_SEC = 300;

export async function runStep(
  args: {
    provider?: Provider;
    model: string;
    effort: Effort;
    input: string;
    instructions?: string;
    tools?: Record<string, unknown>[];
    maxRounds?: number;
    timeoutSec?: number;
    files?: { name: string; mime: string; dataUrl: string }[];
    links?: string[];
    workspaces?: string[];
    workspaceTools?: import("./toolSettings").WorkspaceToolSettings;
    sandbox?: boolean;
    sandboxConfig?: string;
    useGpu?: boolean;
    trace?: TraceMeta;
  },
  signal?: AbortSignal,
): Promise<RunResponse> {
  const trace = args.trace ?? { canvasId: "legacy-current", runId: crypto.randomUUID(), execId: crypto.randomUUID(), kind: "step" as const,
    seq: 0, nodeId: "", label: "", context: [] };
  const budget = args.timeoutSec && args.timeoutSec > 0 ? args.timeoutSec : DEFAULT_STEP_TIMEOUT_SEC;
  const deadline = Date.now() + (budget + (args.sandbox ? 720 : 60)) * 1000;
  const cancel = () => { reportTraceEvent(trace, "delivery.cancelled"); void cancelExecution(trace); };
  if (signal?.aborted) throw new Error("cancelled");
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    // Retrying admission with the same identity cannot execute the model twice.
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const response = await fetch("/api/run", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...args, trace: { ...trace, clientSentMs: Date.now() } }), signal: AbortSignal.timeout(15_000) });
        const body = await response.json();
        if (!response.ok) throw Object.assign(new Error(body.error ?? `request failed (${response.status})`), { authoritative: true, terminal: true });
        if (response.status !== 202 || body.execId !== trace.execId || body.runId !== trace.runId) throw new Error("Invalid execution acknowledgement");
        reportTraceEvent(trace, "delivery.headers", { status: 202, attempt });
        break;
      } catch (err) {
        if ((err as { authoritative?: boolean }).authoritative) throw err;
        reportTraceEvent(trace, "delivery.failed", { phase: "admission", attempt, error: (err as Error).message });
        if (signal?.aborted) break;
        if (attempt < 3) await pause(500, signal);
      }
    }
    if (signal?.aborted) { await cancelExecution(trace); throw new Error("cancelled"); }
    return await waitForExecution(trace, { deadline, signal });
  } finally { signal?.removeEventListener("abort", cancel); }
}

export async function cancelExecution(trace: { runId: string; execId: string }): Promise<void> {
  try { await fetch(`/api/executions/${encodeURIComponent(trace.runId)}/${encodeURIComponent(trace.execId)}/cancel`,
    { method: "POST", signal: AbortSignal.timeout(5000) }); } catch { /* Recovery will still show the server's state. */ }
}

export async function fetchExecution(trace: {runId: string; execId: string}, signal?: AbortSignal): Promise<StepResult> {
  const res = await fetch(`/api/executions/${encodeURIComponent(trace.runId)}/${encodeURIComponent(trace.execId)}`, { signal });
  if (!res.ok) throw Object.assign(new Error((await res.json()).error ?? `Execution lookup failed (${res.status})`), { status: res.status });
  return res.json();
}

export async function waitForExecution(trace: {runId: string; execId: string}, options: { deadline: number; signal?: AbortSignal }): Promise<RunResponse> {
  let misses = 0;
  const started = Date.now();
  let attempt = 0;
  while (Date.now() < options.deadline) {
    if (options.signal?.aborted) throw new Error("cancelled");
    let result: StepResult | undefined;
    try {
      reportTraceEvent(trace, "delivery.poll", { attempt: ++attempt });
      const timeout = AbortSignal.timeout(10_000);
      result = await fetchExecution(trace, options.signal ? AbortSignal.any([options.signal, timeout]) : timeout);
    } catch (err) {
      if (options.signal?.aborted) throw new Error("cancelled");
      reportTraceEvent(trace, "delivery.poll_failed", { error: (err as Error).message });
      if ((err as {status?: number}).status === 404 && ++misses >= 3) throw Object.assign(err as Error, { terminal: true });
    }
    if (result?.status === "error") {
      reportTraceEvent(trace, "delivery.received", { executionStatus: "error" });
      throw Object.assign(new Error(result.error ?? "Execution failed"), { terminal: true });
    }
    if (result?.status === "ok") {
      reportTraceEvent(trace, "delivery.received", { elapsedMs: Date.now() - started, polls: attempt });
      return { workspaceChanges: result.workspaceChanges, text: result.text, model: result.model, usage: result.usage ?? undefined, toolCalls: result.toolCalls ?? undefined };
    }
    await pause(1000, options.signal);
  }
  throw new Error("Still waiting for the execution. Its result can be recovered from Trace Logs.");
}

function pause(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); resolve(); };
    const stop = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); reject(new Error("cancelled")); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
}

export async function fetchTraceProgress(canvasId: string, runId: string, after: number, signal?: AbortSignal) {
  const res = await fetch(`/api/trace/runs/${encodeURIComponent(runId)}/progress?after=${after}&canvasId=${encodeURIComponent(canvasId)}`, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`could not load live trace (${res.status})`);
  return res.json() as Promise<{ cursor: number; events: (TraceEvent & { execId: string })[];
    steps: { execId: string; status: string; error: string | null; finishedMs: number | null }[] }>;
}

export type TraceArchive = { version: 1; runs: Array<{ run: TraceRun; steps: TraceStep[] }> };

export async function exportCanvasTraces(canvasId: string): Promise<TraceArchive> {
  const res = await fetch(`/api/trace/export?canvasId=${encodeURIComponent(canvasId)}`);
  if (!res.ok) throw new Error(`could not export trace logs (${res.status})`);
  return res.json();
}

export async function importCanvasTraces(canvasId: string, traces: TraceArchive): Promise<void> {
  const res = await fetch(`/api/trace/import?canvasId=${encodeURIComponent(canvasId)}`, {
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(traces),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `could not import trace logs (${res.status})`);
}

export async function clearCanvasTraces(canvasId: string): Promise<void> {
  await importCanvasTraces(canvasId, { version: 1, runs: [] });
}
