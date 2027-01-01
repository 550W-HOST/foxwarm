# Behavior: ToolScript and scheduled work

For developers and Agents changing programmatic tool use, script results/continuations, or work scheduled for later. A program can consume tool data without exposing every intermediate value to the model. A script run, its caller's turn, a launched process, and a timer invocation have different lifetimes. [Execution and waiting](./execution-and-waiting.md) owns process receipts and Session turn controls; this page owns how programs and schedules use those operations.

Product atlas journeys that show this behavior: [J17 automation](../units/product-atlas.md#j17-automation).

## Execute a program using authorized tools

**Governing capability and authority constraints; directly selected.** Let a program compose existing tools and consume native values while retaining the caller's normal permissions. The VM, run records and display projection are derived mechanisms; executing code inside ToolScript does not grant direct host filesystem/process authority.

`run_script` executes supplied code or a file-backed program in the constrained ToolScript VM. Its `args`/`argsJson` supplies the program's input. Filesystem, process, and other host effects go through authorized tool calls; loading a skill or running a script does not enable otherwise denied tools.

A file source's Node selects where source is read, not where the VM or every nested operation executes. Nested tools independently resolve their actual Node, cwd, paths, and authorization. Source must come from a proven complete authorized read or complete-transfer fallback, not a shortened display excerpt. A complete programmatic read can be used directly without another transfer. Exact completeness and transport rules remain at [authorized file source](../units/toolscript-source-and-errors.md#d-toolscript-authorized-file-source), with placement at [Nodes and workspaces](./nodes-workspaces-and-permissions.md#selection-routes-operations-not-the-whole-session).

### Run a skill's entry

A skill may declare a runnable entry in its `SKILL.md` frontmatter ([runnable skills](../units/skills.md#runnable-skills)). `ctl skill run <name> --args @args` resolves the skill as `skill load` does, reads its entry through the skill subsystem on the Main server and runs it as an inline `run_script` with the caller's authority: the same result, pauses, background detach, nested-run rules and last-host-call wait. The args are checked against the skill's schema before any run record exists. Only the source disclosure differs from loading the skill and running its code: the entry is read under the `run_skill` rule, not as a `read` on master (user, 2026-11-23); every effect of the entry is still an ordinary authorized call. Entries are single self-contained files (user, 2026-11-23).

### Run a skill as a configured Session

`ctl skill run <name> --grant <id>` requests an installation grant. A permitted requester runs the named execution Agent's local entry in that execution Session's unattended context. Its Node, cwd, authorizations, approvals, and later effects follow that Session. The requester receives the script's explicit question when input is needed and its bounded `return` on success. Run inspection uses the same requester projection. See [skill run grants](../units/tool-authorization.md#skill-run-grants) and [delegated ToolScript](../units/toolscript.md#granted-runs).

### What does the program consume, and what does the model receive?

| Consumer | Observable result |
| --- | --- |
| Nested `call_tool` in the program | Native result values through resolved dispatch. The program can compute with them without parsing a readable model/browser receipt. Native shape is operation-specific, not a universal text envelope. |
| Programmatic discovery | The same readable discovery `output`, plus structured tool descriptors and available warnings. Requested schema detail includes available MCP output contracts in the detailed subset, not an invented schema for every tool. |
| Calling model's outer run/continuation result | Run status and identity, printed output for that invocation, returned business value when present, pause/error information where relevant, and supported promoted images. Discarded nested values do not automatically become individual model-visible results. |
| Run inspection | Persisted run diagnostics and cumulative stdout, including activity that is not copied into the lean execution result. Inspection is not execution or automatic continuation. |

Ordinary model-facing `ctl tool search` returns readable `output`; trusted programmatic calls additionally supply descriptors. The programmatic context is supplied by real execution, not a caller argument that bypasses permission checks. Discovery can show an argument-dependent capability that later fails strict authorization or target validation. Keep those rules at [discoverable versus invocable](./nodes-workspaces-and-permissions.md#discoverable-is-not-necessarily-invocable); formatter/schema budgets stay at [unified discovery](../units/tools-registry.md#d-tools-unified-discovery).

A normal reduction can read a large value, compute a small answer, and return only that answer. Printing publishes text into the outer result; returning publishes the business value. Neither is a claim that the nested operation's side effects succeeded beyond its real receipt. False, zero, null, and empty values remain author data, not absent-result failures. Supported image-bearing returns promote images into the ordinary tool-image lifecycle rather than requiring the model to decode embedded bytes; [image representations](./files-images-and-attachments.md#original-image-provider-input-and-browser-preview-are-not-the-same-object) explain their later use.

The outer result does not automatically publish unprinted intermediate values when a later host invocation fails. Already printed output remains available with the failure, and an already-started exec retains its independent tracking/completion. [Cancellation receipts](./execution-and-waiting.md#cancellation-receipts-must-describe-what-is-known) owns settled nested-exec results and the fence before later host effects. Bounded readable output and preserved success/error classification remain at the [generic result/control boundary](./execution-and-waiting.md#tool-values-presentation-and-turn-controls-have-different-consumers).

## Pause and resume the run

**Background mode waits like exec (user, 2026-11-12).** Foreground mode executes a slice inside `run_script`; at its `timeoutSecs` budget (default 30) the slice pauses at a safe host-call checkpoint, not by cutting off an in-progress tool/model call, or at a sleep that would outlast the budget, and needs `continue_script`. Background mode started by a model turn's own `run_script` call instead waits up to `timeoutSecs` (default 15, at most 60, with a warning above that, as for exec). A run that finishes, fails or pauses within that time returns its ordinary result inline. Otherwise the call returns `status: running` with the run ID and the output printed so far, and the run continues on its own in the owning Session: it has no slice time budget. Stop or Run queued while the call waits ends only the wait; the run and its next nested call continue. `cancel_toolscript_run` cancels a detached run.

When a detached segment ends, the owning Session receives one event, persisted like an exec completion: `background-script-finished` with the run ID, status (completed, failed or cancelled) and a bounded result or error, or `background-script-waiting` with the `ask_agent` question and continuation ID. `get_toolscript_run` returns the full record. The run ID is a `waitExecIds` source while the run is detached and while its event is queued. A `continue_script` of such a run follows the same wait-then-detach contract. Nested calls of a detached run keep the owner's normal authorization, Node placement and approval flow; they no longer belong to the turn that started the run, so they do not show in that tool row, cannot arm or end that turn, and are recorded in the activity index directly. Except for [listening runs](#d-script-child-replies), a detached run survives the end of the caller's turn but not the Main server: shutdown cancels it with a clear error and delivers no event, and after restart a wait on its run ID is dropped, like a copy's. Session deletion cancels it.

Scheduled and webhook slices, scripts started from inside another script, and the compatibility starter `start_toolscript_run` keep the slice contract in either mode. `ask_agent` and foreground timeout checkpoints require `continue_script`. A script pause is not a caller-Session `wait` and does not itself request another model turn.

A granted run can use the requester's ordinary background call path while its execution Session remains unattended. The foreground wait may detach, and the recorded hard deadline continues to apply, including during an input pause. The same requester may answer with `continue_script` after a fresh grant admission check. The deadline ends the delegated invocation without making a timeout continuation.

A pause receipt identifies the run and continuation, with its question or timeout reason. Continuation resumes saved VM state under the owning Session, not current file source or a fresh replay of earlier effects. Editing the source after a pause therefore does not change that saved program. Compatible restart snapshots can continue; incompatible snapshots fail clearly rather than pretending to rerun the source.

Printed output in a continuation response is the new output from that continuation, not every earlier print repeated. Inspection retains cumulative stdout. A failed slice can expose partial output and a real traceback without a normal return value; that failure does not undo effects already performed. [ToolScript runtime](../units/toolscript.md) owns run/snapshot formats and [scripting](../modules/dotnet-toolscript.md) owns the managed-event exception.

Runs and snapshots are owner-Session scoped. Completing a script does not grant another Session permission to resume it. Newly executed calls retain current authorization, Node placement and path checks; possession of an old continuation is not a stored grant for future effects.

### D-script-child-replies

**User decision (2026-12-25).** A script collecting parallel work can receive its own children's replies and resume after a Main server restart. It cannot subscribe to existing Sessions. The children remain ordinary Sessions; their parent and users can still talk to them.

Call `listen()` in a model-started, top-level background script before creating children. Only direct children created from then on by that run, including synchronous nested calls on its stack, are bound. Independent continuations do not inherit the caller's old scope. The two functions reject nested, foreground, scheduled, webhook and granted invocations. Child-to-parent messages and Session-originated Task notices go to the script; user input, user-originated Task notices and other senders take their usual paths. A child's question is a message. Use `send_to_session` to answer it or `ask_agent` for help.

`receive(timeoutSecs=3600)` returns one event in queue order or `None` at the deadline. Zero checks immediately. An empty queue with no bound children raises an error. The caller sees `running` and can wait on the run ID. A receive checkpoint needs no model continuation. The run record's `received` list shows acknowledged messages, while the parent model normally sees only the script outcome. On failure, cancellation, incompatible snapshots or completion, unacknowledged replies revert to ordinary delivery. A tool's effects may have happened before a failure returns its message to the parent. See [checkpoint ordering](../units/toolscript-receive.md).

## End the caller's turn deliberately

A run returning normally is not a final assistant answer and does not by itself put its caller into a Session wait. The terminal-wait contract established on 2026-10-19 keeps ordinary `call_tool("wait", ...)`: it affects the caller only when it remains the last host invocation and the outer explicit `run_script`/`continue_script` completes normally:

```python
result = call_tool("exec", {"command": args["command"], "timeout": 1})
if result.get("status") == "running":
    call_tool("wait", {"waitExecIds": [result["execId"]]})
return result
```

The exec's script-facing result supplies real structured status/identity; this example does not parse a human-readable receipt. The wait is deferred until normal outer completion, leaving the script's business return value independent. No special `finish` object or dictionary with control-looking keys is recognized.

| What follows a nested wait | Does the caller enter that wait? |
| --- | --- |
| Pure computation, `print`, ordinary return | Yes, on normal outer completion after current validation/authorization. |
| Another host invocation, including a failed tool, nested script, model call, or `ask_agent` | No; the later invocation invalidates the earlier intent. A later actual wait may establish a new one. |
| Script error or pause | No wait is armed on that outcome. |
| Safe timeout checkpoint followed by continuation | The dedicated saved intent can survive, but only normal completion with no later host invocation commits it. |
| A returned/stored object that merely resembles a wait receipt | No; script data is never scanned for control. |

The last-host-call rule exists so the caller cannot enter wait while the script still has later host work to perform. Nested scripts share this boundary: an inner completion cannot arm a caller wait while its parent can still call tools. A wake resumes the Session's ordinary turn; it does not resume execution after the script's completed return. Actual script checkpoints resume saved VM state through `continue_script` instead.

Wait source validation, sibling-error cleanup, fallback timing and ordinary incoming wakes remain at [explicit Session wait](./execution-and-waiting.md#explicit-wait-ends-an-otherwise-finished-turn). A normally completed explicit script forwards its trusted terminal effects to that same outer batch settlement; outer sibling errors suppress them without interpreting already handled nested results as new framework errors. Script return values and stdout do not establish trusted control authority.

## Schedule a message or execute a quiet script

**Selected capability distinction; quiet owner-bound script timers were directly requested.** Reuse ordinary authorized ToolScript without waking a model or appending conversation when only script work is needed. Scheduler records and restart rules implement that purpose; timer delivery is not evidence of a completed model turn.

Timer tools are discoverable rather than injected into every default tool schema. Registration creates a persisted schedule, not proof that the later action ran. The target defaults to the calling Session; timer access is still authorized. Scheduling for a new Session and scheduling a script for the current owner are different actions:

| Scheduled action | Work and settings at firing | Model/history consequence |
| --- | --- | --- |
| Message to an existing Session | Enqueues the stored message as source-labelled timer input. | Ordinary input can wake idle work or join busy work at supported safe points. Receipt is not proof the model consumed it or answered. |
| Message to a new Session | Allocates a fresh Session under the recorded target Agent, using captured prospective model/raw effort/Node settings. The inherited model/effort pair is revalidated against current model capability at fire time. | The message enters that new Session's queue, not the owner's conversation. Creation alone and message consumption remain different events. |
| Owner-bound ToolScript | Runs one slice through the actual owner's authorized ToolScript path. It resolves current owner routing, rereads file-backed source, and rechecks starter/source/host permissions. | No automatic history append, model request, error notification, or caller-turn wait. The script chooses whether to send a notification or perform another effect. |

Creating or updating a model-tool timer whose effective result creates a new Session also checks generic `create_session` policy under the actual caller, independently of the timer owner's Agent. The check uses the final normalized candidate, including targets inherited by message-only updates; clearing new-Session delivery or switching to ToolScript removes this creation requirement. Registration knows the target Agent but not future names/settings. Ordered rules must prove an allow in every effective policy layer; conflicting possible outcomes reject registration with guidance to put decisive target rules before future-parameter conditions. This is an authorization check, not an early tool call or Session creation. Existing timer permissions still apply. No registering-caller identity is stored, and firing or already registered timers do not acquire a new creation-policy recheck. Human timer commands retain their existing separate authority. See [creation-target policy](../units/tool-authorization.md#session-creation-agent-targets).

A creation that policy would only `ask` to approve is rejected at registration, because nobody could approve it when the timer fires. A nested call of an unattended script slice that needs approval waits for an approver like a foreground call, but with a one-hour deadline when the rule sets none; the wait does not count toward the slice's time budget ([approval waits](./execution-and-waiting.md#a-call-can-wait-for-approval)).

ToolScript timers belong to the calling canonical Session; a message target is not permission to configure code for another owner. Supplied script updates replace the complete specification. File source is not read at registration, so editing it changes later invocations; this differs from resuming a previously paused snapshot. Source Node selection still does not relocate nested calls.

Quiet execution exists so recurring checks can notify only when there is something useful to report, without involving a model for every tick. A real script send, one-shot model call, or background exec completion retains that operation's ordinary effects; “quiet timer” does not suppress effects the program explicitly requests. An unattended nested wait has no calling model turn to stop/wait and does not replace the owner's existing Session wait. A failed or paused script remains observable through run inspection and structured logs, not an automatic model error message.

Main-local script execution can run while its owner's model request is in flight without replacing that request's abort controller. Worker execution uses its exact owner's cooperative safe points; one outstanding provider/tool await can delay a tick. Do not infer prompt concurrent execution in every placement merely from the same timer API. [Timer owner routing](../units/tasks-timers.md) retains those mechanics.

### Change a schedule, finish an invocation, or restart

- A one-time message timer is removed after delivery or delivery failure; a one-time script timer is removed after its attempted slice, including failure or pause. Cron timers remain scheduled. Registration or `lastTriggeredAt` is not a business-success guarantee: script time records an attempted invocation, while message time records successful delivery admission.
- Only one slice of the same script timer may be in flight, including owner admission. Overlapping ticks are skipped, not accumulated for replay. Completion, failure, or pause ends that invocation; a paused run needs ordinary manual continuation and is not automatically resumed by a later tick.
- Update preserves omitted timer fields and replaces the supplied schedule/payload as defined by the action. An older in-flight invocation cannot consume an accepted replacement record when it finishes. Delete stops future ticks, not prior tool effects or an already-started process.
- Pause keeps the timer and its schedule but stops it firing; resume continues from the next occurrence without replaying ticks missed while paused. A paused one-time timer whose time has passed fires once on resume. Pausing does not stop a run already in progress. Each recurring timer keeps its last ten results (delivered/failed, or completed/paused/failed/skipped/interrupted for scripts, with the run ID when available); a one-time timer is removed when it fires, so it keeps none. [Timer persistence](../units/tasks-timers.md#d-timers-pause-and-recent-runs) owns the details.
- Restart reloads schedules: an overdue one-shot becomes due, while cron resumes scheduling rather than replaying every missed tick. There is no general exactly-once effect guarantee. [Persistence and recovery](./persistence-and-recovery.md#recoverable-pauses-and-independent-work) owns unknown outcomes and retained run/process evidence.

Exact schedule grammar/time interpretation, normalization, rescheduling failure behavior, wait-timeout timers, and persisted records remain in [timers](../units/tasks-timers.md). Internal Session-wait timeouts are not public script timers or ordinary message-timer subscriptions.

## React to an external event

**User-approved alternative to polling (2026-11-08).** When a source can push (GitHub, Cloudflare, monitoring), an inbound webhook replaces a polling timer: the event arrives once, when it happens. A webhook either queues the payload as untrusted input for its fixed Session, optionally without waking it, or runs a configured owner-bound handler script through the same unattended dispatcher as ToolScript timers, so routine events can be filtered or acted on without a model turn. Handler runs for one webhook are serialized; acceptance means the run is queued, not that it succeeded. A handler call that needs [approval](./execution-and-waiting.md#a-call-can-wait-for-approval) waits like a timer slice's, with the same one-hour default deadline, and its request names the webhook as its origin. Polling timers remain the choice when the source cannot push or Foxwarm is not reachable from it. Contract: [D-host-inbound-webhooks](../units/host-runtime.md#d-host-inbound-webhooks).

## Change and test entry points

- [Unified tool registry](../units/tools-registry.md) owns discovery and ordinary invocation; [Main ToolScript runtime](../units/toolscript.md) owns native nested dispatch, execution projection, saved continuation, source input and nested waits, and lists their tests.
- [Task service and timer scheduler](../units/tasks-timers.md) connects timer registration to message or owner-bound script consumers and lists the scheduling, update and quiet-script tests.
