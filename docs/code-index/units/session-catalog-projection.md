# Unit: Session catalog projections and indexed queries

Files: `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Projection.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Queries.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Groups.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionCatalog.Activity.cs`

## Purpose

File implementation of `ISessionCatalogStore` together with the [mutation unit](./session-catalog-mutations.md) ([storage context](./storage-context.md#session-catalog)). Projects validated Session snapshots into bounded Main-owned list/architecture/presentation rows and serves exact, cursor, child, scope, count, and alias queries without hydrating Session authority.

## Stable methods and callers

- `Page` provides bounded keyset pages by time/default/architecture order, including root/agent filters and `hasMore`.
- `Children`, `ChildCounts`, and `Scopes` serve bounded architecture/tree requests and reject oversized batches or invalid agent-forest modes. They use real parents.
- `SessionCatalog.Groups.cs` serves Sidebar Agent/Node groups: `GroupCounts`, `GroupPage` (keyset member pages), `GroupTimes` (each group's latest member activity, for group order), `RecentGroupCounts` (initial member windows) and `GroupKeys`; `Page(pinnedOnly)` serves the pinned section of a grouped Sidebar. On open it adds the grouping indexes and maintained `catalog_node_count`, and drops the retired `catalog_sidebar_*` objects; the contract is [D-sidebar-groups](../threads/main-catalog-storage-and-indexed-queries.md#d-sidebar-groups).
- `SessionCatalog.Activity.cs` owns the maintained `subtree_time` column (newest own `last_message_time` among a row and its real descendants), its generated `subtree_rank`, the trigger-based maintenance, the one-time backfill and the activity indexes. Tree-mode Sidebar `Page`, `Children` and `GroupPage` order and key by `subtree_rank`; `SubtreeTimes` and `RecentChildCounts` serve the presentation field and the recent-activity child window. The contract is [D-sidebar-tree-activity](../threads/main-catalog-storage-and-indexed-queries.md#d-sidebar-tree-activity).
- `Get`, `GetMany`, `List`, `Resolve`, `Presentation`, and `PathIds` implement exact identity/alias and presentation navigation; `Resolve` preserves missing versus ambiguous aliases.
- `RestartIds` selects indexed busy, queue and managed-pending work only; a declared wait alone does not admit its history.
- `RecentWaitIds` returns wait-bearing IDs through an indexed recency cutoff for startup liveness observation. It does not replace the complete startup binding-validation read or restrict unrelated recovery. Activity eligibility and authoritative rechecks are owned by [wait liveness](./session-domain.md#wait-liveness-observation-and-admission).
- `QuestionRows` returns Sessions whose projection has open `ask_user` questions through the additive partial index `idx_session_catalog_question_presence`, ordered by recency. The metadata projection carries `questions: { open, revision, waiting? }` and the row signature includes it; see [structured user questions](./session-questions.md).
- `WaitAndFailureRows` (Overview), `AgentActivityCounts` (Agents page) and `DescendantActivity` (running descendants) take an `AttentionWindow` and leave out old waits in the query ([D-attention-window](./live-overview.md#d-attention-window)).
- Projection helpers overlay runtime `busy`, queue, managed-pending, `last_reply_excerpt`, and Main presentation fields into query rows while leaving authority files untouched. List queries never hydrate Sessions to compute `lastReplyExcerpt`.

Callers: `SessionListQueries`, `WebUIChannel` session/list/architecture routes, `MessageRouter` presentation commands, and `SessionManager` catalog publication. These paths are catalog-only; exact semantic mutations use the owner/save lane.

## Contract and side effects

`SessionCatalog.Project` and snapshot publication use the [Session display declarations](./session-domain.md) for ordinary scalar keys. Storage validation (including effort and prewarm domains) and legacy authority migration remain separate contracts. Both the file and PostgreSQL catalogs use this projection.

The bounded metadata projection includes the optional boolean `llmFailed` fact for cold presentation; it adds no query index, restart selection or hot-owner requirement.

For external Sessions ([Claude Code](./session-claude-runtime.md) and [ACP](./session-acp-runtime.md)), the projection also retains bounded runtime/status/model/usage, the runtime name and agent versions, and Continue capability; a cold row in the earlier `claude-code` shape is projected as its rewritten `acp` form, excluding Main-local paths and external IDs. The latest-user/input frontiers provide Continue capability without scanning history in metadata callbacks.

Queries are read-only SQL operations with maintained count/index boundaries. `PublishAuthority` is the publication edge: it overlays current Main-owned fields, rejects stale catalog membership unless insertion is explicitly allowed, writes one projection transaction, and raises its change event afterward. For an existing member the projection reuses the [resolved topology](./session-catalog-mutations.md#stable-methods-and-callers), even when the raw parent names an alias. A newer JSON authority can coexist with an older projection until a later publication succeeds.

Ordinary `Get` and `Resolve` calls no longer acquire the writer monitor after initialization: each owns a short-lived pooled read-only connection and one SQLite statement snapshot. `Resolve` selects exact precedence and up to two alias owners in the same statement. They may observe the last committed state while a writer is in progress, and subsequent calls see its commit. Reentrant calls while the catalog monitor is already held, including mutation-admission callbacks, use the writer connection and its current transaction. Other query methods retain their existing monitor ownership, including multi-statement rows/counts, presentation/parent navigation, and activity summaries; no row or revision cache is added.

## Tests

`SessionCatalogPublicationTests` exercises the durable authority/cold catalog boundary.

`SessionCatalogContractTests` (`Sessions/SessionCatalogContractTests.cs`) runs on the file and [hosted](./hosted-session-catalog.md) catalogs. It covers typed queries with alias ambiguity and raw topology, batch lookups and their limits, keys no row can hold, cost summaries, startup selections, old waits and their exceptions, publication overlay, identity rewrite, deletion selection, maintained subtree times (deep chains, siblings, deletion, late and alias parents, a randomized comparison with a full recomputation of every maintained table), root, child and group pages with keyset continuation and byte order, maintained Node counts through topology changes, held-writer reads and the presentation rules.
