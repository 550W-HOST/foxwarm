# Module: Sessions

Session identity, ownership, lifecycle, persistence, catalog projections, and serialized turns.

## Boundaries

This module documents current .NET source behavior. Cross-module contracts belong to the linked threads; do not infer migration completion from the presence of a C# implementation.

## Units

- [Single-Agent file-mode export and transfer freeze](../units/agent-export.md)
- [Portable Agent package reader, writer and offline conversion](../units/agent-transfer.md)
- [WebUI Agent export jobs and source selection](../units/agent-transfer-export.md)

- [External Session runtime and Claude Code](../units/session-claude-runtime.md)
- [ACP Session runtime](../units/session-acp-runtime.md)
- [ACP Agent entry for editors](../units/acp-agent.md) — self-hosted project Sessions, owner tickets and replay.
- [Shared SQLite writer mechanics](../units/dotnet-sqlite-writers.md)
- [Session value types, messages, identity, and presentation](../units/session-domain.md)
- [Session manager bootstrap, admission, and catalog publication](../units/session-manager-bootstrap.md)
- [Session manager lifecycle, deletion, and identity moves](../units/session-manager-lifecycle-identity.md)
- [Session manager Agent, setup, files, knowledge, waits, and compaction](../units/session-manager-operations.md)
- [Session and Agent list visibility](../units/session-list-visibility.md)
- [Session manager tasks, timers, and ToolScript launch](../units/session-manager-services.md)
- [Session runtime, owner, and turn runner](../units/session-turns.md)
- [Live calls](../units/live-calls.md) — one WebRTC call with client delegation to the exact owner.
- [Parallel fast thread within a Session turn](../units/session-fast-thread.md)
- [Automatic Session titles](../units/session-auto-title.md)
- [Memory and skill proposals](../units/proposals.md)
- [Read-only Session upgrade inspection](../units/session-upgrade-inspection.md)
- [Storage context and store interfaces](../units/storage-context.md)
- [Persistent Session authority store](../units/session-authority-store.md)
- [Session brief](../units/session-brief.md) — optional Agent-authored Markdown, binding, change detection and scoped readers.
- [Session authority JSON and atomic file writes](../units/session-authority-json.md)
- [Session catalog schema, bootstrap, and migration](../units/session-catalog-schema.md)
- [Session catalog projections and indexed queries](../units/session-catalog-projection.md)
- [Session catalog authority, identity, deletion, and presentation mutations](../units/session-catalog-mutations.md)
- [Archive message store and read queries](../units/archive-message-store.md)
- [Installation activity index](../units/activity-index.md)
- [Session sequence projection and deliverySeq](../units/dotnet-session-sequence.md)
- [Archive branches, blocks, and reservations](../units/archive-branch-lineage.md)
- [Archive identity reservations and Session identity moves](../units/archive-identity-and-moves.md)
- [Session deletion coordination storage](../units/session-deletion-storage.md)
- [Session save-lane core](../units/session-save-lane-core.md)
- [Session wait and queue admission save operations](../units/session-save-lane-wait.md)
- [Session save-lane fork, clear, and lifecycle operations](../units/session-save-lane-lifecycle.md)
- [Session save-lane settings, prompt cache, goals, retry, and compact wake state](../units/session-save-lane-state-ops.md)
- [.NET test suite](../units/dotnet-tests.md)

## Tests and callers

Use the unit pages for stable symbols and representative tests. Search `dotnet/Foxwarm.Tests/` by the feature directory when a broader regression surface is needed.
