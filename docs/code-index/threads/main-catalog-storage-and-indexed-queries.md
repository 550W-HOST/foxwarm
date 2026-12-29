# Thread: Main Catalog Storage and Indexed Queries

## Purpose

Defines the cross-module boundary for Foxwarm's always-on Main-owned identity,
topology, lifecycle, counter, and presentation catalog. It covers storage
admission, ownership, indexed access, migration, and the query boundary used by
Session runtime/list consumers and future bounded WebUI navigation.

## Current path

```text
state/catalog.sqlite
```

The catalog (schema version 4) contains only Session catalog rows (including the nullable `last_reply_excerpt` presentation column added in v4), ambiguity-preserving
aliases, canonical parent projections, additive Sidebar grouping indexes, and
maintained counts. Session semantic
state remains in one authoritative JSON file per Session.

A hosted tenant keeps the same rows, counts, indexes and query order in its
PostgreSQL catalog tables, with no migration path of its own
([hosted catalog](../units/hosted-session-catalog.md)).

## Current flow

```text
state/sessions.json (+ numbered and legacy backup candidates)
        |
        | strict one-time verification
        v
temporary catalog SQLite database
        |
        | integrity check + fsync + atomic publish
        v
state/catalog.sqlite
        |
        +--> lightweight startup stubs (transitional list-all load)
        +--> exact/alias/agent/parent/node/recovery indexed lookups
        `--> indexed SessionRuntime list pages and maintained counts
```

Normal session persistence writes the authoritative per-session JSON before
committing that Session's bounded catalog projection. Main-owned presentation
changes can update catalog rows without rewriting semantic JSON. Session
workers never open or write the catalog; they publish bounded committed
projections to Main, and Main commits handback state while the worker fence is
still held.

## Storage admission rule

A table or column belongs in `catalog.sqlite` only when all of the following are
true:

1. Main owns the value or its catalog projection.
2. The value describes indexed identity, topology, lifecycle, a maintained
   counter, or list/presentation state.
3. Coordinating it in the same Main transaction as related catalog changes is
   useful.

The boundary explicitly excludes:

- per-session semantic history, queue, prompt/cache state, structured history provenance, and worker-owned hot
  state, whose authority is `state/sessions/<id>.json`;
- worker ownership, mailbox, generation, and process runtime state in
  `session-runtime.sqlite`;
- archive, LLM journal, and vector contents;
- timers;
- sandbox process, stdio, and runtime state;
- node credentials and pairing secrets.

Future agent identity and sandbox definition/owner-binding tables may enter the
catalog through explicit schema migrations. They are not part of the current
Session-only schema. Channel attachments require a separate later decision;
timers remain outside this catalog.

## Query and migration properties

- Exact IDs use the Session primary key.
- Aliases use a composite `(alias, session_id)` key. Duplicate aliases remain
  representable; lookup reads at most two owners and leaves ambiguous input
  unresolved.
- Canonical parent projection is indexed separately from the preserved raw
  parent reference. Missing, self, or ambiguous parents project as roots; no
  parent foreign key rejects tolerated legacy topology.
- Recent, agent, parent/root, current-node, and restart-recovery queries use
  concrete indexes. Global, per-agent, and per-parent counts are maintained by
  catalog transactions. The model-facing `session(action=list)` uses the
  per-agent page by default when policy lets the caller list every Session in
  scope; restricted callers read only their explicit candidate set. Its scope
  contract is owned by
  [D-session-tool-list-scope](../units/session-manager-operations.md#d-session-tool-list-scope).
- Ordered pages use an indexed recent-rank key and keyset cursors where the
  caller supports them. Compatibility offset callers still execute against the
  same ordered index and never force a table sort.
- One-time `sessions.json` migration verifies the selected row set and every
  cataloged authority file through the same version-aware shape validator used
  by hydration, ignores orphan authority files, preserves one exact evidence
  copy, and publishes through a temporary database. A cataloged row with
  missing, unreadable, unsupported-version, or malformed current authority
  fails closed without falling through to a stale catalog backup.
- Before retiring the legacy catalog, each unversioned authority is durably
  upgraded to v1. Proven legacy hydration seeds and any legacy-catalog-only
  semantic fields are transferred into that authority only when authority does
  not already own them. Current v1 authority always wins. Catalog JSON is then
  rebuilt from the narrow projection and never retains semantic bodies.
- Migration builds one reconciled row per Session from the exact validated v1
  authority (or the exact staged legacy-upgrade payload). Semantic settings,
  runtime/recovery counters, stats, vector position, and meta activity/wait
  projection come from that authority. Only catalog-owned identity/topology and
  presentation fields overlay it: Session ID/agent/aliases, parent relation,
  display/archive/pin, and narrow `lastChannel`. A retry after
  authority upgrade but before database publication therefore produces the
  same row and never revives stale legacy-catalog semantics.
- Runtime never dual-writes `sessions.json`; after successful publication the
  primary, numbered, and legacy catalog candidates are removed.

## Bounded WebUI boundary

The Stage B backend exposes fixed version-1 `/api/session-list/*` projections
for sidebar bootstrap, batched child continuation, exact-by-ID context and
ancestor paths, Architecture summaries/tree pages, descendant confirmation
previews, and explicit search. Time and flat-time ordering is server-side
([D-sidebar-time-order](../units/webui-session-list.md#d-sidebar-time-order));
pinned children are Sidebar presentation roots without changing their
canonical real parent. Architecture instead uses a real per-agent forest: an
agent Session is a forest root when its canonical parent is absent or belongs
to another agent, while same-agent children (including pinned children) retain
their real relation. Opaque cursors bind mode/scope/parent/agent plus a
process-instance catalog revision and volatile sequence; a matching mutation
returns a first-page reset instead of applying a stale key.

`SessionListQueries.SelectPageAsync` bounds root, child and group results by
what the keyset seek has covered. A live Session may already have appeared
at a newer position when the seek reaches its persisted row. If filtering
leaves room, later local projections must wait for the intervening catalog
rows. The cursor can advance through the last scanned key even on an empty
page. A zero-sized recent window still has no cursor.

The first `/api/session-list/sidebar` page (no cursor) also carries
`questionSessions`: up to 50 rows of Sessions with open `ask_user` questions
from the question-presence partial index, so the Sidebar can elevate them
wherever they sit in the tree in the same request, without hydrating Sessions ([structured user questions](../units/session-questions.md)).

Root, child, agent, exact, alias, and by-ID queries use concrete indexes and
bounded batches. Initial child previews and multi-parent continuation each use
one bounded compound `UNION ALL` request composed of per-parent indexed
`LIMIT k+1` seeks, so they do not rank or scan every descendant of high-fanout
parents. Active local and current Worker projections are unioned in memory
before scope filtering, sorting, paging, and summary adjustment; one batched
ownership read validates Worker projections. Worker registry callbacks compare
one effective list-visible overlay signature: only fallback↔live transitions or
changed visible fields advance the volatile presentation revision. Establish
without projection, list-identical publication, and stale→clear are stable;
live→stale invalidates synchronously once. Stale entries never overlay or enter
the candidate union. Search is the sole explicit bounded projection scan and uses
the current ECMAScript lowercase/includes verifier. Recursive descendant
aggregation is an on-demand indexed CTE used only as a preview; lifecycle
mutations still recompute their authoritative graph.

Focus uses repeatable `focusSessionId` parameters with a small explicit cap;
comma is ordinary Session-ID content. Complete ancestor paths are fetched in
bounded exact-ID chunks so every accepted path row has a renderable DTO. New
request/query DTOs reject unknown keys and wrong types instead of coercing,
truncating, or ignoring them.

All new server pages use SQLite `BINARY` Session-ID tie order. In-memory
volatile merges compare UTF-8 bytes, yielding the same ordering for ASCII, BMP,
and supplementary IDs as SQLite and cursor tuples.

The current WebUI consumes these fixed queries through a normalized bounded
cache. Ordinary App, embedded Sidebar, collapsed rail, and Architecture mounts
never bootstrap through legacy `GET /api/sessions`. Sidebar keeps at most the
current root window, loaded child windows, forced focus paths, explicit
open/watch rows, and current search results; pages retain server order without
client tie sorting. Architecture owns its global summary plus paged real forest
and agent-filtered windows. Lifecycle dialogs fetch recursive count/busy
summaries from the descendant preview route rather than traversing a partial
client tree.

Multiplexed WebSocket list subscriptions receive bounded initial projections
and subsequent state/deletion deltas for their subscribed IDs, together with
catalog invalidations. No all-row payload or browser-resident complete mirror
is introduced. Catalog invalidation
refetches the current root/expanded windows through the existing fixed
1-second-visible/10-second-hidden non-overlap scheduler. Independent request
generations prevent stale root, child, exact, or search responses from replacing
newer windows. Legacy `GET /api/sessions` retains the full administrator response without a limit; `limit=1..100` selects a bounded flat page. Restricted chat pickers project only authorized IDs and recheck access before returning names.

The [Sidebar](../units/webui-session-list.md) publishes structural refreshes atomically,
without requiring unrelated complete windows to have the same revision. Cursor resets
restart the affected pagination. Page caps are 100 roots and 20 parents by 20 children;
a single Sidebar parent can use the full 400-row budget for one ordered prefix.
`Show more` replaces that parent’s window independently. Architecture still binds
its roots, focus and branches to one revision. Per-row in-memory stream epochs and
tombstones prevent older HTTP responses from overwriting or reviving newer
deltas. Exact current/open/watch sets are chunked rather than truncated, for
both by-ID HTTP queries and multiplexed WebSocket list subscriptions. Ordinary busy-descendant badges
use a bounded batch active-ancestor projection; destructive dialogs retain exact
recursive summaries.

Every bounded Sidebar/search/exact item carries its numeric direct Sidebar
presentation-child count from one maintained-count batch over the returned IDs.
Time counts exclude pinned children elevated to presentation roots; an
item's own unpinned children still count normally. Counts, child windows,
root pages, focus paths and busy-descendant badges use real parents; Sidebar
Agent/Node groups ([D-sidebar-groups](#d-sidebar-groups)) only partition
top-level rows. Loaded child-page totals take
precedence in the browser. Architecture keeps its separate real-agent-forest
branch totals and does not reinterpret Sidebar counts.

Bounded Sidebar/search/exact rows also carry a list-only append sequence count
from one batched archive-store query per bounded ID chunk. An ordinary Session
uses its local maximum archived message `seq`; an actual archive fork uses
`max(0, local max seq - archive_branches.fork_message_seq)`. Session-tree parent
metadata is not fork evidence. This field is separate from runtime
`messageCount`, which continues to describe live active history for Chat,
history/state reconciliation, commands, and Architecture. State-only list
deltas may omit the archive-derived field; the bounded browser cache retains a
known value until catalog invalidation refetches the affected windows.

## Design decisions

### D-main-catalog-indexed-boundary

**Derived design; proposed and approved for bounded metadata queries without hydrating Session authority.** It serves [separate restart authorities](../behaviors/persistence-and-recovery.md#identify-the-authority-before-interpreting-a-restart) and the [exact-owner semantic path](./session-ownership-and-persistence.md#normal-producer-to-consumer-path). Catalog indexing is a query/metadata mechanism, not approval to consolidate active history into SQLite.

[2026-08-10] `state/catalog.sqlite` is the single always-Main-owned catalog for
indexed identity, topology, lifecycle, counters, and presentation projections.
High-frequency exact lookup, mutation, counting, recovery selection, and page
queries must be indexed and output-sensitive—normally \(O(\log n)\) or
\(O(\log n + k)\)—rather than repeated full scans, full sorts, or whole-catalog
rewrites. The catalog never becomes a second authority for per-session semantic
state and never absorbs worker runtime/mailbox, archive/journal/vector, timer,
sandbox runtime/stdio, or credential data. Session workers access it only
through Main-owned projection and handback boundaries. The current schema
contains only Session catalog data; future admitted domains require explicit
schema migrations and the same narrow admission test.

The Session `metadata_json` projection is an explicit allowlist, not a filtered
copy of a legacy row. Queue/managed-inbox/history/prompt/cache/mailbox,
goal, prompt-file, indexing, deferred-wait, and message bodies are prohibited.
A nonempty queue with no waking item carries `passiveQueue: true` for the
[temporary Agent idle check](../behaviors/sessions-and-agents.md#temporary-agents)
after owner release. Older rows with a positive queue length and no such flag
conservatively count as work until the next publication.
Optional raw `effort` and `childEffortDefault` values are admitted only as
bounded semantic presentation projections alongside `model` and
`childModelDefault`; they add no SQL columns or schema-version change and never
become a second settings authority.
A bounded wait presentation may contain only wait ID/start/reason/timeout,
requested/satisfied wait-all Session IDs, and advisory exec IDs. Legacy-only
semantic values must move durably into unversioned per-session authority before
legacy catalog retirement or make migration fail; they may not survive as a
generic catalog compatibility bag.

[2026-08-10] Bounded WebUI navigation uses fixed product-neutral APIs rather
than a generic catalog query DSL. Sidebar pages preserve Tree/Flat
presentation, pinned elevation, forced focus paths, and stateless cursor reset;
Architecture and destructive-confirmation previews remain read-only catalog
projections. Explicit search preserves the current JavaScript field matching
semantics instead of introducing FTS authority. Volatile local/Worker state is
an in-memory presentation overlay only and never adds a persisted semantic
revision.

The canonical tie-break for these new bounded APIs is SQLite `BINARY` ordering
of exact Session IDs, mirrored byte-for-byte by Main's UTF-8 comparator.
Sidebar pinned elevation and Architecture's real per-agent forest are distinct
presentation contracts; neither mutates canonical parent ownership.

[2026-08-10] Normal WebUI list presentation is bounded and mode-aware. It must
not materialize the complete Session catalog merely to render Sidebar,
collapsed rail, Architecture, focus/open/watch state, search, or lifecycle
confirmation. Server order is authoritative; client caches retain only loaded
windows and exact context, distinguish explicit deletion from off-page absence,
and refresh invalidated windows without resetting selection or scroll. SSE may
push bounded deltas for explicitly subscribed rows plus catalog invalidation,
but must not recreate an all-Session broadcast mirror.

[2026-08-25] The Sidebar Session-row `n msgs` counter is an archive-derived
append-sequence presentation, not the runtime active-history count. It is
computed in bounded batches from the archive SQLite authority without adding a
catalog column, hydrating Sessions, scanning history payloads, or duplicating
fork metadata. Only `archive_branches.parent_session_id` establishes a fork;
ordinary parent relations never subtract. Fork counts are branch-local and
include every post-fork sequence, including system and tool scaffolding.
Runtime `messageCount` semantics and Architecture rendering remain unchanged.

### D-sidebar-groups

[2026-11-02] The Sidebar may group its rows by Agent or by Node (user decision,
replacing the 2026-11-01 grouping of top-level Sessions under their Agent's main
Session). Groups are presentation only and are computed server-side; the browser
never regroups loaded windows. Real `parent_session_id` stays authoritative for
the Sidebar tree and every other consumer: root pages, child windows, counts,
focus paths, busy-descendant badges, search, Architecture, Tasks and lifecycle.

- Membership. Time group members are unpinned top-level rows, keyed by the
  row's own `agent` or `current_node`; each keeps its real subtree, whatever
  Agent or Node its children have. Flat members are every unpinned row, keyed by
  its own value. Pinned rows keep their own section (`GET /api/session-list/sidebar?group=`
  pages only the pinned partition), and search is never grouped.
- Bounded queries. The grouped `sidebar` response adds the non-empty groups with
  member counts and, for its focus paths, `presentationGroups` (a tree path's
  first row's group, or the focus row's own group in Flat).
  `POST /api/session-list/group-pages` returns keyset pages for up to 20 groups with
  the same child previews as root pages; `by-id` with `group`/`mode` returns
  `presentationGroups` for exact rows. A group request flagged `window: "recent"`
  without a cursor gets the group's initial window (below).
- Windows ([2026-12-04] user decision, replacing the fixed first page of 10 members
  with `Show N more` adding 20). Groups follow the branch rules of
  [D-sidebar-tree-activity](#d-sidebar-tree-activity): a group's initial window holds
  its unarchived members active within the last 24 hours (subtree activity in tree
  modes, own time in Flat), at most `min(limit, 5)` and possibly none. An empty window
  reports `total` and has no cursor; continuations and unflagged first pages are sized
  by `limit`. The count is one bounded seek per group through the same indexes as the
  pages.
- Order ([2026-12-04] user decision, replacing `main` first and `master` first, then by
  name). Groups order by their latest activity: the newest subtree activity of their
  top-level members in tree modes, the newest own time of their members in Flat;
  archived members count, pinned rows are not members. Ties go by display name, then
  key. Members follow the mode's order ([D-sidebar-tree-activity](#d-sidebar-tree-activity)
  in tree modes); an Agent's main Session is an ordinary member, no longer placed first.
  A Node missing from the directory is labelled with its ID and reported offline.
- Storage. Agent counts reuse `catalog_parent_agent_count` (top-level) and
  `catalog_agent_count` (all); Node counts use the maintained
  `catalog_node_count` (all and top-level rows per Node). Both subtract the small
  pinned partition at read time. The System view reads the same tables without
  that subtraction: `/session-list/architecture` carries `agentCounts` and
  `nodeCounts` (`{node, count}` for every Session per stored current Node), and the
  Agent list's `lastActivity` is each Agent's `MIN(recent_rank)` over
  `session_catalog`. Group activity and window counts read the first rows of the
  time-ordered member indexes: `idx_session_catalog_{agent,node}_root_activity` in tree
  modes, `idx_session_catalog_agent_time` and `idx_session_catalog_node_time` in Flat.
  Tree-mode group pages are keyset reads through
  the additive partial `idx_session_catalog_{agent,node}_root_activity`
  indexes ([D-sidebar-tree-activity](#d-sidebar-tree-activity)); Flat group pages use
  `idx_session_catalog_agent_time` and `idx_session_catalog_node_time`. The earlier
  recency-ordered partial group indexes are dropped on open.
- Compatibility. The catalog stays at schema version 3 (user decision,
  2026-11-01). The grouping objects are additive `IF NOT EXISTS` objects created on
  every open; `catalog_node_count` is filled once when created, and its triggers
  keep it exact under writes from a Main that predates it. Every open also drops
  the retired `catalog_sidebar_*` tables, their triggers and indexes; the unused
  `sidebar_parent` column stays and is neither read nor written. A Main from that
  earlier design recreates its own objects when it opens the catalog.

### D-sidebar-tree-activity

[2026-11-08] User decisions (Sidebar request; answers recorded in the requesting Session). A Session whose descendants are active must not sink in the Sidebar because it is quiet itself, and a branch opens showing the children that are active now.

- Ordering. In Time mode Sidebar roots, child windows, Agent/Node group members and the pinned section order by subtree activity: the newest `last_message_time` of the row and all of its descendants, by the real parent relation (a pinned or archived child still counts for its real parent; presentation elevation does not). Flat keeps each Session's own time. Architecture, wait liveness, recovery, question rows, offset pages and descendant previews keep `recent_rank`. The displayed own last-message time does not change; only the sort key and the cursor key do. The Sidebar DTO carries the value as `subtreeActivityTime` (the larger of the persisted value and the row's own overlaid time, so a running Session is current); cursors bind the same value and, like every cursor, a process-instance revision.
- Storage. `session_catalog.subtree_time` is the maintained maximum; `subtree_rank` is its generated negation and is what indexes and `ORDER BY` use. It is not part of `metadata_json`. Three triggers keep it exact for every writer, including a Main that predates it: insert recomputes the row from its already-present children; an update of `last_message_time` or `parent_session_id` recomputes the row's ancestor chain and, after a reparent, the old parent's chain; delete recomputes the old parent's chain. Each recomputation is one statement over the chain, taking at each ancestor the running maximum of its own time and its children outside the chain, so decreases (a deleted or moved newest descendant) are as exact as increases and the cost is one indexed seek per ancestor. Children that lost a deleted parent become roots with their own values. A legacy cycle ends the walk and is not guaranteed exact.
- Upgrade. The catalog stays at schema version 3 (additive, like [D-sidebar-groups](#d-sidebar-groups)). On open the column and `subtree_rank` are added when missing and every row is backfilled in the same transaction; indexes and triggers are `IF NOT EXISTS`. Reopen is a no-op. Additive indexes: `idx_session_catalog_parent_subtree` (maintenance and sibling maxima), `idx_session_catalog_{root,parent}_activity`, and the partial `idx_session_catalog_{agent,node}_root_activity`; Sidebar tree queries use no other index for their ordering. The base recency indexes stay for Flat, Architecture and the other readers.
- Retired manual order ([2026-12-18, user request], [D-sidebar-time-order](../units/webui-session-list.md#d-sidebar-time-order)). The Sidebar list modes are `time` (also when `mode` is omitted) and `flat-time`; `mode=default` is rejected as `SESSION_LIST_MODE_INVALID`, and cursors carry no order parts. The saved `sidebarOrder` is not migrated and nothing reads it. A row keeps it until the row is rewritten from its authority (any semantic save), which drops it; a presentation change (pin, archive, move) writes the stored row and keeps it. Every catalog write, file and hosted, including the hosted import's verbatim copy, sets the `sidebar_order` column from the row JSON, so the two always agree. That matters because an older Main, still possible during a hosted rolling upgrade (reader floor 1) or after a downgrade, sorts Default pages by the column and builds their cursors from the JSON; it shows remaining saved orders and lists rewritten rows by time. Session creation and `move` write only the parent. The order's indexes are dropped on open with the other retired Sidebar objects (`idx_session_catalog_{root,parent,parent_agent}_default` and `idx_session_catalog_{root,parent,agent_root,node_root}_activity_default`); the hosted catalog drops the same indexes in migration 1304.
- Initial child window. Sidebar previews (`childWindow=recent` on `/api/session-list/sidebar` and `/group-pages`; group member windows follow the same rule, [D-sidebar-groups](#d-sidebar-groups)) and first child pages (`window: "recent"` on a `/api/session-list/children` parent without a cursor) hold as many children as are active within the last 24 hours, at most `min(limit, 5)` and with no minimum: a branch without recent children has an empty window ([2026-12-03] user decision, replacing the 2026-11-08 minimum of 3). An empty window still reports `total` and carries no cursor. A child is active by the same subtree activity, and pinned and archived children are not counted. The count is one bounded indexed seek per parent that stops at the maximum. `total`, continuation cursors and `Show N more` (10 per step) are unchanged; a request with a cursor is never windowed. Without the flag, and for the collapsed rail and Architecture, `limit` applies as before.
- Client. A branch target of `INITIAL_BRANCH_WINDOW` (0) means "the server's initial window". The server sizes it on every replay, so previews and default branches follow current activity; any explicit count (after `Show N more`) replaces it, replays with that count and is never shrunk by a refresh. Collapsing a branch discards its target.
- Empty windows ([2026-12-03] user decision). A branch with children whose loaded window is empty renders collapsed with its child count and disclosure, so old roots and branches add no rows; it never renders as an expanded branch holding only `Show N more`. Expanding a branch by hand uses `OPENED_BRANCH_WINDOW`: the same server window, topped up to its 3 most recent children by subtree activity (or all, when fewer exist); an empty window has no cursor, so the top-up is an unflagged first page. Explicit expansion therefore always shows something. Automatic expansion of the current Session's ancestor path keeps the plain window; the current Session stays visible through the exact focus path (`forcedChildren`) even when it is older than 24 hours.
- Source oracle. This ordering intentionally extends ordering by each row's own time. The oracle comparison is scoped rather than extended: its schema comparison excludes the additive objects and its comparison data keeps ancestors at least as new as descendants, while the new behavior has dedicated C# tests. This avoids backporting a feature into a compatibility source that no longer serves runtime traffic.

Open questions: whether an initial window should be latched so it cannot shrink as activity ages out within a mounted Sidebar; whether archived children should count toward the window (they currently do not).
