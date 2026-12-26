# Unit: A fast thread within a Session turn

Files: `dotnet/Foxwarm/Sessions/Turns/FastThreadTurn.cs`, `dotnet/Foxwarm/Sessions/Turns/LocalSessionTurnHost.FastThread.cs`, `dotnet/Foxwarm/Models/SessionChatService.FastThread.cs`

Secondary files: `dotnet/Foxwarm/Sessions/Turns/LocalSessionTurnHost.cs`, `dotnet/Foxwarm/Sessions/Turns/SessionSaveLane.ParallelTools.cs`, `dotnet/Foxwarm/Tools/SessionToolExecutor.cs`, `dotnet/Foxwarm.Tests/Sessions/FastThreadTests.cs`, `dotnet/Foxwarm.Tests/Sessions/ParallelToolCommitTests.cs`

## D-session-fast-thread

[User decision, 2026-12-21] An ordinary model turn may run one additional model loop on the exact same Session. The ordinary thread owns user communication, queue consumption, terminal controls, selection changes and the foreground cancellation handle. The fast thread can take repeated steps while the ordinary thread makes a request or runs tools. Both use complete responses before dispatch. The initial transport is Responses HTTP/SSE. No streaming tool execution or WebSocket continuation is involved.

## Ownership and controls

`LocalSessionTurnHost.ChatAsync` attaches `FastThreadTurn` to the [one processor claim](./session-turns.md). The [model-only ctl commands](./ctl-command-registry.md) resolve to `builtin:fast_thread`. Without `--effort`, each concrete model runs the fast loop at the lowest effort it allows, including every target of a routed model; an explicit effort that a model doesn't allow is an error that lists its allowed values. `fast start` requires a task; the model defaults to the ordinary concrete leaf. `fast update` replaces the task or fixed observation, clears observation with `--no-observe`, or resumes with no options. The owner settles the previous run before replacing it. A new revision starts only after the controlling batch's response is durable, so both loops see the instructions and any tool restriction in history. `fast stop` joins the run from the ordinary thread. A fast self-stop marks its own run finished, allowing its current batch to settle without waiting on itself.

An immediate user admission or queue replacement advances an owner-local version at publication. A fast run checks that the ordinary request which authorized it has seen that input, both before another request and before tool dispatch, including after an approval wait. New work stays paused until an ordinary update. Already dispatched effects keep their results. Passive messages and held input do not advance the version. Stop and Run queued cancel both loops. A normal final, handoff or exit joins the worker. Shutdown interrupts provider requests immediately and uses the existing tool settlement grace period.

## Snapshots, pairing and recovery

The fast instance starts with the Session's cwd. Its own exec directory changes apply to its later exec and file calls, survive task updates, and are discarded on stop. It does not write back Session placement. A change of Node resets the local default to that Node's Session directory.

Each request reads a committed immutable history root. A parallel assistant records its thread and the last sequence seen; fast assistants also record the plan revision. During overlap, both writers use the same [pending and settlement operations](./session-save-lane-state-ops.md): persist a masked pending assistant and usage before dispatch, release the save lane, then commit the assistant and all its tool results together in completion order. No in-flight exchange claims a sequence or appears as a missing tool reply. An interrupted batch is closed with effects-unknown results, never replayed. A new processor does not restore a fast loop. A nonparallel ordinary batch keeps its existing assistant-first commit.

An ordinary end-turn, wait or handoff first settles the fast run, so the terminal exchange stays last for Continue detection. Other parallel batches lack an assistant sequence until settlement; their deliveries omit `deliverySeq` and cross-Session links, and channels may receive introductory text only when tools finish.

While the fast thread runs, [compaction prewarm](../threads/compaction-lifecycle.md#d-context-compact-prewarm) defaults to at least `busy` on the ordinary model unless overridden for the Session. `fast start` warns if it raises the default on a route with background compaction disabled. Optional background [compaction](./session-compaction.md) can plan concurrently. Applying a ready plan waits for the fast run to end. Threshold maintenance and ordinary commands needing a canonical assistant anchor (including in-context compaction and forks) first stop and settle the run. Both threads use the same authoritative queue and history after a safe point; only the ordinary owner switches roots.

## Model and tool boundaries

Only fast Responses requests add a separate developer role after shared history. The fast loop compares each selected concrete leaf with the ordinary selection after routing, including on failover. A matching leaf shares the ordinary baseline. With `perMessageEffort` enabled, a differing effort adds a temporary `configuration_update` immediately before that role. Cache breakpoints in the moving tail cannot be reused; the common prefix ends at the last shared history item. Without that capability the fast request uses its own top-level effort, creating a separate cache chain when it differs. Ordinary requests have no such tail.

`SessionChatService` builds fast requests through the regular request owner, with journal purpose `fast-thread` and the Session's cache key. The ordinary loop retains `normal-turn`, draft progress and `lastEffectiveRequest`. Each response has its own model, effective effort, timings and usage. The Session aggregates usage once per response. The [temporary effort and developer tail](../overview.md#d-request-prefix-stability) follows the unmodified, leaf-specific input. A different model gets its own ordinary tool and memory projection. No task or observation text is promoted into the developer instructions.

`SessionToolExecutor.ForFastThread` has separate invocation, batch and receipt state. Tool declarations are unchanged. `--tools` focuses Foxwarm dispatch on resolved names, including nested ToolScript calls; provider-hosted tools remain available. Ordinary authorization still checks each dispatch. Waiting, ending the ordinary turn, handoff, changing the Session or Node selection, forking the active history, compaction, and starting or updating the fast thread remain ordinary-only. A self-stop is available even with a restricted list.

`--observe` supplies one fixed `{name, args}` call (including a fixed `run_script`) after each continuing fast batch. It uses the same dispatch, cancellation, authorization, image handling and pairing as model calls. Its response carries the fast thread and automatic-observation marker on the wire. With no observation the fast model decides when to use tools itself.

A background ToolScript started by the fast thread shares that run's dispatch lifetime. Pausing prevents new subcalls, and ending the run ends its ability to dispatch even if a detached script is still settling.

## Tests

`FastThreadTests` covers concurrent HTTP/SSE requests, a blocked ordinary command, prefix bytes, per-thread logs, model-specific declarations, tool policy, automatic observation, correction and update, nested control refusals, self-stop and incomplete-response cancellation. `ParallelToolCommitTests` covers recovery and save failures. `ResponsesMessageEffortTests` covers moving the fast effort and role behind an unchanged prefix.
