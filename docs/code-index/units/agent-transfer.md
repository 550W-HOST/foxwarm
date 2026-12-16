# Unit: Portable Agent transfer

Files: `dotnet/Foxwarm/Transfer/Portable/StandaloneTransfer.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferReports.cs`, `dotnet/Foxwarm.Tests/Transfer/StandaloneTransferTests.cs`, `dotnet/Foxwarm/Transfer/Portable/PortableRecords.cs`, `dotnet/Foxwarm/Transfer/Portable/PortablePackage.cs`, `dotnet/Foxwarm/Transfer/Portable/PortableBounds.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferIdentity.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferSelection.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferHistory.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferInspection.cs`, `dotnet/Foxwarm/Transfer/Portable/TransferArchive.cs`, `dotnet/Foxwarm.Tests/Transfer/PortablePackageTests.cs`, `dotnet/Foxwarm.Tests/Transfer/PortablePackageTests.Export.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.Export.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferInspectionTests.Portability.cs`, `dotnet/Foxwarm.Tests/Transfer/TransferAdmissionTests.cs`, `dotnet/Foxwarm.Tests/Transfer/Fixtures/export-v1.fwagent`, `dotnet/Foxwarm.Tests/Transfer/Fixtures/v1.fwagent`

Secondary files: `dotnet/Foxwarm/Program.cs`, `scripts/foxwarm.js`, `dotnet/Foxwarm/Transfer/AgentExportFiles.cs`, `dotnet/Foxwarm/Sessions/AgentCatalog.Rules.cs`, `dotnet/Foxwarm/Sessions/AgentFilePaths.cs`, `dotnet/Foxwarm/Sessions/Storage/SqliteArchiveMessageStore.cs`, `dotnet/Foxwarm/Sessions/Storage/ArchiveRowAdmission.cs`, `dotnet/Foxwarm/Timers/MainTimers.Scheduler.cs`

## D-portable-agent-transfer

**User decisions (2026-12-16).** An administrator moves one Agent with its durable work. Cloud export precedes Cloud import. File mode shares the portable writer; the offline exit path converts a package to a **new** standalone file installation. No file-mode merge or new recovery reader floor. The trusted [single-Agent command](./agent-export.md#d-agent-export), [installation import](./hosted-import.md#d-hosted-import) and [offline tenant export](./hosted-export.md#d-hosted-export) keep their own contracts. Operator-profile physical folders, in-place file WebUI apply and runnable artifacts are deferred.

- **Migrate** leaves the source freeze persisted, including after failure, until explicit unfreeze. **Backup** releases it after sealing and verification or failure. The snapshot gates the selected Agent; uploads and downloads need no installation downtime. Expiring a job cannot release a migration freeze.
- **Import as** chooses an unused named Agent. A free named source can keep its identity; `main` must be renamed. No implicit suffixes, merges or overwrites.
- No secret store, keys or credential documents. Report omitted secret names. **History is not scrubbed**: tell administrators before export that conversations can contain credentials. Require review of memory, skills and policy before activation.
- Use an uncompressed `.fwagent` stream with authenticated Range downloads and resumable 1 MiB uploads. Beta limits: 512 MiB per package and cumulative imported bytes per tenant, one occupied job per tenant, one heavy worker per replica, 2 GiB deployment staging, 24 hours for upload/preview or ready download, seven days of minimal result metadata.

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

The [export service](./agent-transfer-export.md) owns snapshots, storage and cleanup. `PortablePackage.WriteAsync` frames selected records; `VerifyExportAsync` checks source identities and `InspectAsync` applies a destination probe. `PortablePackageTests` checks both directions against `v1.fwagent`.

`StandaloneTransferTests` boots the converted root, resolves an alias, reads both Sessions and checks refusal of existing destinations and cleanup on late failure. `scripts/model.test.js` drives the installed-command path, including relative paths and exit codes.

`PortablePackageTests` reads a fixed v1 export (provenance in `dotnet/Foxwarm.Tests/Transfer/Fixtures/README.md`) and checks malformed framing, strict JSON, version and budget boundaries. `TransferInspectionTests` and `TransferAdmissionTests` exercise rebasing, graph closure, paths, policy, historical projections and original media admission.

## Administrator HTTP contract

All paths are relative to the tenant WebUI mount. Require a current [browser administrator](./hosted-accounts.md#d-browser-roles) on the serving owner for every request, including `HEAD` and reports. Use the ordinary same-origin login and cookie Origin checks. No public signature, S3 redirect or model tool. Responses are private, `no-store`. Strings from packages and reports are plain text. JSON uses camel case, integer byte counts, Unix milliseconds and lowercase hexadecimal SHA-256. Opaque IDs and revisions are strings. Optional fields can be absent or null. JSON requests are objects, at most 64 KiB. No body is needed on an action with no arguments.

**Discovery.** `GET ./api/setup/status` → `capabilities.agentTransfers: {export:boolean, import:boolean, admissions:boolean}`. Hide the section when absent (including operator profile). File mode offers export only. Cloud advertises import only when the import lifecycle is available. `admissions:false` stops new jobs and retries; existing jobs, cleanup and unfreeze remain accessible. Source choices and the authoritative frozen list come from `GET ./api/agents` → `agents:[{id,displayName?,frozenForTransfer:boolean,…}]`; refresh after actions and state changes. A freeze can outlive every job. The UI must warn about credentials in conversation history before either export mode.

Below, `T` stands for `./api/agent-transfers`, `J` for `T/{id}`. Create and confirm each take a fresh client `requestId` (UUID string); reuse it only to recover the same logical request. During receipt retention the same key and inputs return the current job, and conflicting reuse is rejected. `Job` responses are the object itself.

| Request | Success and effect |
|---|---|
| `GET T?offset=0&limit=20` | 200 `{jobs:Job[],nextOffset:number|null,occupiedJobId:string|null}`. Newest first, maximum 100 per page. List rows omit `report`, `partSha256` and `missingParts`. The occupied ID includes pending cleanup. |
| `GET J` | 200 `Job`. Poll at 1–2 seconds while active, back off on transient failures. Disconnecting does not cancel work. |
| `POST T` | 202 `Job`. Export: `{requestId,operation:"export",agent,mode:"migrate"|"backup"}`. Import: `{requestId,operation:"import",bytes,partSha256:string[]}`. Reserve capacity before freeze or upload. |
| `GET J/report?offset=0&limit=100` | 200 `{items:Detail[],nextOffset:number|null,total:number}` in report order, maximum 100 per page. Available while the detailed report is retained. |
| `HEAD J/content`, `GET J/content` | Ready export only; see download contract below. |
| `DELETE J` | 202 `Job`. Idempotent cancel before confirmation or purge. Ready, failed, expired and already cancelled jobs all return 202. Stops access immediately; asynchronous cleanup may continue. Never deletes an Agent or undoes a publication. |
| `POST J/retry` | 202 `Job` for a retryable failure. Body `{attempt:number}` names the failed attempt. A repeated request for the preceding attempt returns the current job. An expired export or one that failed on `busy` becomes retryable when cleanup finishes. Export starts a fresh snapshot of the same Agent in the original mode, incrementing `attempt`; import revalidates retained sealed bytes and requires new confirmation. |
| `POST ./api/agents/{name}/unfreeze` | 200 `{agent:string,frozenForTransfer:false}`. Idempotent for an existing Agent; independent of job retention. An unknown Agent returns 400 `invalid_request`. During its snapshot, wait for completion or cancel it first. |
| `PUT J/parts/{index}` | 204, including an identical retry. Import only; see upload contract below. |
| `POST J/plan` | 202 `Job`. `{importAs?:string}` seals a complete upload or replans a preview, invalidating the previous revision. Omitting the name requests the original if eligible; an invalid or occupied choice yields a blocked preview. |
| `POST J/commit` | 202 `Job`. `{requestId,planRevision,reviewed:true,displayName?:string}` confirms the current conflict-free review. Omit the display name to retain it; blank clears it. Poll the same ID after reconnect. |

### Job and report

```ts
type Job = {
  id: string; operation: 'export' | 'import'; attempt: number // starts at 1
  agent?: string; mode?: 'migrate' | 'backup'; importAs?: string
  state: 'queued' | 'exporting' | 'ready' | 'receiving' | 'validating' | 'preview'
       | 'confirmed' | 'applying' | 'complete' | 'failed' | 'cancelled' | 'expired'
  createdAt: number; updatedAt: number; expiresAt?: number
  progress: { phase: string; bytes: number; totalBytes?: number; records: number }
  retryable: boolean; cancellable: boolean; cleanupPending: boolean
  error?: { code: string; error: string; sessionIds?: string[] }
  bytes?: number; sha256?: string; partSha256?: string[]; missingParts?: number[]
  planRevision?: string; report?: Report
}
type Report = {
  inventory: {kind:string; count:number; jsonBytes:number; payloadBytes:number}[]
  excludedStores: string[]; totals: Record<string, number>; details: Detail[]; detailCount: number
  conflicts: {code:string; name?:string; error:string}[]; conflictCount: number
  sourceAgent: string; sourceDisplayName?: string; importAs?: string; requiresName: boolean; renamed: boolean
  review?: { memory: string[]; skills: string[]; memoryCount: number; skillCount: number; localRules: number }
}
type Detail = {kind:string; name:string; targetSessionId?:string}
```

`agent` is the source name once known, `importAs` the selected destination. `progress.phase` is the state or one of `preflight`, `settling`, `writing`, `checking`, `verifying`, `uploading`, `planning`, `preparing`, `publishing`, `cleanup`. Progress counts processed records and bytes for the current attempt, may reset on a phase change, and is indeterminate without `totalBytes`. `bytes` is the declared import or sealed export length; `sha256` covers all sealed bytes. Render actions from state and flags; unfreeze uses the Agent registry. Keep at most seven days of compact terminal results; expiry and cancellation invalidate content and detailed reports. `cleanupPending` can temporarily prevent a new job after failure or discard.

An import preview includes `review`: `memory` lists Agent-relative top-level `memory/*.md` paths, `skills` lists directory names immediately under `skills/`, each limited to 100 names. `memoryCount` and `skillCount` are the full counts, `localRules` the number of carried local rules. Other reports may omit it.

An occupied or retained Agent ID gets one `agent_conflict`. Recheck derived IDs and references under the next free name. A `complete` import retains inventory, totals and up to 100 omitted secret names for seven days. `details` contains only those `secret` rows; `detailCount` is the retained length and `totals.secret` the full count. No further paging, review, values or other detail lists. Cancellation and expiry discard the report.

Inventory kinds are the camel-case record names `header`, `agent`, `member` (Sessions), `reservation`, `branch`, `message` (Archive), `block`, `authority`, `history` (active), `task`, `note`, `timer`, `directory`, `file`, `media`, `notice`. `excludedStores` names omitted families. `totals` counts details by kind; `details` and `conflicts` preview up to 100 each. Page the full detail list when `detailCount` is larger. `secret` names each omitted secret without any value. `droppedIdentity` names an omitted Session ID and `targetSessionId` its successor; `remap` uses the same fields for an ID change. Other kinds include `inherit`, `createdBy`, `node`, `defaultNode`, `model`, `modelFallback`, `channel`, `globalRules`, `excludedFile`, `mixedTask`, `detachedParent`, `detachedTaskParent`, `excludedTimer`, `closedWait`, `closedQuestions`, `artifact`, `fileDelivery`. Show unfamiliar kinds as text. A conflict-free import preview has `conflictCount:0`, `requiresName:false` and a `planRevision`. Conflict codes include `name_required`, `invalid_agent`, `agent_conflict`, `session_conflict`, `task_conflict`, `timer_conflict`, `reference_conflict`, `policy_conflict`, `quota_exceeded`. Never infer that the target is free from the local Agent list.

### Operations and transport

- Export: `queued → exporting → ready`. Preflight, persist the per-Agent freeze, wait up to 30 seconds for accepted work to settle, write and recheck the selection, seal and verify. Busy work is reported, never killed. **Migrate** reuses or creates a freeze and leaves it until explicit unfreeze, including on failure, discard or expiry. **Backup** requires an unfrozen Agent and releases its freeze after verification or ordinary failure/cancellation. An interrupted owner leaves a visible freeze for explicit recovery. Ready content expires 24 hours after publication. `failed`, `cancelled` and `expired` are terminal for the attempt.
- Download with an ordinary authenticated link to `J/content`, never an in-memory browser blob. `HEAD` returns 200 with the full headers and no body. `GET` returns 200 or 206 for one satisfiable `Range: bytes=start-end`, `bytes=start-` or `bytes=-suffix`. Full and ranged GETs share four slots. A fifth cancels the oldest. A range can cross parts. Ignore malformed or multiple ranges and mismatched `If-Range` (send full 200). A valid unsatisfiable range returns 416 with `Content-Range: bytes */length`; 206 has `Content-Range: bytes start-end/length`. Send exact `Content-Length`, `Accept-Ranges: bytes`, strong `ETag: "<sha256>"`, `Content-Disposition: attachment` with a safe `.fwagent` filename, `application/octet-stream`, `nosniff`, `private, no-store, no-transform`, no content encoding. Recheck credentials and job on every request; abort ongoing streams on disconnect, shutdown, discard or expiry. Cloud also stops them on login revocation or generation loss. File mode has no server-side login session to revoke; clearing the cookie affects subsequent requests.
- Import: `receiving → validating → preview → confirmed → applying → complete`. Split a nonempty file into 1 MiB parts (last may be shorter). Send their SHA-256 list on creation and compare it and `bytes` on resume. `GET J` returns the list and zero-based `missingParts` while receiving. PUT one raw `application/octet-stream` part at a time with exact length, no encoding or multipart. Acknowledge only durable matching parts. Upload and preview share 24 hours. 429 `capacity` preserves the preview. Under `confirmed`, serve during `preparing` and queue input during `settling`. Poll after reconnect.
- `confirmed → preview` keeps the attempt: `error.code` is `busy` with `error.sessionIds`, or `stale_plan` with a refreshed report. Review again. Confirm a new `planRevision` with a fresh request ID; reusing the accepted key returns the current job.

### Failures

Transfer errors use `{code,error,sessionIds?}` with a stable code, a safe display string and optional affected Session IDs. Authentication, Origin, gateway and listener errors can have other bodies; handle status first. 400 `invalid_request`, `invalid_agent`, `invalid_part`, `invalid_display_name`; 401 sign in again; 403 administrator or Origin denied; 404 `not_found` or unsupported route; 409 `job_occupied`, `request_conflict`, `invalid_state`, `agent_frozen`, `busy`, `part_conflict`, `missing_parts`, `stale_plan`, `plan_blocked`; 410 `expired`; 413 `too_large`; 415 `unsupported_encoding`; 422 `invalid_package`, `unsupported_version`, `unsupported_agent`, `digest_mismatch`; 429 `capacity` or ordinary rate limiting (respect `Retry-After`); 503 `admissions_closed`, `unavailable`. Retry network errors and 502/503 with backoff. Asynchronous failures use the same codes or `source_changed`, `interrupted`, `timeout`, `verification_failed`, `quota_exceeded`, `publication_failed`, `internal_error`; rely on `retryable` and never retry a confirmation with a new key after a lost reply.

On export, `busy` can identify Sessions with unfinished work or unconsumed input. For unsupported external runtimes, excessive Session state or record size, incomplete tool calls and inline media, `invalid_package` gives a fixed reason and the affected Session ID in `sessionIds`. Keep validation exceptions and history out of job errors.

### Publication boundary

[Cloud import](./agent-transfer-import.md) may publish only transformed records from a complete validation of sealed bytes: identity resolution, Archive graph and fork caps, media closure and trailer. Re-streaming requires repeating all those checks. Bind the revision to bytes, choices, importer and target settings. Recheck under the fence, draining only that tenant. A single create-only transaction publishes state and the receipt before normal activation. Cleanup owns job data only.

## Open Questions

Unconfirmed: capacity measurements and worker deadlines for deployment qualification; future portable artifact families and operator-profile adapters.
