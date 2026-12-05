# Unit: .NET test suite

Files: `dotnet/Foxwarm.Tests/`

## Purpose

The xUnit project is the executable contract map for the .NET host: channels/routes, images, memory, model wire/retries/journal, Session admission/turn/save/identity/catalog, Archive storage/lineage, timers/tasks, ToolScript, tools/authorization, and terminal/Code boundaries.

## Stable navigation

Use the directory matching the owning module, then follow the production unit and thread. Representative persistence evidence includes `PersistentSessionTurnTests`, `SessionCatalogMigrationTests`, the shared `SessionAuthorityContractTests`, `ArchiveLineageTests`, `SessionIdentityRecoveryTests`, and `SqliteBatchWriterTests`.

`WebUiStartupTests` observes generated-token contents after its owned listener is ready, then checks the token format, private permissions, authenticated health/shutdown and opaque-token preservation across restart. File existence alone does not establish completed startup.

## Contract boundary

TypeScript-to-managed migration remains supported. Managed migration tests and normal-host fixtures read schema-level seeds, native Monty records, or recorded TypeScript-era state restored by `Fixtures/state-snapshot.mjs`; no test runs the retired backend to produce that data. Comparisons use pinned historical source or platform JavaScript where it defines the contract. Current managed installations need not reopen under retired TypeScript Main.

## Fault coverage placement

Fault cases use owned callbacks or SQLite triggers at the atomic store and owner boundaries. `SessionCwdCommitTests`, `SessionNodeCommitTests` and MCP, remote-exec and Shell admission tests distinguish rejected from committed outcomes. HTTP tests use the production route with fixture-owned data.

`ProcessRestartTests` uses the DevTools child harness for identity crash and restart. `SessionShutdownTests` checks complete tool pairs and prevents unstarted calls from running during shutdown. Source launcher tests independently cover parent loss.

## Solution

`dotnet/Foxwarm.sln` includes `Foxwarm.Tests` and `Foxwarm.DevTools`. Oracles, controlled peers, seeds, snapshots and corpora belong to `dotnet/Foxwarm.Tests/Fixtures/`; standalone Shell and native Node onboarding qualification live in `dotnet/Foxwarm.Tests/scripts/`. Feature-local test assets stay beside their consuming tests. DevTools links the conditional-memory and streaming corpora from that test-owned source directory, preserving their output filenames and default command lookup. Build/publish/source-generation helpers remain in `dotnet/scripts/`.

See `dotnet/Foxwarm.Tests/README.md` for direct entry points and [the maintained runner](./test-runner.md) for ordinary suite discovery. Frozen source-oracle revision/path pairs name historical files; moving or deleting today's sources does not change those recorded revisions.

`AnthropicStreamingTests` exercises the actual Messages service with synthetic streams and controlled time: indexed UTF-8 accumulation, opaque progress exclusion, terminal/partial boundaries, callback/Stop disposal, cumulative usage and first-output/reasoning/ping deadlines. `packages/webui/test/mainHostAnthropic.e2e.mjs` uses the original App and an owned host/local SSE peer to qualify live progress, message-stop completion without socket EOF, ordered real effects and invalid tool nonexecution, limit notices, JSON opt-out, journal/Archive, concrete replay/filtering, leaf image output and restart. Related JSON fixture peers explicitly opt out rather than relying on the former transport default.

`McpOAuthTests` and `packages/webui/test/mainHostMcpOAuth.e2e.mjs` qualify the [instance-shared outbound OAuth boundary](./dotnet-mcp-oauth.md), including actual administrator routes, browser consent/callback, private saved grants after host restart, distinct trusted Session contexts, native consumers, rotation fences and credential output protection. Notification/inbound/restricted-identity scenarios remain outside this implementation.

`MainToolScriptTests` runs the real Monty worker. `ToolScriptLifecycleTests` reads earlier Monty snapshots and exercises continuation persistence. `LlmRequestJournalQualificationTests` checks that an independent reader can reconstruct an attempt before it is sent.

`RetrySelectionTests` uses an owned Responses peer to check retry input recapture after a model-key change. `HttpErrorClassificationTests` checks failover to a real second attempt, and `ResponsesPrefixCommitTests` checks replay of completed commentary. `PassiveTaskInputTests` covers passive delivery and explicit dequeue.

Matrix/Weixin protocol, QR/Setup, mixed-lifecycle and original-frontend evidence is mapped in [the transport unit](./dotnet-matrix-weixin.md#verification-and-limits); it uses only synthetic local peers and does not qualify account/vendor permissions.

WeWork configured callback/crypto, native WebSocket ACK/card/media, actual provider progress and partial managed reload tests, Source comparison and original-frontend evidence are mapped in [the WeWork unit](./dotnet-wework.md#verification-and-limits). These synthetic peers do not qualify live accounts or external callback exposure.
