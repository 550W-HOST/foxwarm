# Unit: Portable Agent transfer

Files: `dotnet/Foxwarm/Transfer/Portable/StandaloneTransfer.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferReports.cs`, `dotnet/Foxwarm.Tests/Transfer/StandaloneTransferTests.cs`, `dotnet/Foxwarm/Transfer/Portable/PortableRecords.cs`, `dotnet/Foxwarm/Transfer/Portable/PortablePackage.cs`, `dotnet/Foxwarm/Transfer/Portable/PortableBounds.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferIdentity.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferSelection.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferHistory.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferInspection.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferArchive.cs`, `dotnet/Foxwarm/Sessions/AgentFilePaths.cs`, `dotnet/Foxwarm.Tests/Transfer/PortablePackageTests.cs`, `dotnet/Foxwarm.Tests/Transfer/PortablePackageTests.Export.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.Export.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.Portability.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferAdmissionTests.cs`, `dotnet/Foxwarm.Tests/Transfer/Fixtures/export-v1.fwagent`, `dotnet/Foxwarm.Tests/Transfer/Fixtures/v1.fwagent`

Secondary files: `dotnet/Foxwarm/Program.cs`, `scripts/foxwarm.js`, `dotnet/Foxwarm/Transfer/AgentExportFiles.cs`, `dotnet/Foxwarm/Sessions/Storage/SqliteArchiveMessageStore.cs`, `dotnet/Foxwarm/Sessions/Storage/SqliteArchiveBlocks.cs`, `dotnet/Foxwarm/Timers/MainTimers.Scheduler.cs`

## Portable Agent export

An administrator can [export one Agent](./agent-transfer-export.md) and its Sessions as a `.fwagent` package. **Migrate** leaves the source frozen until explicit unfreeze. **Backup** releases its own freeze after the snapshot. Keep a downloaded copy before discarding the job. This installation accepts packages through offline conversion to a new data directory.

## Offline conversion

`foxwarm agent convert --input FILE.fwagent --out NEW_DIRECTORY [--import-as NAME]` converts a package to a fresh, bootable file installation. The [public CLI](./model-cli.md) forwards the arguments to `StandaloneTransfer.RunAsync` before Main starts. Paths resolve from the caller's working directory. Parent directories may be links; the input itself must be a readable regular file. The output parent must exist and both the output and its sibling `.report.json` must be new. Exit codes: 0 converted, 1 failed, 2 usage.

`StandaloneTransfer.ConvertAsync` opens a private staging directory next to the destination. Initialize the native stores with ordinary file-mode migrations. `StandaloneStage` streams records to the Agent tree, Session catalog, Archive, Tasks, paused timers and original media. Managed and NativeAOT builds use [generated JSON metadata](./dotnet-serialization.md) for Session authorities. Verify store counts, committed identities, catalog bindings and reopened authorities, then write a fresh installation key and the reader floor required by the carried data. Publish with the [file export](./agent-export.md#stores-and-publication) no-replace rename. A failure removes staging and any newly published report.

The report records `convertedAt` (Unix milliseconds), counts, exclusions, dependencies, omitted names and every identity remap. Review it, memory, skills and rules before starting the installation. Set up models and credentials locally. The first start can add the built-in `main` Agent.

Conversion leaves `state/config.yaml` and `state/token` absent. Point the [fresh installer](./release-packages.md#installed-layout-and-controls) at this data directory before the first start (`--data-dir` or `-DataDir`) to seed the release template and listen on `127.0.0.1`. Starting [Main directly](./host-runtime.md#stable-methods-and-callers) uses `0.0.0.0` unless `bot.httpHost` is configured. HTTP startup creates the token, so a later installer preserves the existing settings. Direct first-run Setup [seeds the template](./session-auto-title.md) on the first models save if the config is still absent.

## Portable inventory

`PortablePackage.InspectAsync` reads a single Agent from a forward-only `.fwagent` stream, validates it and maps its identities for a fresh file installation. `ITransferStage` receives only destination projections. Files, original media and native records stay private until the reader accepts the complete stream, including graph closure, trailer and EOF. Source notices are advisory. The separate [single-Agent file export](./agent-export.md) creates a directory directly.

- Keep display name, description, inheritability, durable directories and regular files. The wire has no links, special files, host metadata or executable modes. Only validated declarative local rules under an unchanged Agent identity can travel. Agent-relative rule roots must stay inside that Agent's folder. No creator relationship, memory inheritance or default Node is installed.
- Every catalog member, including archived and child Sessions, has exactly one native v1 authority. Restore an idle Session with history, including active context blocks, and retain presentation, Archive rows and fork caps. Reject unfinished tool calls. Prompt snapshots, provider replay handles, live spend, waits, questions, queues, Node selection, working directories and routing are excluded. The ordinary startup path builds fresh prompt state before another model request. Keep historical attribution, literals and usage; clear actionable delivery and artifact handles.
- Each image or audio original must be referenced and present exactly once. Check content ID, size, type and applicable dimensions or duration. Probe stored originals independently of model pixel limits. Historical SVG originals are download-only, have no dimensions and are never parsed or rendered by inspection. No inline substitutes, external lookups or installation of runnable artifacts.
- Restore self-contained Tasks with public IDs, creator, owner, links and ordered notes. Restore message timers paused, without run history or pending occurrences. No script or internal timer state is representable. Validate projected rows through the normal Task and timer rules.
- No installation settings, credentials, secret store, bindings, grants, accounting databases, journals, diagnostics or derived indexes travel. Report dependencies, including omitted secret names. A fresh installation has no configured models; report fallbacks and drop efforts tied to missing models. Conversation history can contain credentials and is preserved verbatim in ordinary text and call arguments.

## Identity and admission

A named source can keep its name. `main` requires a new name, and `main` in any case is reserved. Check Agent and Session bindings before normalization. On rename, apply `SessionIdentity.Build(destination, leaf)` to every local ID, including aliases and committed reservations. Bare `x` and legacy `main/x` collide on rebase. Reject ambiguous, cyclic, duplicate or case-colliding identities. An alias must have committed evidence pointing to its canonical owner. Old reservations ending at a deleted identity still reserve their names.

Session moves can leave historical aliases and reservation edges across the Agent boundary. Drop these and all predecessors of an outgoing edge; report each omitted name with the target Session. Rewrite typed references only: Session IDs, alias and reservation endpoints, Archive owners and edges, Task actors and links, note authors and timer owners and targets. Detach an external presentation parent. Require all fork ancestors, cumulative caps, block dependencies and high-water marks to agree.

## `.fwagent` 1.0 wire contract

All framing integers are unsigned little-endian. `FWAGENT\n`, u16 major and u16 minor precede frames. Each frame has a u8 tag, u32 JSON byte length and u32 payload byte length, followed by one strict UTF-8 object and the declared raw bytes. Only regular files and media carry raw payloads. `PortableTag` and the DTOs in `PortableRecords.cs` own tags and camel-case fields. Require all constructor fields without defaults, including nullable ones. Reject unknown versions, required features, tags and semantic DTO fields. Historical messages retain their open fields under the projections above.

Order: header, Agent, catalog, reservations, branches, Archive messages and blocks, authority envelopes each followed by their own active history, Tasks and notes, timers, Agent tree, media, notices, then trailer. Use increasing physical keys per Archive owner, ordinal timer IDs, parent directories before children and zero-based history and note indexes per owner. A `droppedIdentity` notice has `name` and `targetSessionId`; other notices omit the target. The trailer binds per-kind counts and lengths and lowercase SHA-256 over the entire prefix before the trailer frame. Require exact EOF. The digest detects corruption; the receiver still validates every record.

- 512 MiB wire, 256 MiB structured JSON, 200,000 frames, 2,000 Sessions, 20,000 file/directory entries, 4,096 media objects. Bound graph work by the record budget and parent/branch depth by 128.
- Header and trailer each 64 KiB; other JSON frames each 2 MiB. Depth 48, 100,000 tokens per frame, unique property names, finite numbers and safe integers. Each active authority, both on the wire and after reconstruction: 16 MiB and 250,000 tokens.
- File 64 MiB, image 32 MiB, audio 37 MiB. Relative NFC paths: 32 components, 255 UTF-8 bytes each, 4,096 total, Agent plus path at most 2,560. Reject root `tmp` and `.temp`, traversal, drive/UNC, control characters, Windows devices, alternate streams, trailing dot/space, case and normalization collisions, duplicate and file-as-parent entries. Check Session leaves and resulting authority filenames too. New Agent names at most 128 characters.

## Entry points and evidence

The [export service](./agent-transfer-export.md) owns snapshots, storage and cleanup. `PortablePackage.WriteAsync` frames selected records; `VerifyExportAsync` checks source identities and `InspectAsync` validates the destination mapping. `PortablePackageTests` checks both directions against `v1.fwagent`.

`StandaloneTransferTests` boots the converted root, resolves an alias, reads both Sessions and checks refusal of existing destinations and cleanup on late failure. `scripts/model.test.js` drives the installed-command path, including relative paths and exit codes.

`PortablePackageTests` reads a fixed v1 export (provenance in `dotnet/Foxwarm.Tests/Transfer/Fixtures/README.md`) and checks malformed framing, strict JSON, version and budget boundaries. `TransferInspectionTests` and `TransferAdmissionTests` exercise rebasing, graph closure, paths, policy, historical projections and original media admission.

## Administrator HTTP contract

`GET ./api/setup/status` advertises `capabilities.agentTransfers: {export:true, import:false, admissions:true}`. Read `GET ./api/agents` for `agents:[{id,displayName?,frozenForTransfer:boolean,…}]`. Refresh this list after actions and state changes: a freeze can outlive every job. Warn that history can contain credentials before either export mode.

Below, `T` is `./api/agent-transfers`, `J` is `T/{id}`. Create takes a fresh `requestId` (UUID). During receipt retention, the same key and inputs return the current job; conflicting reuse is rejected. `Job` responses are the object itself. Disconnecting does not cancel a job.

| Request | Success and effect |
|---|---|
| `GET T?offset=0&limit=20` | 200 `{jobs:Job[],nextOffset:number|null,occupiedJobId:string|null}`. Newest first, maximum 100 per page. List rows omit `report`. The occupied ID includes pending cleanup. |
| `POST T` | 202 `Job`. Body `{requestId,operation:"export",agent,mode:"migrate"|"backup"}`. One occupied job per installation. |
| `GET J` | 200 `Job`. Poll at 1–2 seconds while active, back off on transient failures. |
| `GET J/report?offset=0&limit=100` | 200 `{items:Detail[],nextOffset:number|null,total:number}` in report order, maximum 100 per page. Ready jobs only. |
| `HEAD J/content`, `GET J/content` | Ready jobs only; see download contract below. |
| `DELETE J` | 202 `Job`. Idempotently cancel active work or discard the package. Stops access immediately; cleanup may continue. The source Agent and any migration freeze survive. |
| `POST J/retry` | 202 `Job`. Body `{attempt:number}` names a failed or expired attempt. A fresh snapshot of the same Agent and mode increments `attempt`. A repeated request for the preceding attempt returns the current job. |
| `POST ./api/agents/{name}/unfreeze` | 200 `{agent:string,frozenForTransfer:false}`. Idempotent for an existing Agent. An unknown Agent returns 400 `invalid_request`. If a snapshot holds the Agent lane, wait or cancel it first. |

### Job and report

```ts
type Job = {
  id: string; operation: 'export'; attempt: number // starts at 1
  agent: string; mode: 'migrate' | 'backup'
  state: 'queued' | 'exporting' | 'ready' | 'failed' | 'cancelled' | 'expired'
  createdAt: number; updatedAt: number; expiresAt: number | null
  progress: { phase: string; bytes: number; totalBytes: number | null; records: number }
  retryable: boolean; cancellable: boolean; cleanupPending: boolean
  error: { code: string; error: string; sessionIds: string[] | null } | null
  bytes: number | null; sha256: string | null; report?: Report | null
}
type Report = {
  inventory: {kind:string; count:number; jsonBytes:number; payloadBytes:number}[]
  excludedStores: string[]; totals: Record<string, number>; details: Detail[]; detailCount: number
  sourceAgent: string; requiresName: boolean; importAs: null; renamed: false
  conflicts: []; conflictCount: 0
}
type Detail = {kind:string; name:string; targetSessionId?:string}
```

`progress.phase` is the state or `preflight`, `settling`, `writing`, `checking`, `verifying`, `cleanup`. Counts may reset between phases. `bytes` and `sha256` describe the sealed package. `requiresName` marks a `main` export for conversion. `details` previews up to 100 items; page the complete notices by `detailCount`. `secret` names an omitted secret. `droppedIdentity` reports the omitted Session and its `targetSessionId`. Other kinds include `inherit`, `createdBy`, `node`, `defaultNode`, `model`, `channel`, `globalRules`, `excludedFile`, `mixedTask`, `detachedParent`, `detachedTaskParent`, `excludedTimer`, `closedWait`, `closedQuestions`, `artifact` and `fileDelivery`.

### Operations and transport

- `queued → exporting → ready`. Persist the per-Agent freeze, wait up to 30 seconds for accepted work to settle, write and recheck the selection, seal and verify. Busy work survives. Ready content expires in 24 hours. Cleanup can briefly prevent admission or retry. Keep compact terminal results for seven days.
- **Migrate** reuses or creates a freeze and leaves it until explicit unfreeze, including on failure, discard or expiry. **Backup** requires an unfrozen Agent and releases its freeze after verification or ordinary failure/cancellation. A crash can leave a visible freeze. An administrator can explicitly unfreeze, or retry the interrupted job if it still owns the freeze.
- Use an ordinary authenticated link to `J/content`. `HEAD` returns 200 and full headers. `GET` returns 200 or 206 for one satisfiable `Range: bytes=start-end`, `bytes=start-` or `bytes=-suffix`. A range can cross parts. Ignore malformed or multiple ranges and mismatched `If-Range` (full 200). A valid unsatisfiable range returns 416 with `Content-Range: bytes */length`; 206 has `Content-Range: bytes start-end/length`. Send exact `Content-Length`, `Accept-Ranges: bytes`, strong `ETag: "<sha256>"`, `Content-Disposition: attachment` with a safe `.fwagent` filename, `application/octet-stream`, `nosniff`, `private, no-store, no-transform` and no content encoding.
- Full and ranged GETs share four slots. A fifth cancels the oldest. Abort ongoing streams on client disconnect, shutdown, discard or expiry. File-mode authentication checks the administrator cookie or Bearer token again on every request, including resumption. The server has no per-login session to revoke; clearing a cookie affects subsequent requests.

### Failures

Transfer errors use `{code,error,sessionIds?}`. Authentication and listener errors can have other bodies. Handle status first: 400 `invalid_request`, 401 missing or invalid credentials, 403 scoped identity, 404 `not_found` for a missing job or export source, 409 `job_occupied`, `request_conflict`, `invalid_state`, `agent_frozen` or `busy`, 410 `expired`, 413 `too_large`, 415 `unsupported_encoding`, 422 `unsupported_agent`, 503 `unavailable`. Job failures include `busy`, `invalid_package`, `source_changed`, `interrupted`, `timeout`, `verification_failed` and `internal_error`. Rely on `retryable` when reissuing a job.

`busy` can identify Sessions with unfinished work or unconsumed input. For unsupported external runtimes, excessive Session state or record size, incomplete tool calls and inline media, `invalid_package` gives a fixed reason and the affected Session ID in `sessionIds`. Keep validation exceptions and history out of job errors.
