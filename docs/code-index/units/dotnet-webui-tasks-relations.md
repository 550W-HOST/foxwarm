# Unit: WebUI tasks, relations, and architecture actions

Files: `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Presentation.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Relations.cs`, `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Tasks.cs`

## Purpose

Exposes Session relation/tree operations and current task authority/service APIs to TasksView, architecture panels, and notification/realtime consumers.

## Stable methods and callers

Relations delegate bounded parent/child/agent/tree queries to `SessionCatalog`/`SessionManager`; they do not infer semantic history from catalog rows. Tasks parse `TaskService` operations, owner/assignee/status/result/notification fields, and current anchor/progress data; service returns accepted/committed/error payloads and emits notifications.

## Contract and side effects

For [members](./dotnet-access-identities.md#browser-route-classification), `TaskWorkScope` checks the creator and current owner where present, and any assignment target. An unassigned Session-created Task relies on the creator. A user-created Task requires an owner, also on edits. Completing and cancelling follow the same check. SQLite and PostgreSQL apply this scope before counting and paging; details filter related Tasks.

Task UI/API work is implemented with task-id child attachment, typed handoff receipts, owner-save legacy Goal migration, and request-local reminder/compaction consumers. Ordinary Session queue acceptance retains best-effort semantics. Relation mutations use Main identity/topology ownership and cannot bypass Session deletion/identity gates.

## WebUI settings (`state/webui.json`)

`Presentation.cs` serves the installation's WebUI settings, persisted by whole-document replacement under one runtime gate. `POST /api/webui/settings` accepts `instanceName`, `tabIcon` and `mode` (`simple` or `full`), with an optional welcome `locale` alongside mode. Hosted reads also present the effective `timeZone`; hosted writes accept either an explicit `timeZone` or an `initialTimeZone` with `mode` ([space time zone](./hosted-config.md#d-hosted-time-zone)). File mode rejects both fields. [2026-12-09] `mode` absent or unknown means `full`; the first-run models save also records `modeChoice: pending` unless a mode is set, and the settings read presents `modeChoicePending` until a mode is saved. A changed mode rebuilds recently active simple-mode topics' snapshots once ([D-webui-simple-mode](./webui-simple-mode.md#d-webui-simple-mode)).

`sendKeyDefault` (`enter` or `modEnter`) is the send key for browsers that never chose one. A guest or member receives this one default in `GET auth/session` before Chat mounts. Reading the full settings document requires administrator access. [2026-11-26, user decision B-4] Only the first-run models save writes it, as `enter`, under the same "no models file before the save" condition that creates the [first-run default Session](./dotnet-webui-agents-setup.md#first-run-default-session); a failure to record it is logged and does not fail the save. Branding saves keep it, and the settings POST rejects it. A missing field means `modEnter`: installations created before this record keep Ctrl/Cmd+Enter. Responses present that default without writing it. The WebUI side is in [chat composer](./webui-chat-composer.md).
