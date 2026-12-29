# Unit: Storage context and store interfaces

Files: `dotnet/Foxwarm/Storage/StorageContext.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionAuthorityBackend.cs`, `dotnet/Foxwarm/Sessions/Storage/FileSessionAuthorityBackend.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionAuthorityCodec.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionQueueJson.cs`, `dotnet/Foxwarm.Tests/Storage/SessionAuthorityContractTests.cs`, `dotnet/Foxwarm.Tests/Storage/SegmentedSessionAuthority.cs`, `dotnet/Foxwarm.Tests/Storage/SegmentedSessionAuthorityTests.cs`, `dotnet/Foxwarm.Tests/Sessions/FileAuthorityTestExtensions.cs`
Secondary files: `dotnet/Foxwarm/Sessions/SessionManager.AgentOps.cs`, `dotnet/Foxwarm/Sessions/Storage/SessionIdentityMoveJournal.cs`, `dotnet/Foxwarm/Sessions/SessionSequenceProjection.cs`, `dotnet/Foxwarm/Sessions/UsageOverview.cs`, `dotnet/Foxwarm/Sessions/TaskStore.cs`, `dotnet/Foxwarm/Secrets/InstanceSecrets.cs`, `dotnet/Foxwarm/HttpServerSettings.cs`, `dotnet/Foxwarm/ToolScript/ToolScriptRunStore.cs`, `dotnet/Foxwarm/Secrets/InstanceKeys.cs`

## Purpose

Domain code reaches persistent state through storage interfaces instead of data-root paths, so a database-backed implementation can be added without changing domain logic. `IStorageContext` holds one runtime's stores. `FileStorageContext` is file mode: the files and SQLite databases under one data directory, implemented by the existing store classes. The runtime selects [capabilities](./hosted-capabilities.md#d-capability-profile) separately at construction; file mode uses `RuntimeCapabilities.File`. The context holds the Session authority backend, the Archive, the identity ledger, the Session catalog, the Task rows, the [proposal store](./proposals.md#store), the model request journal, ToolScript run records, the state documents, the instance credentials and the image and artifact blob stores. Agent memory reads go through an Agent file store built from the Agent catalog.

## D-storage-seams

**Derived design.** [2026-11-26] Each store's interface sits at its existing class boundary, except small whole-document state, which shares one interface ([D-state-documents](#d-state-documents)). The file implementation is today's code, including its failure classification. Interfaces carry no tenant or fencing parameters; a database context binds them per instance. Pure validation and value mapping (`SessionAuthorityCodec`, `SessionQueueJson`, `SessionAuthorityReader.Normalize`, `SessionAuthorityDocument` validation) stay shared static code, so every representation stores and loads the same value.

`StorageFencedException` identifies a transaction refused without a commit because this runtime lost ownership. The [hosted write fence](./hosted-database.md#d-hosted-write-fence) reports it through `TenantFencedException`. [Final Session saves](./session-manager-bootstrap.md#contract-and-side-effects) distinguish this outcome from a failure after commit or an unknown outcome.

`SessionManager` builds a `FileStorageContext` from its data root unless a context is supplied. The atomic-write and canonical-commit test hooks belong to that file context (`FileStorageOptions`). Constructing a file context performs no I/O; `SessionManager` still disposes the catalog when it stops.

File members that exist only for inspection, fixtures and test hooks (the SQLite paths, `SessionCatalog.Upsert`, `QueryObserved`, `BeforeAuthorityProjection`, `Explain`, Vector checkpoints) stay off the interfaces; tests reach them through the casts in `FileAuthorityTestExtensions`.

## Stable symbols and callers

- `ISessionAuthorityBackend.Open` binds an `ISessionAuthority` to one Session lifetime without I/O. `SessionManager.MakeStore` is the only production caller; owner rehydration also goes through it. The Main-owned callbacks (`SessionAuthorityCallbacks`) receive the store's current Session ID, which an identity move can rebind.
- `ISessionAuthority` is the commit and load surface used by `SessionSaveLane`, `SessionRegistry`, `SessionCompactor` and the turn hosts. `PersistentSessionAuthorityStore` is its file implementation ([Session authority store](./session-authority-store.md)).
- The backend's own operations replace every direct `state/sessions` access outside the file implementation:
  - `Exists` is used by identity reservation.
  - `ReadEnvelope` is used by the Task anchor sequence.
  - `ReadRawAsync` and `ReplaceRaw` are used by the administrator debug view and pending-move recovery.
  - `MoveIdentity` is used by identity move and recovery. `SessionIdentityMoveJournal.MoveArtifacts` moves the legacy per-Session artifacts and delegates the authority itself.
  - `DeleteAuthority` and `DeleteLegacyArtifacts` are used by deletion and channel creation compensation. Their `removed` callbacks keep the existing separate "removed" and "durable" deletion stages.
- File-mode-only readers (catalog migration, legacy Archive import, upgrade inspection) still read `state/sessions` directly, because they read upgrade input that a database mode never has.

### Archive

- `IArchiveStore.ForSession` opens one Session's `IArchiveSession` without I/O: the message, block and branch reads and writes of [the Archive message store](./archive-message-store.md), with identical semantics (immutable rows, exact replay, conflict failure, attempt-owned rollback). `SqliteArchiveMessageStore` implements it explicitly over its existing members. Session owners, `ISessionAuthority.Archive`, compaction and Archive tools, continuous history and Main-side Vector recall use the interface.
- The store's installation-level operations replace the Archive SQL that Main ran on its own connections. The SQL moved unchanged into `SqliteArchiveStore`:
  - `AcquireWriter`: the runtime's writer lease.
  - `ResolveCommittedIdentity`: execution-lifetime checks and recovery direction.
  - `HasLifetimeRowsAsync`: the Archive half of identity reservation.
  - `SequenceCounts`: catalog message counts.
  - `RenameIdentity`: identity move and recovery.
  - `RecordDirectEffectAsync`: appends one [direct effect record](./activity-index.md), queued by `ActivityIndex`.
  - `OpenIdentityReader`: usage-overview ownership.
  - `OpenSequenceReader`: the WebUI sequence view.
- Not rerouted: the Vector owner (`VectorService`, `VectorRuntime`, lexical indexing) opens the Archive by path, because it may run in a separate process; Archive migration, import, export and the archive CLI are file-mode tools; and the [activity index](./activity-index.md) still opens the Archive file for its derived tool-effect tables.

### Identity ledger

`IIdentityLedger` covers startup identity evidence, reservations of retired IDs, rename validation and commit, the pending identity-move record and the artifact move that carries it out. `FileIdentityLedger` combines `CommittedArchiveIdentity` and `SessionIdentityMoveJournal` unchanged ([identity moves](./archive-identity-and-moves.md)). `MoveArtifacts` takes the authority move as a callback, so the ledger never reaches the authority itself. Intent, graph and alias-merge validation are static helpers shared with the [hosted ledger](./hosted-archive.md).

### Session catalog

`ISessionCatalogStore` is the instance surface of `SessionCatalog` used by Main: authority publication, identity rewrite, exact and alias resolution, topology, list, group, activity and sequence queries, presentation mutations, deletion, the `Changed` event and the presentation-mutation hook. `Exists` and `OpenIdentityRecovery` serve pending identity recovery. Projection rules and value helpers stay static on `SessionCatalog` ([projections](./session-catalog-projection.md)). The presentation, deletion-selection and identity-rewrite rules are `SessionCatalogRules` over an `ICatalogRowView`, shared by every store ([mutations](./session-catalog-mutations.md)). Migration and upgrade inspection construct their own `SessionCatalog`. The hosted store is `PgSessionCatalog` ([hosted catalog](./hosted-session-catalog.md)).

### Tasks

`TaskStore` keeps every Task rule: validation, permissions, status and assignment transitions, notification and reminder state, and legacy goal migration. It reaches rows only through `ITaskRowStore` (`Sessions/TaskRows.cs`): `Exists` and `Run(TaskRowAccess, …)` give an `ITaskRows` for direct access or a read or write transaction, with row reads, inserts, field updates, notes, notification settlement, filtered lists and counts, children and the legacy-goal lookup. `SqliteTaskRowStore` holds the file-mode SQL, schema and migrations. `PgTaskRowStore` implements the same row contract in [hosted mode](./hosted-tasks-and-toolscript.md#task-rows). `TaskService` receives the row store from the context.

### Model request journal and text redaction

`ILlmJournalStore` (`Models/LlmJournalStore.cs`) is what Main uses of the request journal: request admission, attempt starts and results, chat results, redaction records, reconstruction and listing, usage backfill, and the usage and redaction queries with their change events. `LlmRequestJournalStore` implements it explicitly ([model request journal](../threads/model-request-and-streaming.md)). Legacy JSONL migration, the SQLite authority marker and export stay on the file class; startup runs the migration only for a file journal. `PgLlmJournalStore` implements it in [hosted mode](./hosted-journal.md#journal).

`ITextRedactionStore` (`Models/TextRedactionRecords.cs`) is the slot and known-original cache of `TextRedactor`; `TextRedactionStore` implements it in file mode ([persistence](./model-text-redaction-persistence.md)) and `PgTextRedactionStore` in [hosted mode](./hosted-journal.md#text-redaction-cache), both over the shared `TextRedactionRecordStore`. The same slot digest must return the same ranges after a restart. `InstanceSecrets` opens it through an injectable opener that receives the derived key.

### ToolScript run records

`IToolScriptRunStore` covers the per-run lane, existence, read, owner listing, atomic replace and [retention sweeps](./toolscript-retention.md) of run records under the run's data budget. `ToolScriptRunStore` (`state/toolscript-runs/<runId>.json`) implements it in file mode; `PgToolScriptRunStore` implements it in [hosted mode](./hosted-tasks-and-toolscript.md#toolscript-run-records). `MainToolScript` receives the store from the context ([ToolScript](./toolscript.md)). The record path and the write-stage hook stay on the file class for tests.

### State documents

`IStateDocuments.Open(StateDocumentName)` returns an `IStateDocument` for one whole document: `Exists`, `ReadText`, `ReadFirstAvailable` (the current version, then retained backups), `ReplaceText` (atomic; a failure after publication is `AuthorityCommittedException`) and `EnsureDurable`. Parsing, validation, caching and write serialization stay in the owning class:

| Name | File | Owner | File rules kept |
|---|---|---|---|
| `Timers` | `state/timers.json` | `MainTimers` | absent only under a directory parent ([timers](./tasks-timers.md)) |
| `RunningExec` | `state/running-exec.json` | `LocalExecManager` | missing path reads as absent ([local exec](./tools-local-io.md)) |
| `Channels` | `state/channels.json` | `SessionDeletionChannels` | missing path reads as absent ([deletion storage](./session-deletion-storage.md)) |
| `Nodes` | `state/nodes.json` | `ApprovedNodeRegistry` | owner-only, three rotated backups plus the legacy `.bak`, fallback reads ([external Nodes](./external-nodes.md)) |
| `ChatGptAccount` | `state/chatgpt-account.json` | `ChatGptAccount` | owner-only ([ChatGPT plan](./chatgpt-plan.md)) |
| `McpOAuth` | `state/mcp-oauth.json` | `McpOAuthService` | owner-only ([MCP OAuth](./dotnet-mcp-oauth.md)) |
| `Agents`, `Installation` | `state/agents.json`, `state/installation.json` | `AgentCatalog` | reader-level fence unchanged ([Session domain](./session-domain.md), [isolation migration](./isolation-migration.md)) |
| `Secrets`, `SecretExposures` | `state/secrets.json`, `state/secret-exposures.json` | `SecretStore`, `SecretExposures` | owner-only ([secrets](./dotnet-secrets.md)) |

The Node registry's write-stage hook is the registry's `WriteStage` test property.

### Secrets and instance credentials

- `IKeyRing` (`Secrets/InstanceKeys.cs`) is where the installation master key lives: `Exists` and `OpenOrCreate`. Derivation stays on `InstanceKeys`. `FileKeyRing` is `keys/secrets.key`. `InstanceSecrets` keeps the rule that a missing key is never re-created while an encrypted store exists.
- `IInstanceCredentials` (`Storage/InstanceCredentials.cs`) reads or creates, once and owner-only, the HTTP token, the Node pairing token and the Node event capability secret. Callers trim and validate. `FileInstanceCredentials` keeps each file's existing creation and decoding (strict UTF-8 for the two tokens; the capability secret is created exclusively, flushed and its directory synced). `HttpServerSettings`, `ApprovedNodeRegistry` and `RemoteExecAuthority` take it; the Node hub receives the context's.
- `InstanceSecrets` and the HTTP settings are built by the host entry before `SessionManager` and its context exist, so they default to file implementations of the key ring, documents and credentials from the data root. A database composition passes its own.

### Configuration documents

- `IConfigDocumentStore` (`Storage/ConfigDocuments.cs`) holds the documents Setup and `set_config` install: `Config`, `Models`, `ToolAuthorization`, `Mcp`, `WebUi` and the administrator-only `ApprovalRules` (closed `ConfigDocumentName` set). A document is verbatim bytes; owners keep their own parsing, validation and decoding (`ConfigDocumentText.Decode` decodes like `File.ReadAllText` with UTF-8). Operations: `Exists`, `Read`, `ReadBounded` (the policy read), `ReplaceAsync` (atomic; `AuthorityCommittedException` when only final durability failed), `TryCreateAsync` (create unless present), `Locator`/`PhysicalPath` and `DirectEdits`.
- `FileConfigDocuments` is today's files: `state/config.yaml` (or the captured `HostPaths.ConfigPath`), `state/models.yaml`, `state/tool-authorization.yaml`, `state/webui.json` and the configured MCP path. They are owner-only except the WebUI settings. `ReadBounded` keeps the policy file checks: a regular file that is absent only when missing, a regular-file handle and the byte limit while reading.
- **Callers.** `ModelConfiguration.Documents` serves the app and models documents (startup read, `Capture`, Setup diagnostics and first run, installation, first-run seed, secret sources). `SessionManager.ConfigDocuments` serves `ToolAuthorizationAuthority`, `McpConfiguration` and the WebUI settings: it is the configuration owner's store when that isn't the file store, otherwise the manager's own data-root files, as before. `ActivePath`, `AppPath`, `McpConfiguration.FilePath` and `ToolAuthorizationAuthority.PolicyLocator` are locators. `PolicyPath` is the physical policy file, null when the policy isn't a file; only then does the `policy-read` operation rule have nothing to protect.
- **Freshness.** `ToolAuthorizationAuthority` re-reads a policy that allows direct edits after 10 s; without direct edits the cached policy holds until the installation's invalidation.

### Blobs

`IStorageContext.ImageDecoder` supplies the decoder for the Session manager's image store: local codecs for files or a [worker bound to the database tenant ID](./hosted-image-decoder.md#routing-and-admission), independent of the blob backend.

`IBlobStore` (`Storage/BlobStore.cs`) holds immutable content under string keys: `Exists`, `CreateAsync` (create once; an existing key is kept and reported, or refused), `ReadAllAsync`, `OpenRead`, `List` (keys directly under a prefix) and `LocalPath` (the local file for zero-copy sends, null when blobs aren't local). The context has one store per use:

- **Image originals:** `ImageBlobFiles` keeps `state/image-blobs/<first two>/<blob ID>`, its containment check, flushed writes and directory syncs up to `state/`. `ImageBlobStore` keeps blob IDs, verification of an existing blob's bytes, and legacy path references, which exist only in file mode ([images](./images.md)). WebUI blob routes use `Exists`; channel image delivery sends the `LocalPath` file, or a streamed scratch copy when the blob isn't local ([hosted blobs](./hosted-blobs.md#callers-without-a-local-file)). The provider variant cache stays a local per-process cache. Session authority stores receive the same blob store through the authority backend.
- **Artifacts:** `ArtifactBlobFiles` keeps the owner-only directories and files under `state/artifacts`, keyed `<artifact ID>/<revision>.json` and `<artifact ID>/resources/<SHA-256>`. `ArtifactStore` keeps validation and per-artifact ordering; resources are created before the exclusively created revision ([artifacts](./dotnet-artifacts.md)).
- **Hosted mode** keeps both on S3 or PostgreSQL, as the deployment selects ([hosted blobs](./hosted-blobs.md)).

### Portable transfers

`IStorageContext.OpenTransfers` opens the job store for a supported Agent layout when the WebUI registers the [transfer routes](./agent-transfer-export.md#serving-owner). File mode snapshots the local Agent tree. PostgreSQL can snapshot the Agent store, so operator-profile physical folders have no transfer routes. The job store also supplies the source view and the second-pass snapshot.

### Agent files

`IAgentFileStore` (`Sessions/AgentFiles.cs`) is where Agent files, the installation prompt files and [shared skills](./skills.md#shared-skills) live. Its read half is `Locator`, `FileExists`, `ReadTextAsync` and `List` (entries directly in a directory in ordinal name order, optionally only files matching a platform name pattern, with link flags so callers can reject or skip links), plus `Stat` and `ReadAsync` (bytes with their generation). A null Agent addresses the installation level beside the Agent folders. `AgentMemory` composes the system prompt through it (the framework copies, `00_SYSTEM.local.md`, and inherited `memory/*.md` in ordinal order, rejecting links), and the memory manifest walks it, skipping links. `<memory_file>` blocks show model-relative paths, not locators: Agent memory files relative to the memory directory (the form `ctl memory` takes; `./` is added when a name would otherwise look like its optional `memory/` prefix), editable installation additions and retained framework copies with their installation-root or memory-relative path, and selected non-memory prompt files as `$fw_agentdir/<Agent-folder-relative>` in file mode. Under hosted, selected non-memory files have no path; the bundled framework template, simple-mode section and operator layer have none in either mode. Folder and store prompts under one profile therefore match for the same content ([D-request-prefix-stability](../overview.md#d-request-prefix-stability)). The bundled framework template is a program resource and selected-memory paths are caller-chosen paths; both stay file reads.

The write half (`WriteAsync` with a generation check, `DeleteAsync`, `RenameAsync`, `MakeDirectoryAsync`), its path rules and the hosted implementation are in [hosted Agent store](./hosted-agent-store.md). `IStorageContext.AgentFiles` is the store when the context holds the Agent files (`PostgresStorageContext`), and null in file mode, where `FileAgentFiles` is built from the `AgentCatalog` layout.

**Windows Agent folders.** `FileAgentFiles.Resolve` checks every component of a confined path, including descendants of missing directories, before the filesystem walk. On Windows it rejects device names, trailing dots or spaces, alternate streams and other invalid Windows characters using the same component check as [portable Agent files](./agent-transfer.md). This covers [the `@agent` tools and both copy endpoints](./hosted-agent-store.md#d-agent-folder-endpoint). The shared store syntax still allows these literal names on other systems and in the SQL store.

## D-state-documents

**Derived design.** [2026-11-26] Chosen instead of one interface per state file. Timers, the running-exec registry, channel bindings, the Node registry, MCP OAuth grants, Agent and installation metadata and the encrypted secret documents share one semantics: read the whole document, replace it atomically. One `IStateDocuments` store serves them, with a closed name set: a name is added with its owning class, never chosen by a caller. The file implementation keeps each file's existing failure classification and file mode as per-name rules. A database context maps it to one documents table keyed by tenant and name, with replace under the tenant's lease fence.

`StateDocumentName.TerminalOwners` (`state/terminal-owners.json`, owner-only file; `terminal-owners` in PostgreSQL) preserves [remote member terminal ownership](./terminal.md#browser-ownership) across a Main restart. Hosted import and export copy the document.

`StateDocumentName.Previews` (`state/previews.json`, owner-only file; `previews` in PostgreSQL) holds the [Node HTTP previews](./node-previews.md#identity-persistence-and-hostnames) catalog; hosted import copies it.

`StateDocumentName.SessionSeen` (`state/session-seen.json`, owner-only file; `session-seen` in PostgreSQL) holds the [results each viewer has seen](./session-new-results.md#d-session-new-result). Hosted import and export copy it.

`StateDocumentName.WebPush` (`state/web-push.bin`, owner-only; `web-push` in PostgreSQL) is a tenant-local [encrypted device document](./webui-session-idle-notifications.md#push-devices). It stays with its installation, outside Agent and configuration exports.

## D-session-authority-representations

**User decision (2026-11-26) for a database-backed hosted mode; file mode is unchanged.** There, a Session's authority is a document head plus immutable history segments instead of a whole-document save. File mode keeps one complete JSON document per Session, saved in full.

The contract both representations implement:

- **Value.** A Session lifetime has at most one authority value: the validated envelope (settings, queue, meta, waits, counters, …) with an ordered array of immutable history records. Callers see it only as a `SessionSnapshot`. Load applies the same normalization, Main overlay and typed errors in every representation.
- **Commit.** `CommitAsync`, `CommitCanonicalAppendAsync` and `CommitCompactionAsync` take a complete staged snapshot. The commit is all-or-nothing for the value together with the Archive rows it carries.
  - A precommit failure leaves the previous value in place and removes only the Archive rows this attempt inserted.
  - A committed failure surfaces as `AuthorityCommittedException`.
  - Catalog projection follows commit. Archive-committed notification never changes the result.
- **Delta.** A segmented store finds the longest prefix of staged records that are reference-identical to its last committed root; `SessionHistory` shares unchanged records. It keeps the segments inside that prefix and writes the rest. As a result:
  - saves without history changes (queue, waits, busy, settings) write only the head;
  - appends write the appended records;
  - in-place changes, deletions and compaction rewrite from the segment holding the first changed record;
  - a lifetime with no known root writes everything.
  Reference identity is sufficient, not necessary, for equality, so the worst case only rewrites more.
- **Operations.**
  - Identity move: the file implementation renames the file. A segmented one updates the head, because segments are keyed by a lifetime identifier, not by Session ID.
  - Fork child: its first commit writes the child's own records.
  - Clear: commits an empty history; Archive rows stay.
  - Raw read: returns the assembled stored value.
  - Envelope read: returns the value without `history`.
  - Delete: removes the value; Archive rows stay.

The shared `SessionSegmentPlanner` holds the delta planner and segment policy. The [hosted backend](./hosted-session-authority.md) and the test-only in-memory `SegmentedAuthorityBackend` (over the SQLite Archive) use it; the contract suite runs on every backend.

## Open Questions

### Transaction scope for a database context

There's no cross-store unit of work in file mode: each step is its own durable store call, and pending-move journals and deletion stages provide recovery. A database context is expected to offer one transaction scope wrapping these existing sequences, so each becomes a single commit:

- **Authority commit:** canonical append or compaction Archive rows, the authority head and segments, and the catalog projection.
- **Identity move:** authority head, Archive identity rename, catalog identity rewrite, committed-identity ledger, and channel bindings. The pending-move journal then has nothing to recover.
- **Session and Agent deletion:** authority, catalog rows, channel bindings and Task-ownership effects.
- **Fork:** the child's first authority commit with its Archive branch row and catalog row.
- **Session creation and channel creation compensation.**

Vector indexing stays outside any such scope; it is derived and rebuilt from the Archive.

[2026-11-26] Hosted P1 keeps these sequences over database stores (plan C2); the authority's own commit is one `TenantDb` transaction ([hosted database](./hosted-database.md), [hosted context](./hosted-runtime.md#d-hosted-storage-context)).

### Configuration split and documents

[2026-11-26, resolved in hosted P1] The split of bootstrap, deployment and tenant settings and the tenant configuration documents, with the tool-authorization guarantees that replace the policy file checks, are in [hosted configuration](./hosted-config.md). File mode reads all settings from one configuration as before, through [configuration documents](#configuration-documents).

### Agent folders beyond memory reads

Deferred to the P2 Agent store and `$fw_agentdir` work [2026-11-26]:

- **Skills.** Skill catalogs mix program-resource global skills with Agent skills, and skill runs, resource copies to Nodes and skill scripts work on real file paths.
- **Memory tools.** `ctl memory` read, write, edit, delete and patch share `FileToolCore` and `FileToolWrite` with the workspace file tools, check symbolic-link parents, and decide tool authorization on physical paths.
- **The Agent directory lifecycle in `AgentCatalog`:** discovery by directory enumeration, ownership proof markers, preparation directories published by rename, the symbolic-link-preserving memory copy, and the framework-copy migration. A database Agent representation replaces these rather than wrapping them.

### Activity index

The [activity index](./activity-index.md) keeps opening the Archive SQLite file for its derived tables [2026-11-26]. It gets its own rebuildable interface together with the Vector boundary in P3.

## Tests

`SessionAuthorityContractTests` (abstract) runs as `FileSessionAuthorityContractTests`, `SegmentedSessionAuthorityContractTests` and `PostgresSessionAuthorityContractTests`. `SegmentedAuthorityCountTests` (in memory and Postgres) compares the segmented value with the file document after the same commits and counts what each kind of commit rewrites. `FileSessionAuthorityBackendTests` covers the file backend's own reads, moves and deletion stages. `TaskRowStoreTests` runs one Task action sequence over the SQLite rows and test-only in-memory rows and requires identical results. `StateDocumentsTests` covers absence, replacement, owner-only mode, the timers' parent rule and the Node registry's backup fallback. `InstanceCredentialsTests` covers create-once, owner-only mode and strict decoding. `AgentFilesTests` checks physical locators and link reporting in listings; `AgentFilesContractTests` runs on both stores ([hosted Agent store](./hosted-agent-store.md#tests)). `FileAuthorityTestExtensions` exposes the file paths that file-mode tests stage or inspect, and seeds catalog rows on either backend. `SessionCatalogContractTests` runs on both catalog stores ([hosted catalog](./hosted-session-catalog.md#tests)).
