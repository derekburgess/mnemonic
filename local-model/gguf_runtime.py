"""Serve the worker protocol through llama.cpp inside the offline model container."""
import json
import subprocess
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

BASE = "http://127.0.0.1:8080"
CHAT = "/v1/chat/completions"
CONTEXT_SIZE = 8192
TOOL_RETRY_HINT = (
    "Your last tool call had invalid JSON and was never dispatched. Continue from the recorded tool results. "
    "If a tool is needed, generate one short, complete operation with valid JSON arguments. "
    "Split long scripts across turns."
)


class InvalidToolArguments(RuntimeError):
    pass


class EmptyCompletion(RuntimeError):
    pass


class ContextOverflow(RuntimeError):
    def __init__(self, detail):
        super().__init__(detail["message"])
        self.prompt_tokens = detail["n_prompt_tokens"]
        self.context_size = detail["n_ctx"]


def post(path, payload):
    request = Request(BASE + path, data=json.dumps(payload).encode(),
                      headers={"Content-Type": "application/json"})
    try:
        with urlopen(request) as response:
            return json.load(response)
    except HTTPError as error:
        with error:
            text = error.read().decode(errors="replace")
        if path == CHAT and error.code in (400, 500):
            try:
                detail = json.loads(text)["error"]
            except (KeyError, ValueError, TypeError):
                detail = None
            if isinstance(detail, dict) and isinstance(detail.get("message"), str):
                if (error.code == 400 and detail.get("type") == "exceed_context_size_error"
                        and isinstance(detail.get("n_ctx"), int) and isinstance(detail.get("n_prompt_tokens"), int)):
                    raise ContextOverflow(detail) from error
                if (error.code == 500 and detail.get("type") == "server_error"
                        and detail["message"].startswith("Failed to parse tool call arguments as JSON:")):
                    raise InvalidToolArguments("llama.cpp could not parse the generated tool arguments as JSON.") from error
        raise RuntimeError(f"llama.cpp returned HTTP {error.code}: {text[:2048]}") from error


def excerpt(text, limit):
    if not isinstance(text, str) or len(text) <= limit:
        return text
    marker = "\n[... omitted from tool history ...]\n"
    half = (limit - len(marker)) // 2
    return text[:half] + marker + text[-half:]


def completed_exchanges(messages):
    for i, message in enumerate(messages):
        calls = message.get("tool_calls")
        if message.get("role") != "assistant" or not calls:
            continue
        ids = {call.get("id") for call in calls}
        replies = messages[i + 1:i + 1 + len(calls)]
        if (None not in ids and len(ids) == len(calls) == len(replies)
                and all(reply.get("role") == "tool" for reply in replies)
                and ids == {reply.get("tool_call_id") for reply in replies}):
            yield i, calls, replies


def compact_history(payload, prompt_tokens, context_size, *, allow_shorter_reply=False):
    original = payload["messages"]
    exchanges = list(completed_exchanges(original))
    reserve = payload["max_tokens"]
    if not isinstance(reserve, int) or reserve <= 0:
        reserve = 1024
    tokens, candidate = prompt_tokens, payload
    # Keep recent calls and replies together, including parallel calls. Never abbreviate
    # executable arguments: a model may copy historical code directly into its next call.
    keep = min(8, max(1, len(exchanges) - 1))
    while exchanges:
        omitted = exchanges[:len(exchanges) - keep]
        messages = []
        cursor = 0
        for i, calls, _ in omitted:
            if i > cursor or not messages:
                messages.extend(original[cursor:i])
                messages.append({"role": "assistant", "content":
                    "[Earlier completed tool calls and their results were omitted to fit context. "
                    "Their changes may persist. Check current state before repeating edits.]"})
            cursor = i + 1 + len(calls)
        messages.extend(original[cursor:])
        if omitted:
            candidate = {**payload, "messages": messages}
            tokens = post(CHAT + "/input_tokens", candidate)["input_tokens"]
            if tokens + reserve <= context_size:
                return candidate, tokens

        if not keep:
            break

        # Large tool output and old reasoning can dominate even a short history.
        shortened = messages.copy()
        to_shorten = exchanges[-keep:-1] if keep > 1 else exchanges[-1:]
        for i, calls, replies in to_shorten:
            index = len(messages) - (len(original) - i)
            assistant = {k: v for k, v in original[i].items() if k not in ("reasoning_content", "reasoning")}
            shortened[index:index + 1 + len(calls)] = [
                assistant, *({**reply, "content": excerpt(reply.get("content"), 512)} for reply in replies)
            ]
        if shortened != messages:
            candidate = {**payload, "messages": shortened}
            tokens = post(CHAT + "/input_tokens", candidate)["input_tokens"]
            if tokens + reserve <= context_size:
                return candidate, tokens
        if keep == 1 and allow_shorter_reply and tokens < context_size - 1:
            break
        keep //= 2

    if allow_shorter_reply and tokens < context_size - 1:
        return {**candidate, "max_tokens": min(reserve, context_size - tokens - 1)}, tokens
    raise ValueError(
        f"GGUF prompt uses {prompt_tokens} tokens in a {context_size}-token context. "
        f"After compaction {tokens} prompt tokens remain, with {reserve} requested for the reply. "
        "Shorten the node input or attached context, or select fewer tools."
    )


def valid_arguments(call):
    function = call.get("function") if isinstance(call, dict) else None
    raw = function.get("arguments") if isinstance(function, dict) else None
    try:
        arguments = json.loads(raw) if isinstance(raw, str) else None
        if not isinstance(arguments, dict):
            return False
        # The node's JSON parser rejects NaN and Infinity.
        json.dumps(arguments, allow_nan=False)
        return True
    except ValueError:
        return False


def generate(payload):
    result = post(CHAT, payload)
    # llama.cpp may return HTTP 200 with incomplete tool arguments at the output limit.
    # Validate the whole batch before the caller can dispatch a call or record it in history.
    for choice in result.get("choices", []):
        message = choice.get("message", {})
        calls = message.get("tool_calls") or []
        if not calls and choice.get("finish_reason") == "length" and not (message.get("content") or "").strip():
            raise EmptyCompletion("GGUF reached its output limit before returning text or a tool call.")
        if calls and choice.get("finish_reason") == "length":
            raise InvalidToolArguments("GGUF reached its output limit while generating a tool call.")
        if not all(valid_arguments(call) for call in calls):
            raise InvalidToolArguments("GGUF generated invalid JSON tool arguments.")
    return result


def repair_rejected_calls(messages):
    # Older workers recorded a rejected call and its dispatcher error. The template
    # parses arguments on token counts as well as inference, so repair both paths.
    messages = messages.copy()
    for i, calls, replies in completed_exchanges(messages):
        rejected = {r["tool_call_id"] for r in replies if r.get("content") == '{"error":"arguments were not valid JSON"}'}
        if rejected:
            clean = [{**c, "function": {**c["function"], "arguments": "{}"}}
                     if c["id"] in rejected and not valid_arguments(c) else c for c in calls]
            messages[i] = {**messages[i], "tool_calls": clean}
    return messages


def retry_generation(payload, explicit_limit, send, failure):
    messages = payload["messages"].copy()
    empty = isinstance(failure, EmptyCompletion)
    hint = ("The previous reply exhausted its token budget. Use the recorded results and respond concisely "
            "with an answer or one short tool call." if empty else TOOL_RETRY_HINT)
    for i in range(len(messages) - 1, -1, -1):
        message = messages[i]
        if message["role"] == "user":
            content = message["content"]
            if isinstance(content, list):
                content = [*content, {"type": "text", "text": hint}]
            else:
                content = content + "\n\n" + hint
            messages[i] = {**message, "content": content}
            break
    retry = {**payload, "messages": messages}
    if not explicit_limit:
        retry["max_tokens"] = 2048
    tokens = post(CHAT + "/input_tokens", retry)["input_tokens"]
    if tokens >= CONTEXT_SIZE or tokens + retry["max_tokens"] > CONTEXT_SIZE:
        retry, tokens = compact_history(retry, tokens, CONTEXT_SIZE, allow_shorter_reply=True)
    reason = "an empty GGUF reply" if empty else "malformed GGUF tool arguments"
    send(phase="Retrying", message=f"Regenerating {reason} ({tokens} prompt tokens, output limit {retry['max_tokens']}).")
    try:
        return generate(retry)
    except InvalidToolArguments as error:
        raise ValueError(
            "GGUF generated invalid tool arguments on retry. This tool call was never dispatched. "
            "Continue from the current state and request a smaller operation."
        ) from error
    except EmptyCompletion as error:
        raise ValueError(f"{error} The retry also exhausted its budget. Request a smaller step or increase the output limit.") from error


def complete(body, send):
    # Limit the loopback API to the text chat and tool parameters used by nodes.
    payload = {key: body[key] for key in ("model", "messages", "tools", "tool_choice", "reasoning_effort", "max_tokens") if key in body}
    if payload.get("max_tokens") is None:
        payload["max_tokens"] = 1024
    for message in payload["messages"]:
        if isinstance(message.get("content"), list) and any(p.get("type") != "text" for p in message["content"]):
            raise ValueError("Local GGUF inference supports text inputs only.")
    payload["messages"] = repair_rejected_calls(payload["messages"])
    try:
        if payload["messages"] and payload["messages"][-1]["role"] == "tool":
            tokens = post(CHAT + "/input_tokens", payload)["input_tokens"]
            if tokens + payload["max_tokens"] > CONTEXT_SIZE:
                payload, fitted = compact_history(payload, tokens, CONTEXT_SIZE)
                send(phase="Compacting", message=f"Compacted GGUF tool history from {tokens} to {fitted} prompt tokens.")
        try:
            return generate(payload)
        except ContextOverflow as overflow:
            payload, tokens = compact_history(payload, overflow.prompt_tokens, overflow.context_size)
            send(phase="Compacting", message=f"Compacted GGUF tool history from {overflow.prompt_tokens} to {tokens} prompt tokens. Retrying inference.")
            return generate(payload)
    except (InvalidToolArguments, EmptyCompletion) as failure:
        if isinstance(failure, InvalidToolArguments) and not payload.get("tools"):
            raise
        return retry_generation(payload, body.get("max_tokens") is not None, send, failure)


def serve(filename, model, gpu, send):
    device = "cuda" if gpu else "cpu"
    args = ["/app/llama-server", "--model", filename, "--alias", model, "--jinja",
            "--host", "127.0.0.1", "--port", "8080", "--ctx-size", str(CONTEXT_SIZE), "--parallel", "1",
            "--n-gpu-layers", "auto" if gpu else "0"]
    with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=sys.stderr) as server:
        try:
            while server.poll() is None:
                try:
                    with urlopen(BASE + "/health", timeout=1) as response:
                        if json.load(response).get("status") == "ok":
                            break
                except (URLError, TimeoutError):
                    pass  # The server returns 503 while loading.
                time.sleep(0.25)
            else:
                raise RuntimeError(f"llama.cpp exited while loading the GGUF (exit {server.returncode}). See the local worker log.")
            send(phase="Ready", resources={"device": device})
            for line in sys.stdin:
                request = json.loads(line)
                try:
                    result = complete(request["body"], send)
                    send(phase="Running", resources={"device": device})
                    send(id=request["id"], result=result)
                except Exception as error:
                    send(id=request["id"], error=f"GGUF inference failed: {error}")
                    break
        finally:
            server.kill()
