import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

test("GGUF retries a token-limited empty reply once without replaying CAD edits", () => {
  const result = spawnSync("python3", ["-B", "-c", `
import copy, sys
from unittest.mock import patch
sys.path.insert(0, "local-model")
import gguf_runtime as gguf

body = {"messages": [{"role": "user", "content": "make a solid"},
        {"role": "assistant", "tool_calls": [{"id": "created", "function": {"name": "cad", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "created", "content": "solid exists"}], "tools": [{"type": "function"}]}
original = copy.deepcopy(body)
blank = {"choices": [{"finish_reason": "length", "message": {"content": "", "reasoning_content": "private"}}]}
answer = {"choices": [{"finish_reason": "stop", "message": {"content": "Created one solid."}}]}
with patch.object(gguf, "post", side_effect=[{"input_tokens": 430}, blank, {"input_tokens": 430}, answer]) as post:
    events = []
    assert gguf.complete(body, lambda **e: events.append(e)) == answer
    assert len(events) == 1 and "empty" in events[0]["message"]
    retry = post.call_args.args[1]
    assert retry["max_tokens"] == 2048 and retry["messages"][1:] == original["messages"][1:]
    assert body == original and "private" not in str(retry)

with patch.object(gguf, "post", side_effect=[blank, {"input_tokens": 430}, blank]) as post:
    try:
        gguf.complete({"messages": body["messages"][:1], "max_tokens": 96}, lambda **e: None)
    except ValueError as error:
        assert "output limit" in str(error)
    else:
        raise AssertionError("empty reply accepted as success")
    assert post.call_count == 3 and post.call_args.args[1]["max_tokens"] == 96
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test("GGUF compacts context overflow, preserving instructions and complete tool exchanges", () => {
  const result = spawnSync("python3", ["-B", "-c", `
import copy, io, json, sys
from unittest.mock import patch
from urllib.error import HTTPError
sys.path.insert(0, "local-model")
import gguf_runtime as gguf

def error(status, detail):
    return HTTPError("http://localhost", status, "error", {}, io.BytesIO(json.dumps({"error": detail}).encode()))

overflow = {"type": "exceed_context_size_error", "message": "too long", "n_prompt_tokens": 8267, "n_ctx": 8192}
def call(id, code):
    return {"id": id, "type": "function", "function": {"name": "cad", "arguments": json.dumps({"code": code})}}
def reply(id, text):
    return {"role": "tool", "tool_call_id": id, "content": text}

messages = [{"role": "system", "content": "constraints"}, {"role": "user", "content": "task"},
            {"role": "assistant", "tool_calls": [call("a", "x" * 6000), call("b", "pass")], "reasoning_content": "old reasoning"},
            reply("b", "success"), reply("a", "start" + "x" * 5000 + "end"),
            {"role": "assistant", "tool_calls": [call("c", "inspect()")]}, reply("c", "last result")]
body = {"model": "test", "messages": messages, "tools": [{"type": "function"}], "reasoning_effort": "low"}
original = copy.deepcopy(body)
events = []
paths = []

def respond(req):
    payload = json.loads(req.data)
    paths.append(req.full_url.removeprefix(gguf.BASE))
    if len(paths) == 1:
        assert payload["messages"] == messages
        return io.BytesIO(b'{"input_tokens":8267}')
    compact = payload["messages"]
    assert compact[:2] == messages[:2] and compact[-2:] == messages[-2:]
    assert len(compact) == 5 and "omitted" in compact[2]["content"]
    assert payload["max_tokens"] == 1024 and payload["tools"] == body["tools"] and payload["reasoning_effort"] == "low"
    return io.BytesIO(json.dumps({"input_tokens": 6500} if len(paths) == 2 else {"id": "result"}).encode())

with patch.object(gguf, "urlopen", side_effect=respond):
    assert gguf.complete(body, lambda **event: events.append(event)) == {"id": "result"}
assert paths == [gguf.CHAT + "/input_tokens", gguf.CHAT + "/input_tokens", gguf.CHAT]
assert original == body and len(events) == 1

# Preparation cannot discard a user prompt, split a pending tool group, or retry other failures.
for history in ([messages[1]], [*messages[:3], messages[3]]):
    response = io.BytesIO(b'{"input_tokens":8267}') if history[-1]["role"] == "tool" else error(400, overflow)
    with patch.object(gguf, "urlopen", side_effect=[response]) as fetch:
        try:
            gguf.complete({"messages": history}, lambda **event: None)
        except ValueError as exc:
            assert "Shorten the node input" in str(exc)
        else:
            raise AssertionError("unexpected retry")
        assert fetch.call_count == 1

# If the retry itself fails, the worker returns that failure without another generation.
with patch.object(gguf, "urlopen", side_effect=[
        io.BytesIO(b'{"input_tokens":6000}'), error(400, overflow), io.BytesIO(b'{"input_tokens":6500}'), error(400, overflow)]) as fetch:
    try:
        gguf.complete(body, lambda **event: None)
    except gguf.ContextOverflow:
        pass
    else:
        raise AssertionError("expected the retry to stop")
    assert fetch.call_count == 4

for status, detail in [(400, {"type": "invalid_request_error"}), (500, {"message": "Failed to parse tool call arguments"})]:
    with patch.object(gguf, "urlopen", side_effect=error(status, detail)) as fetch:
        try:
            gguf.complete({"messages": [messages[1]]}, lambda **event: None)
        except RuntimeError as exc:
            assert f"HTTP {status}" in str(exc)
        else:
            raise AssertionError("unexpected success")
        assert fetch.call_count == 1
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test("GGUF regenerates malformed tool arguments once using only committed history", () => {
  const result = spawnSync("python3", ["-B", "-c", `
import copy, io, json, sys
from unittest.mock import patch
from urllib.error import HTTPError
sys.path.insert(0, "local-model")
import gguf_runtime as gguf

def failure(status, detail):
    return HTTPError("http://localhost", status, "error", {}, io.BytesIO(json.dumps({"error": detail}).encode()))

def malformed():
    return failure(500, {"code": 500, "type": "server_error",
                         "message": "Failed to parse tool call arguments as JSON: missing closing quote " + "partial-script" * 400})

tools = [{"type": "function", "function": {"name": "cad", "parameters": {"type": "object"}}}]
body = {"model": "local", "messages": [{"role": "system", "content": "constraints"},
        {"role": "user", "content": [{"type": "text", "text": "task"}]},
        {"role": "assistant", "tool_calls": [{"id": "old", "type": "function", "function": {"name": "cad", "arguments": "{}"}}]},
        {"role": "tool", "tool_call_id": "old", "content": "prior result"}], "tools": tools}
answer = {"choices": [{"message": {"tool_calls": [{"id": "new", "type": "function", "function": {"name": "cad", "arguments": "{}"}}]}}]}

for explicit, tokens, expected in [(None, 5000, 2048), (96, 5000, 96), (None, 7800, 391)]:
    request = copy.deepcopy(body)
    if explicit is not None:
        request["max_tokens"] = explicit
    original = copy.deepcopy(request)
    events, paths = [], []
    def respond(req):
        payload = json.loads(req.data)
        paths.append(req.full_url.removeprefix(gguf.BASE))
        if len(paths) == 1:
            return io.BytesIO(b'{"input_tokens":430}')
        if len(paths) == 2:
            raise malformed()
        assert payload["messages"][0] == body["messages"][0]
        assert payload["messages"][1]["content"][-1]["text"] == gguf.TOOL_RETRY_HINT
        assert payload["messages"][2:] == body["messages"][2:]
        assert payload["tools"] == tools
        assert "partial-script" not in json.dumps(payload)
        if paths[-1].endswith("/input_tokens"):
            return io.BytesIO(json.dumps({"input_tokens": tokens}).encode())
        assert payload["max_tokens"] == expected
        return io.BytesIO(json.dumps(answer).encode())
    with patch.object(gguf, "urlopen", side_effect=respond):
        assert gguf.complete(request, lambda **event: events.append(event)) == answer
    assert paths == [gguf.CHAT + "/input_tokens", gguf.CHAT, gguf.CHAT + "/input_tokens", gguf.CHAT]
    assert original == request and [e["phase"] for e in events] == ["Retrying"]

# llama.cpp also returns 200 with a partial tool_calls batch. Neither call is released.
for reason, raw in [("length", '{"code":"partial-script'), ("tool_calls", '{"code":"partial-script'),
                    ("tool_calls", '{"size":NaN}'), ("tool_calls", '[]')]:
    broken = {"choices": [{"finish_reason": reason, "message": {"tool_calls": [
        answer["choices"][0]["message"]["tool_calls"][0],
        {"id": "broken", "function": {"name": "cad", "arguments": raw}}]}}]}
    with patch.object(gguf, "urlopen", side_effect=[io.BytesIO(b'{"input_tokens":430}'), io.BytesIO(json.dumps(broken).encode()),
            io.BytesIO(b'{"input_tokens":300}'), io.BytesIO(json.dumps(answer).encode())]) as fetch:
        assert gguf.complete(body, lambda **event: None) == answer
        assert fetch.call_count == 4
        retry = json.loads(fetch.call_args.args[0].data)
        assert "broken" not in json.dumps(retry["messages"]) and "partial-script" not in json.dumps(retry["messages"])

with patch.object(gguf, "urlopen", side_effect=[io.BytesIO(b'{"input_tokens":430}'), malformed(), io.BytesIO(b'{"input_tokens":400}'), malformed()]) as fetch:
    try:
        gguf.complete(body, lambda **event: None)
    except ValueError as exc:
        assert "never dispatched" in str(exc)
    else:
        raise AssertionError("regenerated twice")
    assert fetch.call_count == 4

# A saved worker transcript can itself trigger the 500 while llama.cpp renders it.
legacy = copy.deepcopy(body)
broken = {"id": "rejected", "type": "function", "function": {"name": "cad", "arguments": '{"code":"half'}}
legacy["messages"][2]["tool_calls"].append(broken)
legacy["messages"].append({"role": "tool", "tool_call_id": "rejected", "content": '{"error":"arguments were not valid JSON"}'})
with patch.object(gguf, "urlopen", side_effect=[io.BytesIO(b'{"input_tokens":430}'), malformed(), io.BytesIO(b'{"input_tokens":300}'),
        io.BytesIO(json.dumps(answer).encode())]) as fetch:
    assert gguf.complete(legacy, lambda **e: None) == answer
    retry = json.loads(fetch.call_args.args[0].data)["messages"]
    assert retry[2]["tool_calls"][0] == body["messages"][2]["tool_calls"][0]
    assert retry[2]["tool_calls"][1] == {**broken, "function": {"name": "cad", "arguments": "{}"}}
    assert retry[3:] == legacy["messages"][3:]
    assert legacy["messages"][2]["tool_calls"][1]["function"]["arguments"] == '{"code":"half'

# A prompt overflow followed by malformed output must retry from the compacted history.
large = copy.deepcopy(body)
large["messages"][-1]["content"] = "long result " * 3000
overflow = failure(400, {"type": "exceed_context_size_error", "message": "too long", "n_ctx": 8192, "n_prompt_tokens": 8500})
with patch.object(gguf, "urlopen", side_effect=[
        io.BytesIO(b'{"input_tokens":8500}'), io.BytesIO(b'{"input_tokens":3000}'), malformed(), io.BytesIO(b'{"input_tokens":3050}'),
        io.BytesIO(json.dumps(answer).encode())]) as fetch:
    phases = []
    assert gguf.complete(large, lambda **e: phases.append(e["phase"])) == answer
    assert phases == ["Compacting", "Retrying"] and fetch.call_count == 5
    assert "omitted" in json.loads(fetch.call_args.args[0].data)["messages"][-1]["content"]
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});

test("long GGUF runs fit with bounded token counts and verbatim retained tool calls", () => {
  const result = spawnSync("python3", ["-B", "-c", `
import copy, json, sys
from unittest.mock import patch
sys.path.insert(0, "local-model")
import gguf_runtime as gguf

system = {"role": "system", "content": "original constraints"}
user = {"role": "user", "content": "create geometry"}
followup = {"role": "user", "content": "preserve the bearing"}
messages = [system, user]
for i in range(47):
    if i == 20:
        messages.append(followup)
    args = json.dumps({"code": "print(" + repr("geometry " * 10) + ")"})
    calls = [{"id": f"{i}-{j}", "function": {"name": "cad", "arguments": args}} for j in range(2)]
    messages.append({"role": "assistant", "tool_calls": calls})
    for call in reversed(calls):
        messages.append({"role": "tool", "tool_call_id": call["id"], "content": "reported state " * 80})
body = {"messages": messages, "tools": [{"type": "function"}]}
original = copy.deepcopy(body)
answer = {"choices": [{"message": {"content": "done"}}]}
counts = []
def post(path, payload):
    if path.endswith("/input_tokens"):
        counts.append(len(json.dumps(payload)) // 3)
        return {"input_tokens": counts[-1]}
    assert counts[-1] + payload["max_tokens"] <= gguf.CONTEXT_SIZE
    assert [m for m in payload["messages"] if m["role"] in ("user", "system")] == [system, user, followup]
    groups = list(gguf.completed_exchanges(payload["messages"]))
    assert 0 < len(groups) < 47 and groups[-1][1:] == (messages[-3]["tool_calls"], messages[-2:])
    assert len(groups) * 2 == sum(m["role"] == "tool" for m in payload["messages"])
    assert all(m in messages for _, calls, _ in groups for m in [{"role": "assistant", "tool_calls": calls}])
    return answer
with patch.object(gguf, "post", side_effect=post):
    assert gguf.complete(body, lambda **e: None) == answer
assert body == original and counts[0] > 28852 and len(counts) <= 10

# One oversized call can be omitted even if its arguments alone exceed context.
pending = [{"role": "assistant", "tool_calls": calls}]
huge = {"role": "assistant", "tool_calls": [{"id": "huge", "function": {"name": "cad", "arguments": "x" * 40000}}]}
history = [user, huge, {"role": "tool", "tool_call_id": "huge", "content": "ok"}, *pending]
with patch.object(gguf, "post", return_value={"input_tokens": 500}):
    fit, count = gguf.compact_history({"messages": history, "max_tokens": 1024}, 28852, 8192)
assert count == 500 and fit["messages"][0] == user and fit["messages"][-1:] == pending
assert "omitted" in fit["messages"][1]["content"] and len(fit["messages"]) == 3
`], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
