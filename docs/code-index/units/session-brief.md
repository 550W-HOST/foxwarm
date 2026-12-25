# Unit: Session brief

Files: `dotnet/Foxwarm/Sessions/SessionManager.Briefs.cs`, `packages/webui/src/sessionBrief.ts`, `packages/webui/src/components/SessionBrief.tsx`, `packages/webui/src/components/SessionBrief.css`, `packages/webui/src/components/briefMarkdown.ts`, `dotnet/Foxwarm.Tests/Sessions/SessionBriefTests.cs`, `packages/webui/test/sessionBrief.test.mjs`, `packages/webui/test/mainHostSessionBrief.e2e.mjs`
Secondary files: `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.History.cs`, `dotnet/Foxwarm/Tools/SessionToolExecutor.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Projection.cs`, `packages/webui/src/components/SessionPanel.tsx`, `packages/webui/src/components/markdownRenderer.ts`

## Purpose

An optional Markdown page alongside the conversation. The Agent keeps it current for readers when asked or when its memory calls for one. The reader shows the current state of work, including decisions needed, work underway and results to look at.

## Design Decisions

### D-session-brief

[2026-12-21, user-approved design] The Agent writes an ordinary file in its folder. Only an explicit binding publishes a file as a brief. It may be shared by several Sessions. Readers can request changes in the conversation.

**Binding.** `ctl session brief [path] [--clear] [--session-id id]` inspects, sets or clears the current Session's or a descendant's binding. The [user command](./ctl-command-registry.md) can inspect or clear it. Setting requires Session control and the caller's file read authorization at bind time. The [Agent folder endpoint](./hosted-agent-store.md#d-agent-folder-endpoint) resolves relative or `$fw_agentdir/` paths. Require a regular `.md` file outside `memory/`; a missing file may be bound before creation. Write `briefPath` through the Session settings lane and project it to the catalog. Neither children nor forks inherit it. On a move the same relative path resolves in the destination Agent's folder. Moving, clearing or deleting the Session leaves the file in place. Older authorities with no binding load as unbound. An older server that drops the optional field can lose the binding.

**Request prefix.** Only ordinary tool calls and results enter history, including the arguments that wrote the file. No per-request binding, content, timestamp or reminder is added to the model input. Author guidance lives in on-demand command help; the [declaration](./ctl-command-registry.md#default-declarations) is unchanged. See [request prefix stability](../overview.md#d-request-prefix-stability).

**Changes.** Main tracks bound files from catalog metadata. Successful write and edit completions supply actual resolved paths before display truncation, including ToolScript subcalls. Match physical paths on master and Agent-qualified folder paths in the store across Sessions. Also refresh at turn end (including exec writes), on binding or identity changes and on reader GETs. Use the bounded read's generation as a string, avoiding loss of integer precision in browsers. Only a changed stamp (`state`, generation, time and size when known) updates catalog metadata and flows through existing Session state and list events. [History refresh](./dotnet-webui-core.md) carries that same current owner stamp for all viewers, omitting it for an unbound Session. Chat replaces its Session record on refresh, so the panel, menu entry and unread indicator all depend on the stamp surviving a queue or history reread. No file body enters the catalog.

**Access.** `GET /api/sessions/{id}/brief` follows the [history visibility rule](./dotnet-access-identities.md). Main resolves the current Agent and bound path through the catalog without activating the Session. The caller cannot select another file. Only administrators receive a path and Code target. File and tenant stores use the same 256 KiB bounded read. Missing files hide the section; oversize files, invalid UTF-8 and NUL bytes have explicit display states. File mode uses the Agent store's link checks.

**Reading.** The [Session panel](./webui-session-panel.md) renders sanitized reply Markdown with scrollable tables, no artifacts, and file, Task and message references. Brief-only links use the existing global search parser. A bare `msg#N` points to this Session even after ordinary prose. Only `sessionId=<id>` or an ID containing `/` qualifies a message reference. Seen generations are local to the browser; keep the last 50 Sessions and their most recent viewed text up to 64 KiB each. A visible, expanded reader acknowledges the document. The closed panel's button in the Chat header marks new generations.

The Session menu opens a [workbench tab](./webui-workbench.md) or a phone sheet. `brief:<sessionId>` retains its own Session across layout restore and focus changes. Include it in exact-ID subscriptions and scope checks; keep the focused/last Chat as the Session panel context. The tab has no popup target. Members use the menu; guest chats have a dedicated reader button. Standalone commit markers reuse the chat marker parser and offer a compact Code action and copy menu where Code is available. Unmarked hashes stay literal. File links resolve against the Session's Node and cwd, including the default Agent directory on master.

[Simple mode](./webui-simple-mode.md) uses the topic header and the detail view slot. The same seen records, read-only body, change marks and phone sheet apply. Task and message references stay plain there.

**Changes since viewing.** Each visible reader keeps the baseline it opened with until dismissed or cleared. Compare blocks while rendering, before sanitization. Use a multiset so reordering alone is free and duplicates count. Compare and highlight a list item's own content separately from its nested lists, and tables per row. A replacement counts once; deletions contribute to the count but leave no ghost rows. The compact reader measures how many changed blocks extend past its clipped height.

## Function Index

| Symbol | File | Responsibility |
|---|---|---|
| `SessionBriefAsync` / `ClearBriefAsync` | SessionManager.Briefs.cs | Binding and authorization |
| `BriefFilesChangedAsync` / `ReadBriefAsync` | SessionManager.Briefs.cs | Resolved file effects, bounded read and presentation stamp |
| `useBriefDocument` / `useBriefUnread` | sessionBrief.ts | Reader refresh and local seen generations |
| `BriefBody` | SessionBrief.tsx | Reading surface and panel clipping |
