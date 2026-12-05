# Unit: .NET test suite

Files: `dotnet/Foxwarm.Tests/`

The standalone `scripts/host-e2e.py` uses ordinary owned HTTP actors through clean restarts. Its idle missing/corrupt-authority tail checks the [cold-admission boundary](./session-manager-bootstrap.md): metadata remains available while semantic access fails without provider work or authority reconstruction. It does not require every idle member to be hydrated or rejected during startup.

## Purpose

The xUnit project is the executable contract map for the .NET host: channels/routes, images, memory, model wire/retries/journal, Session admission/turn/save/identity/catalog, Archive storage/lineage, timers/tasks, ToolScript, tools/authorization, and terminal/Code boundaries.

## Stable navigation

Use the directory matching the owning module, then follow the production unit and thread. Representative persistence evidence includes `PersistentSessionTurnTests`, `SessionCatalogMigrationTests`, the shared `SessionAuthorityContractTests`, `ArchiveLineageTests`, `SessionIdentityRecoveryTests`, and `SqliteBatchWriterTests`.

`mainHostRuntimeDelta.e2e.mjs` drives the built original App, an owned normal host and a controlled Responses provider through correlated controls, common runtime projections, real direct/unified/ToolScript delivery metadata, typed notices, real cookie/prefix login and prepared navigation. `mainHostObservation.e2e.mjs` checks that the original App opens the renamed target Chat with both its canonical route/Session identity and renamed header, alongside real observation, Archive and restart effects. These are focused producer/consumer checks, not complete feature-parity evidence.

`FunctionArgumentErrorTests` exercises the shared [argument-error boundary](./session-domain.md#tool-argument-parsing) through normal Session owners and loopback Responses HTTP/WS and Messages peers, including one real sibling channel effect, ordered canonical/Archive pairs and safe error replay in the next physical request. Direct Chat Completions converter/serializer and legitimate object/null/empty-input controls retain the existing transport scope.

`WebUiStartupTests` observes generated-token contents after its owned listener is ready, then checks the token format, private permissions, authenticated health/shutdown and opaque-token preservation across restart. File existence alone does not establish completed startup.

## Contract boundary

TypeScript-to-managed migration stays supported, and the managed readers and migrations keep their tests; no test runs the TypeScript backend to produce legacy data (2026-11-23). Algorithm and protocol comparisons use results recorded at the final TypeScript revision `80f740477c25d3b42165bb0d201e74ebc5fd4479`, frozen `git show` sources, or platform JavaScript such as `JSON.stringify`, `String.prototype.toLowerCase` and the pinned cron libraries. Browser and full-application scenarios start from TypeScript-era data through schema-level seeds (`Fixtures/archive-store-seed.mjs`, `Fixtures/session-worker-store-seed.mjs`) or recorded snapshots (`Fixtures/snapshots/`, restored by `Fixtures/state-snapshot.mjs`); catalog rows go through managed Main's own writer (`Foxwarm.DevTools catalog-fixture`). Current managed installation data does not need to reopen under the retired TypeScript Main (2026-10-25). Tests establish source behavior for the checked revision, not release acceptance or root launcher migration. Documentation-only validation intentionally does not run this project or restart the runtime.

## Fault coverage placement

Deterministic fault subcases belong at actual atomic/store/owner boundaries, using test-owned callbacks or SQLite triggers in owned roots. Normal runtime does not read marker files. `SessionCwdCommitTests`, `SessionNodeCommitTests`, `ForkClearLifecycleTests`, and the MCP/remote-exec/Shell admission tests preserve pre-rename versus committed-error consequences through the existing persistent store. `WebUiAccessTests` uses actual HTTP cold history during credential rotation; `WebUiUploadedFilesTests` checks revocation before/after copy and reports only actual saved files. Normal App drivers retain successful workflows and real protocol/filesystem failures, without filesystem arming/acknowledgement code.

Fixed identity crash/restart cases use the existing DevTools child harness. Launcher tests retain real signals, completed owner state, long temporary paths and independent exec lifetime. They do not combine launcher loss with a deliberately held canonical write. `SessionShutdownTests` separately verifies accepted append drain and cancellation-ignoring failed settlement; that split is not evidence of the omitted combined launcher/deadline scenario.

## Solution

`dotnet/Foxwarm.sln` includes `Foxwarm.Tests` and `Foxwarm.DevTools`. Oracles, controlled peers, seeds, snapshots and corpora belong to `dotnet/Foxwarm.Tests/Fixtures/`; controlled-host entry points belong to `dotnet/Foxwarm.Tests/scripts/`. Feature-local test assets stay beside their consuming tests. DevTools links the conditional-memory and streaming corpora from that test-owned source directory, preserving their output filenames and default command lookup. Build/publish/source-generation helpers remain in `dotnet/scripts/`.

See `dotnet/Foxwarm.Tests/README.md` for direct entry points and [the maintained runner](./test-runner.md) for ordinary suite discovery. Frozen source-oracle revision/path pairs name historical files; moving or deleting today's sources does not change those recorded revisions.

The original-App/local-peer `packages/webui/test/mainHostOctoberAlignment.e2e.mjs` covers the fixed Testing `4f9b9198` Main-local alignment: task scopes/trusted Activity, exec wait fallbacks, qualified native ToolScript calls, explicit JSON-opt-out Anthropic evidence/cache accounting, exact config installation, bounded patch errors, relative pruning, and scored compact/recall restart. It runs only disposable owned hosts and synthetic provider peers; it is not evidence for remote Node/Worker, inbound MCP, restricted access, or external channel runtime parity.

`dotnet/Foxwarm.Tests/scripts/qualify-model-compaction.mjs` launches a disposable normal HTTP host and localhost Responses peer. It qualifies invalid masked config-save preservation, selected-leaf output/image settings with wire overrides, virtual selection, genuine skill retention versus material ordinary pruning, held-planner over-limit tool continuation through the exact owner commit, paired preserve/remove with immutable Archive reads, and a model-tool threshold override above the context limit followed by an over-context complete tool batch and normal request without a planner. The driver uses persisted access-token files and explicitly creates its fixture Agent. `CompactRetentionTests` and `CompactPruningTests` cover retention policy and immutable Archive reads.

`AnthropicStreamingTests` exercises the actual Messages service with synthetic streams and controlled time: indexed UTF-8 accumulation, opaque progress exclusion, terminal/partial boundaries, callback/Stop disposal, cumulative usage and first-output/reasoning/ping deadlines. `packages/webui/test/mainHostAnthropic.e2e.mjs` uses the original App and an owned host/local SSE peer to qualify live progress, message-stop completion without socket EOF, ordered real effects and invalid tool nonexecution, limit notices, JSON opt-out, journal/Archive, concrete replay/filtering, leaf image output and restart. Related JSON fixture peers explicitly opt out rather than relying on the former transport default.

`McpOAuthTests` and `packages/webui/test/mainHostMcpOAuth.e2e.mjs` qualify the [instance-shared outbound OAuth boundary](./dotnet-mcp-oauth.md), including actual administrator routes, browser consent/callback, private saved grants after host restart, distinct trusted Session contexts, native consumers, rotation fences and credential output protection. Notification/inbound/restricted-identity scenarios remain outside this implementation.

`ToolScriptPresentationTests`, `LlmRequestJournalQualificationTests` and the current ToolScript original-App driver cover native versus outer execution text, trusted empty-subcall provenance, guard summaries, request journaling/provider serialization and real Monty nested values. Fork lifecycle tests and the fork/clear original-App driver distinguish manual user ingress from delegated/task handoffs without rewriting inherited history. The normal-host legacy projection and Node consumers additionally qualify the current built boot/recovery and Nodes workbench surfaces; see the [WebUI thread](../threads/dotnet-webui-boundary.md).

`mainHostForkClear.e2e.mjs` observes the tool-created child in the original App's bounded Sidebar before opening the parent Fork menu: backend child completion precedes list replay, and a changed owned row set closes the menu. The Sidebar action and its exact-parent response wait share one awaited operation, so an interaction failure remains the primary error during browser teardown. The fixture retains its fork/clear, Archive lineage, restart and once-only parent-effect assertions.

`PassiveTaskInputTests` covers actual previous-owner Task delivery and explicit release. `dotnet/Foxwarm.Tests/scripts/qualify-attempt-input.mjs` uses one disposable normal HTTP host, an official CLI Node and controllable Responses providers. It verifies actual model/Node switches, alias/effort non-events, missing fallback dedupe, failover, same-leaf recapture, delayed ordinary/Task/exec input, complete tool pairs, passive Task release/dequeue, immutable Archive rows and journal attribution. Retry notice replacements retain their existing mutable-active/immutable-Archive distinction.

Matrix/Weixin protocol, QR/Setup, mixed-lifecycle and original-frontend evidence is mapped in [the transport unit](./dotnet-matrix-weixin.md#verification-and-limits); it uses only synthetic local peers and does not qualify account/vendor permissions.

WeWork configured callback/crypto, native WebSocket ACK/card/media, actual provider progress and partial managed reload tests, Source comparison and original-frontend evidence are mapped in [the WeWork unit](./dotnet-wework.md#verification-and-limits). These synthetic peers do not qualify live accounts or external callback exposure.

The folded WeWork ending increment is exercised by `WeWorkEndingTests`; owner finalization regressions cover terminal versus suspended control, post-final failures and shutdown. `mainHostCommentary.e2e.mjs` qualifies the merged original frontend against actual normal-host request/tool metadata, waiting previews and tool-free live/final output. The incoming frontend fixture additionally covers CTX-local/no-ID inference and explicit-phase precedence.

`ProviderFileConsumerTests.Exec` / `.ExecLifetime` and `mainHostProviderExec.e2e.mjs` qualify the [persistent provider exec boundary](./tools-local-io.md#provider-exec) using independent process fixtures, ordinary Session tools, and distinct Main restarts. They do not qualify real adapters, provisioning, Windows execution, or Source-registry takeover.
