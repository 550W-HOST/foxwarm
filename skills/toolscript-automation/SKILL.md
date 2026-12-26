---
name: toolscript-automation
description: Use ToolScript when you want one script to orchestrate multiple tool calls, capture structured results, and optionally pause for agent input.
---

# ToolScript automation

ToolScript runs a constrained Python-like script that drives Foxwarm tools. Use it for a verified, repeatable tool flow with local branching or data handling. Use the normal agent tool loop for unfamiliar or exploratory work.

## Quick start

Read and adapt:

- `examples/automation_basic.py`
- `examples/README.md`

Write ordinary top-level code. The `args` input is available throughout the script:

```python
path = args.get("path", "README.md")

doc = call_tool("read", {"filePath": path})
print(doc["content"][:200])

label = ask_agent("Reply with a short label")
return {"label": label, "excerpt": doc["content"][:200]}
```

Run the bundled example with `ctl skill run toolscript-automation --script examples/automation_basic.py`.

Or run a small inline script with the `code` argument. The default mode is `foreground`.

A skill listed with a `<run>` element ships its own entry script: `ctl skill run <name> --args @args` starts it as an ordinary run, so the results, pauses and modes below apply to it unchanged.

## Recommended workflow

1. Discover and test the required tools in the normal agent loop.
2. Confirm their input arguments and return values.
3. Write one self-contained script using top-level code and an explicit result.
4. Run it with `run_script(...)`.
5. Inspect `status`, `result`, `error`, and any waiting fields.
6. Resume agent-input or timeout waits with `continue_script(...)`.

## Script contract

- Top-level source runs directly in Monty. Use `args` as input and `return` to select the result; native final-expression behavior is also available.
- Existing files defining `def main(args):` are called automatically after the source loads. Waiting runs continue from their stored snapshot, without reparsing or rewriting the source.
- Keep the script self-contained. Imports of neighboring `.py` files are unavailable.
- `print(...)` writes to the run's captured stdout; it does not emit a normal outer-session message.
- Host-call failures enter the script as runtime exceptions, including a tool call that completes with an error (an unmatched `edit`, a `write` onto an existing file). The exception message is the tool's error text. Catch `Exception` when a failure is recoverable.

```python
def read_optional(path):
    try:
        return call_tool("read", {"filePath": path})
    except Exception as error:
        print(f"read failed: {error}")
        return None


content = read_optional(args["path"])
return {"content": content}
```

## Python subset

ToolScript uses Monty rather than CPython. Use ordinary expressions, functions, loops, branching, f-strings, `%` formatting, `str.format()` and `format()`, comprehensions, generator expressions, lambdas, `try`/`except`, simple classes, function decorators, `match`, and synchronous `with` statements. Generator expressions currently materialize as lists rather than lazy generators.

Module support is deliberately limited:

- `json`, `re`, `math`, `datetime`, `unicodedata`, `itertools`, `functools`, `hashlib`, `base64`, `copy`, `decimal`, `bisect`, and `csv` support common pure operations. `dataclasses` provides the `@dataclass` decorator only. `collections` is partial.
- `random`, `time`, and `datetime` read the real clock and OS entropy. `time.sleep()` and `asyncio.sleep()` wait for real and count against the slice's time budget.
- `pathlib` supports lexical path manipulation, but it does not grant host filesystem access.
- Type annotations parse, but runtime `typing` objects are only partially supported.
- `asyncio`, `os`, and `sys` are partial. Operations that ask the host for files or the environment are rejected, `os.getcwd()` reports the sandbox root `/`, and process functions such as `os.getpid()`, `os.system()`, and `sys.exit()` do not exist.
- `shlex`, `subprocess`, `io`, `string`, `heapq`, `operator`, `struct`, `urllib`, and local or third-party modules are unavailable.
- Classes cannot inherit or use metaclasses, and methods cannot be decorated, so `@property`, `@staticmethod`, and `@classmethod` are unavailable. Common dunder methods such as `__eq__`, `__repr__`, `__iter__`, and `__getitem__` work, but `__lt__`, `__len__`, `__bool__`, and `__getattr__` are ignored.
- `yield`, `del`, async iteration, and async context managers are unavailable.

A script's return value must be JSON-compatible. Convert class instances, dataclasses, and other objects to dicts, lists, strings, or numbers before returning them.

Use `call_tool("read", ...)`, `call_tool("write", ...)`, or `call_tool("exec", ...)` for permitted host filesystem and process work. Normal session, Node, and tool authorization apply.

## Script APIs

### `previous_call(reference)`

To fix a large failed call without copying its arguments, use the reference in the error result:

```python
c = previous_call('retry_0123456789ab')
c['args']['oldText'] = c['args']['oldText'].replace('teh', 'the')
return call_tool(c)
```

Each lookup returns a fresh `{'name': ..., 'args': ...}`. You can also pass a recent tool call ID (the latest match wins). Check for partial effects before retrying. `call_tool` uses current permissions, Node and working directory. The script sees private placeholders. When you retry with the original tool, the host restores them before checking permissions and running the call. An expired reference or a secret marker that cannot be restored stops the retry. `secretEnv` contains secret names only.

The live Session keeps up to 64 direct calls from completed batches (2 MiB total), including successes. Compaction does not clear them. Restarting or unloading the Session clears them; archived history cannot supply missing calls. Nested calls have no references. Timer, webhook and granted runs cannot use this function.

### `call_tool(...)`

Use one bridge for builtin, MCP, and node tools. Pass the tool as a string: a builtin or declared tool name, or a tool ID from `ctl tool search` for MCP and Node tools:

```python
content = call_tool("read", {"filePath": args["path"]})

repos = call_tool("mcp:github/search_repos", {"query": "foxwarm"})

screenshot = call_tool("node:<node-id>/android_screenshot", {"inline": True})

return {"content": content, "repos": repos, "screenshot": screenshot}
```

Environment capabilities such as `read`, `write`, `edit` and `exec` called by name run on the session's current node. A Node tool ID always names its node, as `ctl tool search` returns it.

When the parts are computed, pass a descriptor instead; omitting `nodeId` targets the session's current node:

```python
screenshot = call_tool({
    "source": "node",
    "nodeId": args["nodeId"],
    "name": "android_screenshot",
    "args": {"inline": True},
})
```

`ctl(command, values=None)` runs a `ctl` command and returns the native result of the tool it names; an invalid command raises an exception with its usage. It is the same call as `call_tool("ctl", {"command": command, "values": values})`, with the same authorization, approvals and Node placement as the tool the command runs. Call a tool ID from `ctl tool search` with `call_tool(tool_id, args)`, not `ctl("tool call ...")`.

```python
ctl("memory edit MEMORY.md --old-text @old --new-text @new", {"old": old, "new": new})
```

ToolScript returns the concrete tool's direct result, normalized to Python-native strings, lists, dictionaries, and scalar values. It does not wrap every result in one common envelope.

Common shapes:

| Call | Return value |
| --- | --- |
| `read` on a text file | dictionary with `output`, exact selected `content` when available, `truncated`, source path and byte/range metadata |
| `read` on a directory | string containing a formatted directory listing |
| `read` on an image | dictionary with image metadata and inline data |
| `exec` | dictionary with `output`, captured `content` when available, `truncated`, `status`, completion `exitCode`, `execId` and log metadata |
| `write` / `edit` | dictionary with the success text in `output`; failure raises an exception |
| `edit` with `apply_patch` | dictionary whose `output` summarizes the changed files |
| `ctl` with `tool search` | dictionary with `tools` rows (`toolId`, `kind`, `summary`, `description`; `command` and `usage` for commands; `inputSchema` unless `--no-schema`) and actual warnings when present |
| `ctl` with another command | the native value of the tool the command runs |
| `request_model_without_context` | dictionary containing `text` and `parts` (text and stored-image references), plus `sources` (`url`, optional `title`) when available |
| `request_model` | dictionary containing `text`, `toolCalls`, `message`, `usage` and `model` |

Use `ctl tool search` in the normal agent loop before scripting an unfamiliar tool. Tool discovery describes inputs; it does not guarantee a uniform output schema.

When discovery belongs inside a script, use the structured descriptors:

```python
catalog = ctl("tool search --source mcp --limit 5 @query", {"query": args["query"]})
return [{"toolId": tool["toolId"], "summary": tool["summary"]} for tool in catalog["tools"]]
```

### Script-only text data

Nested `read` and `exec` calls opt into data fields automatically, and a nested `tool search` returns its rows instead of the text. Their `output` remains the ordinary readable display; other tools and MCP values keep their native shapes. There is no format argument and no common result envelope. Ordinary agent calls do not add these fields.

For retained text reads and command captures, full `content` is available up to **1,048,576 source bytes (1 MiB), inclusive**, without human-display line, character or token shortening. A small selected file range can fit even when its source is larger. `content` preserves existing UTF-8 decoding and recognized newlines, and excludes metadata footers, empty-output labels and synthetic separators. Empty content is `""`. Above the budget, `content` is omitted and `truncated` is true; use the real source path or log locator when supplied. Running exec content is a captured snapshot so far, not the command's future output. Nonzero exits remain results.

```python
import json

data = call_tool("read", {"filePath": args["path"]})
if data["truncated"]:
    return {"needsRange": True, "filePath": data["filePath"]}
return json.loads(data["content"])
```

Current CLI Nodes advertise programmatic data support. Older peers retain their native results and cannot promise these fields. Primitive file backends use the shared read producer; custom exec backends must supply retained data themselves. Shell HTTP retains only up to 8,192 head/tail bytes: it can supply complete short text, but longer output, binary samples and immediate running responses do not satisfy the 1 MiB full-content guarantee. Do not parse display output to reconstruct missing data.

Discovery uses the existing ranking, visibility, result limit and first-ten schema cap. Available MCP `outputSchema` values are included only when schemas are requested; missing output contracts remain unknown.

Explicitly returned or printed data still passes through the final outer model-output guard. Reduce large data inside the script and return only the selected result.

Nested relative file paths and `exec.cwd` values resolve from the owner session's working directory. They do not resolve from the ToolScript file's directory. Pass explicit paths through `args` when the session working directory is not guaranteed.

Nested calls execute normally and appear as ToolScript activity in the UI and run diagnostics, but they are not appended as separate tool messages or included as diagnostic fields in the default execution response.

### Returning images

Return the image object from `read` directly to show it to the model without another model-invoked read:

```python
return call_tool("read", {"filePath": args["imagePath"]})
```

Supported raster images are recognized from their contents, even without a filename extension. Returning only a path remains ordinary data, not an image. Image promotion uses top-level `inlineData`, `inlineDataItems`, or image-bearing `parts`, not arbitrary nested objects.

For multiple image reads, collect their existing inline payloads in `inlineDataItems`:

```python
images = [call_tool("read", {"filePath": path}) for path in args["imagePaths"]]
return {"inlineDataItems": [image["inlineData"] for image in images]}
```

### Explicit Session notifications

A real script host call may use `send_to_session` to queue a message to its own canonical Session, as well as other permitted Sessions. This exception belongs to actual run/continue execution; direct model/tool self-send remains rejected. Existing generic/target permissions and configured handoff recall/confirmation fields still apply. Self-notifications identify script provenance without a reply route back to the same Session. Use `currentSessionTurnAction: "continue"` (or omit it) for notifications rather than assuming a nested send changes the calling turn.

To run periodic checks without first asking a model, load `timer-automation` and create an `action: "toolscript"` timer. Scheduled invocations keep ordinary explicit tools and model requests, but have no calling model turn: a terminal nested `wait` cannot arm the owner's Session wait, and returned send/task controls are not consumed as caller-turn actions. Source files are reauthorized and reread each tick; failures/pauses remain run diagnostics unless the script explicitly notifies a Session.

### Collect child replies

Call `listen()` before `create_child_session` to receive replies from the children you create, including those created by nested scripts on this call stack. Use `receive()` to collect them. Only the outer script can call them, and only in a background run you start; timers, webhooks and granted runs cannot.

`receive(timeoutSecs=3600)` returns the next child-to-parent message, Task notification or stop event, or `None` on timeout. Use zero to check without waiting. With no children and no messages it raises an error. Each event has `id`, `sourceSessionId`, `type` (`message`, `task`, `stopped`), `event`, `taskId`, `status`, `text` and `time` (Unix milliseconds). A child's question is a message: answer with `send_to_session`, or call `ask_agent` for help.

This example expects one final message per child; it reuses each Node once its child has reported:

```python
listen()
jobs, free = list(args['jobs']), list(args['nodes'])
busy, saved = {}, []
while jobs or busy:
    while jobs and free:
        job, node = jobs.pop(), free.pop()
        child = call_tool('create_child_session', {'suffix': job, 'node': node, 'message': args['instructions'][job]})
        busy[child['sessionId']] = [job, node]
    m = receive()
    if m is None:
        ask_agent('Still waiting for ' + str(list(busy)))
        continue
    if m['sourceSessionId'] not in busy or m['event'] == 'idle': continue
    job, node = busy.pop(m['sourceSessionId'])
    call_tool('write', {'filePath': job + '.txt', 'content': m['text']})
    call_tool('run_script', {'filePath': args['release'], 'args': {'node': node}})
    free.append(node)
    saved.append([job, m['event']])
return saved
```

`idle` means the child ended its turn without reporting; it may still report later. `idle` may never come while the child still has a timer or a long-running command, so keep a receive timeout. If you assign a Task to each child, treat its `completed` event as final instead. If children may ask questions first, check `m['type']` and `m['event']` before treating a message as final.

While it waits, `run_script` returns `running` with the run ID. End your turn or wait on that ID; the script resumes by itself. On a normal restart it can resume a receive or sleep, or continue after a host call that finishes within about five seconds. An interrupted nested script or a longer call ends the run. The run record lists every message under `received`. When the run ends, unread messages go to you as usual. If Main stops abruptly while the script is working, the run fails and the message it was handling is delivered to you again, so its effects may already have happened.

### Ending the caller turn with `wait`

A nested `call_tool("wait", ...)` pauses the calling Session only if it remains the last host call when the script completes normally. Finish other tool calls first. Computation, `print` and an ordinary `return` may follow; another host call, including a nested script or a failed call, invalidates the pending wait. Return the data you want to keep, not a special control object: lookalike dictionaries are ordinary result data.

For example, return an image while waiting for a command that is still running in the background:

```python
image = call_tool("read", {"filePath": args["imagePath"]})
job = call_tool("exec", {"command": args["command"], "timeout": 1})
if job["status"] == "running":
    call_tool("wait", {"waitExecIds": [job["execId"]]})
return image
```

Use the real `execId` returned by an owned background exec, or another supported wait source. The usual wait validation and fallback rules apply. A failed script or a script paused at `ask_agent` or a safe timeout checkpoint does not arm a caller wait. Continue paused scripts normally; a timeout checkpoint preserves an outstanding final-wait intent, but it takes effect only if the continuation completes normally without a later host call. Agent-input pauses invalidate preceding waits.

### `ask_agent(...)`

`ask_agent(question)` pauses the run and returns control to the owning agent:

```python
answer = ask_agent("Continue? Reply yes or no.")
return {"answer": answer}
```

The run returns:

- `status: "waiting"`
- `waitingReason: "agent"`
- `continuationId`
- `question`

Resume it with the same `runId` and `continuationId`:

```text
continue_script({runId: "...", continuationId: "...", input: "yes"})
```

`continue_script.input` is a string. For structured input, pass JSON text and parse it with `json.loads(...)` inside the script.

### `request_model_without_context(...)`

This performs one model request without the owner's conversation history or Foxwarm tools. The model can use its configured native tools, including web search:

```python
summary = request_model_without_context(
    "Summarize this in one sentence: " + args["text"]
)
return summary
```

Pass `model="provider/model"` to select a model. If omitted, the owner session's selected model is used.

Pass `web_search=True` to require native web search. With no explicit `model`, this uses the `web-search` key if configured, otherwise the Session model. The request uses the selected model’s default effort and fails before sending if it lacks a native search tool.

The result contains `text` and `parts`. When the model cites web pages, the optional `sources` list contains their URLs and available titles. Image parts reference stored bytes rather than containing base64. Reasoning, tool calls, and provider metadata are not included. To return images to the calling session, return the result object, or an object containing its `parts`:

```python
result = request_model_without_context(args["prompt"])
return result
```

Returned images become tool-result images that the session can display and access with the image tools. Reading only `result["text"]` does not return the images.

### `request_model(...)`

This performs one model request with a system prompt, messages and tool declarations that the script supplies. The owner session's conversation history isn't included. Tools aren't executed: the result returns the model's tool calls, and the script decides what to do with them.

```python
result = request_model(
    [{"role": "user", "parts": [{"text": args["question"]}]}],
    system="Answer questions about the repository. Call read_file to see a file.",
    tools=[{
        "name": "read_file",
        "description": "Read a repository file.",
        "parameters": {
            "type": "object",
            "properties": {"path": {"type": "string"}},
            "required": ["path"],
        },
    }],
    model="provider/model",
)
```

- `messages` is a list in Foxwarm's message format. `role` is `user`, `model` or `tool`. `parts` holds `{"text": ...}`; in a `model` message, `{"functionCall": {"id": ..., "name": ..., "args": {...}}}`; in a `tool` message, `{"functionResponse": {"tool_use_id": ..., "name": ..., "response": {...}}}`.
- `system` is the system prompt. Without it, the request has none.
- `tools` lists declarations with `name`, `description` and a JSON Schema `parameters`. Without it, the model has no tools.
- `model` selects a configured model; without it, the owner session's model is used. `effort` selects an effort level; without it, the model's default applies.

The result contains:

- `text`: the response text;
- `toolCalls`: the model's tool calls, each with `id`, `name` and `args`;
- `message`: the complete model message, including reasoning;
- `usage`: `inputTokens`, `cachedTokens`, `outputTokens`, and `cost` when the model has pricing;
- `model`: the model that answered.

To continue the exchange, append `message` and then a `tool` message with a result for each call. Requests that extend the same messages with the same system prompt, tools and model can reuse the provider's prompt cache. Reasoning in a model message is sent back only to the model that wrote it; other models receive the message without it.

```python
messages = [{"role": "user", "parts": [{"text": args["task"]}]}]
for step in range(8):
    result = request_model(messages, system=args["system"], tools=args["tools"], model="provider/model")
    messages.append(result["message"])
    if not result["toolCalls"]:
        return result["text"]
    messages.append({"role": "tool", "parts": [
        {"functionResponse": {
            "tool_use_id": call["id"],
            "name": call["name"],
            "response": {"output": run_tool(call)},
        }}
        for call in result["toolCalls"]
    ]})
return "step limit reached"
```

Here `run_tool` stands for the script's own handling, for example a `call_tool("read", ...)` limited to the paths the script allows.

## Run lifecycle

### Foreground and background

Foreground mode (the default) runs a slice inside the call and pauses at its time budget, described below.

`mode:"background"` waits like `exec`: the call waits up to `timeoutSecs` (default 15, at most 60). A run that finishes or pauses within that time returns its ordinary result. Otherwise the call returns `status: "running"` with the `runId`, and the run continues on its own without a time budget. Its outcome arrives later as a `background-script-finished` event, or `background-script-waiting` when it pauses at `ask_agent(...)`. Stop or Run queued ends only the call's wait.

Follow-up tool calls after `status: "running"`:

- `wait({"waitExecIds": [runId]})` to end the turn until the event arrives; the event also wakes an idle Session.
- `get_toolscript_run({"runId": runId})` for the full output and result.
- `cancel_toolscript_run({"runId": runId})` to stop a detached run.

Background mode detaches only when a model turn calls `run_script` or `continue_script` itself. Timer and webhook scripts, scripts started from another script, and `start_toolscript_run` keep the foreground slice contract. Agent-input pauses require `continue_script(...)` in either mode.

### Safe-checkpoint timeout

Each foreground `run_script` or `continue_script` slice has a 30-second timeout budget unless `timeoutSecs` is provided. Foxwarm checks this budget at host-call boundaries:

- an in-progress tool or model call is not interrupted when the budget expires;
- after that host call returns, the run pauses with `waitingReason: "timeout"`;
- the execution response includes `waitingReason: "timeout"` and a new `continuationId`;
- `continue_script(...)` resumes from the saved snapshot rather than restarting the script.

A long host call can therefore take longer than `timeoutSecs` before the timeout wait is reported.

A sleep is checked against the same budget. A sleep that would outlast it waits until the budget ends and pauses there with `waitingReason: "timeout"`; `continue_script(...)` then waits only for the rest of the sleep. Stop or Run queued interrupts a sleep with a `RuntimeError` in the script, and `cancel_toolscript_run` cancels a sleeping run.

### Run management

Run management uses the `ctl script` commands:

- `ctl script list` (`list_toolscript_runs`): one summary row per run with `runId`, `status`, `mode`, `scriptPath`, `createdAt` and, once finished, `completedAt`
- `ctl script get <run-id>` (`get_toolscript_run`): the run's full record, including a waiting run's `continuationId`
- `ctl script cancel <run-id>` (`cancel_toolscript_run`)

A run can be inspected or resumed only by its owner session. Finished run records are kept for 30 days.

## Execution results and diagnostics

`run_script` and `continue_script` return:

- `status` and `runId`;
- `result` when the script completes, preserving false, zero, null, and empty values;
- `stdout` only when that slice produced output;
- `error` on failure, with the useful traceback and any partial stdout;
- actionable waiting fields when paused.

Agent-input waits return `waitingReason: "agent"`, `continuationId`, and `question`. Timeout waits return `waitingReason: "timeout"` and `continuationId`. Use `continue_script` for these waits.

The execution response does not include internal paths, owner/VM details, timestamps, or tool-activity diagnostics. Nested-call activity remains available in the UI, including after reloading history. Fields inside the script's own `result` are preserved.

Use `get_toolscript_run` for full diagnostics:

| Diagnostic field | Scope |
| --- | --- |
| `stdout` | cumulative across all slices |
| `executedTools` | cumulative tool names across the run |
| `subCalls` | latest execution slice |
| `hostCallCount` | latest execution slice |
| `lastHostCall` | most recent host call |
| `result` | completed script result |

`continue_script` returns only newly produced stdout, omitting it when empty. Persisted records retain cumulative output and diagnostic context.

Statuses are `completed`, `waiting`, `failed`, and `cancelled`.

## Limits and safety

Default VM limits include:

- 64 MB memory
- recursion depth 200
- a Monty execution-duration limit initialized from the run's timeout budget and retained in snapshots; time spent sleeping does not count toward it
- a 30-second Foxwarm safe-checkpoint budget per run/continue slice unless `timeoutSecs` is provided

Monty does not expose an allocation-count limit. Memory, recursion, and execution-duration limits remain enforced in its isolated worker process.

ToolScript can repeat side effects quickly. Review paths, commands, write targets, node selection, and retry behavior before running a script. Use ordinary tool calls for a single operation or exploratory work; use a short script when known calls depend on each other, including task creation followed by child creation.

ToolScript does not provide a direct `ask_user(...)` API. Use `ask_agent(...)` and let the owning agent decide how to interact with the user.
