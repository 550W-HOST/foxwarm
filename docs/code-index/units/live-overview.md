# Unit: Live overview feed

Files: `dotnet/Foxwarm/Overview/OverviewFeed.cs`, `dotnet/Foxwarm/Overview/OverviewState.cs`, `dotnet/Foxwarm/Overview/OverviewCounters.cs`, `dotnet/Foxwarm/Overview/OverviewTopology.cs`
Secondary files: `dotnet/Foxwarm/Channels/WebUi/WebUiRealtime.cs`, `dotnet/Foxwarm/Models/ModelRequestOwner.cs`, `dotnet/Foxwarm/Models/ModelRouting.cs`, `dotnet/Foxwarm/Tools/SessionToolExecutor.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Approvals.cs`, `dotnet/Foxwarm/Sessions/SessionManager.AgentOps.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Catalog.cs`, `dotnet/Foxwarm/Sessions/SessionManager.Timers.cs`, `dotnet/Foxwarm/Sessions/SessionManager.McpNotifications.cs`, `dotnet/Foxwarm/MessageRouter.cs`, `dotnet/Foxwarm/MessageRouter.External.cs`, `dotnet/Foxwarm/McpInboundSessions.cs`, `dotnet/Foxwarm/WebhookHttp.cs`, `dotnet/Foxwarm/Sessions/AgentCatalog.Rules.cs`, `dotnet/Foxwarm/Timers/MainTimers.Crud.cs`

## Purpose

The feed behind System › Overview ([client](./webui-system-view.md#overview-section)). It shows the administrator what the installation is doing right now: input arriving at Sessions, model requests going out to providers and coming back, tool calls passing the rules to built-in tools, Nodes and MCP servers, approvals waiting, and messages between Sessions ([D-live-overview](#d-live-overview)). It is a Main-owned presentation feed. It never changes a Session, a request or a tool call, and nothing it produces reaches a model.

## Contracts

- **Main-owned and owner-neutral.** The feed lives on `SessionManager.Overview` and runs on its own pump. Hooks on owner, request and tool paths write one small record into a bounded queue and return; row projection, topology reads and JSON happen on the pump. It never loads a Session: rows come from the visible overlay (`LocalProjection`, the same overlay the Session list uses) and, for an idle Session named by an event, its catalog row. Cold Sessions appear only as per-Agent counts in the topology. See [D-process-topology-stable-operation-ownership](../threads/process-topology-and-rpc.md#d-process-topology-stable-operation-ownership).
- **Not model-facing.** Nothing here enters prompts, reminders, tool declarations, history or `runtimeState`; the request prefix is unaffected ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)).
- **Unwatched cost.** Without a subscriber a hook reads one flag and bumps a rolling counter (an index computation and an interlocked increment, no lock), then returns. Counting runs unwatched so that a newly opened Overview shows the last 15 minutes; the first count of each minute allocates that minute's bucket. Call sites pass only references they already hold (the owner, the resolved tool, the last assessment, the rule list, the result); the hook derives approval state, the deciding rule and success only while watched, and a model attempt wraps its progress callback only when watched as it starts. While watched, a hook allocates one record. The queue holds 8,192 records; a full queue drops the record and the next flush resynchronizes every subscriber.
- **Watching periods.** Each period from a first subscriber to the last one leaving is a generation, and records carry theirs. The pump starts each period again from the overlay and drops records of earlier periods, so a subscriber that arrives while the previous period's state is still being dropped keeps its own records.
- **Only flights with a known start.** A first output, an end or a settled approval whose start the feed never saw (it began before the period, or before a resynchronization) is dropped; clients only receive flights they can draw. Their counts still apply.
- **Arguments stay out.** Tool flights carry the tool's source, name, MCP server and execution Node; asks and denials add the deciding rule's layer and ID. Argument summaries, message text, queue bodies and results are never read. Inputs carry their kind and the channel, webhook, timer, MCP client or MCP server they came through.
- **In-flight work is known from the first subscription on.** Model attempts, tools and asks started before anyone watched appear only through their Session's overlay row (state, running tool name and target). When the last subscriber leaves, the pump drops what it held; the next subscriber starts again from the overlay.

## Subscription and frames

The topic shares the WebUI realtime socket ([realtime publisher](./dotnet-webui-realtime.md)). A client adds `overview: {id}` to `set-subscriptions`; the ID is a logical subscription ID of 1 to 128 characters, and any other shape is a protocol error. Scoped identities get the same protocol error as for catalog and log topics. The topic starts behind the revision's `subscriptions-applied` frame, an unchanged ID survives later revisions, and replacing it, leaving it out or disconnecting stops it. Every overview frame carries `overviewId`; queued frames of a stopped ID are dropped at the send gate.

- `overview-snapshot`: `topology`, `sessions` (active rows, at most 1,000), `inFlight` (`models`, `tools`, `asks`), `recent` (the last 20 finished flows), `cooldowns` (failover targets cooling now: route, target, end time) and `counters`.
- `overview-delta`: any of `events`, `sessions` (changed rows; `active: false` means the Session went idle and leaves the active set), `topology`, `cooldowns`, `counters`. Events, in hook order: `model` (`start` with Session, purpose, route, virtual route, concrete model, provider and attempt, once the attempt's body is prepared (a request refused before that, such as by text redaction, is neither a request nor a provider error); `first` at the first streamed text, reasoning or tool call; `end` with outcome `ok`/`error`/`abort`, status, error kind, `retry` and `cooldown`), `tool` (`start` with `approved` and `script`; `end` with `ok`), `deny`, `ask` (`start`; `end` with `approved`, `rejected`, `expired` or `cancelled`), `input` and `message` (target, source Session, Task ID and event).
- `overview-gap`: the subscriber missed records. A fresh snapshot follows immediately.

Deltas are flushed at most every 250 ms; the first change after a quiet period goes out at once. A subscriber whose outbound backlog (shared with the rest of its socket) reaches 512 KiB stops receiving deltas and gets a gap and a snapshot once it drains. More than 400 events in one interval are not forwarded one by one: every subscriber gets a gap and a snapshot instead. The same happens when a flight or ask is evicted at the cap of 500 held per kind (an end that never came): clients would otherwise keep the evicted flight, whose end the feed now drops as unknown. Dropped records set an overflow mark that a new watching period does not clear, since the records may belong to it. Topology is rebuilt every 10 seconds and after catalog or Node changes, at most every 2 seconds, and is sent only when it changed.

## Hooks

| Flow | Where | Notes |
|---|---|---|
| Model attempt start | `ModelRequestOwner` `AttemptPrepared` | after the body is complete, once per attempt; every request purpose |
| First output | the attempt's progress callback | only for callers that stream progress |
| Attempt end | success after settlement; failure after routing decided retry and cooldown; any other exit in the request's outer catch | `abort` for cancellation |
| Tool dispatch | `SessionToolExecutor.ExecuteCoreAsync` after authorization | `approved` when the call's approval scope holds a grant; `script` for ToolScript subcalls |
| Denial | `SessionToolExecutor.AuthorizeAsync` | every refusal except approval outcomes; rule from the denying layer when the call's own check denied |
| Ask | `BeginToolApprovalAsync` after the record is committed; `AwaitToolApprovalAsync` when it settles | |
| Input | WebUI messages (`MessageRouter`), channels, inbound MCP, MCP server notifications, webhooks, timers | after admission: a message timer once queued, a script timer once its owner admits the run, a message webhook once admitted, a script webhook once its handler is queued; refusals and duplicates don't count |
| Message | `SendAsync` after the delivery commits | Session messages and Task notifications; not self-sends |
| Session row | the owner's `StateChanged`/`MessageCommitted` handler, after the overlay is captured; identity moves and deletion for the ID whose overlay row they remove | marks the row; it is read at the next flush |

## Topology

`OverviewTopology` reads only Main-owned catalogs and configuration: Session total and per-Agent counts, model routes (key, provider, type, targets) and providers, the global rule count and default action plus the number of Agents with their own rule layer, Nodes from the cached summaries with Session counts and a `kind` for the label (`main`, `provider`, `app`, `cli`, `shell`, `browser`, `android`, or absent; no Provider listing), MCP servers with the last observed status (no connection), channels without WebUI and TUI (running, enabled, whether an error is recorded), webhooks with their target Session, the number of inbound MCP identities and the number of scheduled timers.

## Counters

`modelRequests`, `providerErrors`, `toolCalls`, `asked`, `denied` (rule denials), `inputs` and `messages` over a rolling 15-minute window of one-minute buckets in Main memory. They start at zero with each Main process.

## Design Decisions

### D-live-overview

[2026-12-14, user decision] System › Overview shows live flows in the "Flow" layout: inputs on the left; Sessions grouped by Agent with the Models and Rules hubs and built-in tools inside the Main server; model APIs, Nodes and MCP servers on the right. Data comes from a Main-owned `overview` topic on the WebUI socket, administrator-only: a snapshot, then at most four deltas a second, and a gap followed by a fresh snapshot. Hooks cost one flag read when nobody watches. Version 1 covers model requests (attempt start, first output, end, failover), tool calls with allow, ask and deny, inputs (channels, WebUI, webhooks, timers) and messages between Sessions with Task handoffs. Overview is the first System section and a newly opened System tab shows it; the popup leaf is `overview`, and the status bar's active count opens it. A selected flow shows only the tool name and target, without arguments. Counters are a rolling 15 minutes in Main memory, reset on restart.

## Tests

`OverviewFeedTests` checks the snapshot and every event kind in order, coalescing to the flush interval, a full backlog's gap and snapshot, resynchronization after dropped records, after an overfull interval and after an eviction at the in-flight cap, the cost of unwatched hooks (no allocation, bounded time, counting only), a clean restart after the last subscriber leaves, a new subscriber's records across the previous period's reset, dropped ends without a start, the rolling window, and a busy load replayed by a client model that must end with nothing in flight. `OverviewHookTests` also checks that unwatched dispatch call sites only count, and that moved and deleted Sessions leave the active rows. `OverviewHookTests` drives real tool dispatch with ask, approval, denial and an allowed call, a Session message, and a normal turn against a stub provider that fails once and then streams. `OverviewRealtimeTests` uses real WebSockets for the administrator-only rule, an invalid subscription, a WebUI message reaching a delta, and the topic's lifetime across revisions.

Client: `overviewStore.test.mjs` covers snapshot, delta and gap handling, short flights, row caps and the quiet line, wire states and the packet choreography; `realtimeTransport.test.mjs` covers the topic on the shared socket and its ID renewal. `mainHostOverview.e2e.mjs` drives a real Main with a stub provider: the Running count opens Overview, one turn shows input, a 503 and its retry, a streamed answer, an asked and approved write and a denied edit, three Sessions in two Agents run at once, an idle Overview requests no animation frames, hiding the tab drops the topic until it is shown again with a fresh snapshot, a request that began meanwhile shows in the trace from its row, Inspect selects the Session in System › Sessions, and the page renders in zh-CN. `webuiDemo.e2e.mjs` checks the demo's quiet Overview.

## Open questions

- Whether scoped identities should later get an Overview of their own Sessions.
