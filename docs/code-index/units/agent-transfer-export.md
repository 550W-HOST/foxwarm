# Unit: Agent transfer export jobs

Files: `dotnet/Foxwarm/Channels/WebUi/WebUIChannel.Transfers.cs`, `dotnet/Foxwarm/Sessions/SessionManager.PortableExport.cs`, `dotnet/Foxwarm/Transfer/Export/TransferSource.cs`, `dotnet/Foxwarm/Transfer/Export/TransferSource.Tasks.cs`, `dotnet/Foxwarm/Transfer/Export/FileTransferSource.cs`, `dotnet/Foxwarm/Transfer/Export/TransferReadStream.cs`, `dotnet/Foxwarm/Transfer/Jobs/TransferJobs.cs`, `dotnet/Foxwarm/Transfer/Jobs/TransferService.cs`, `dotnet/Foxwarm/Transfer/Jobs/TransferWriteStream.cs`, `dotnet/Foxwarm/Transfer/Jobs/FileTransferStore.cs`, `dotnet/Foxwarm.Tests/Transfer/AgentTransferHttpTests.cs`

## Lifecycle

[Administrator requests](./agent-transfer.md#administrator-http-contract) enter `WebUIChannel.RegisterTransferRoutes` through the [ordinary administrator boundary](./dotnet-access-identities.md#browser-boundary-and-retained-effects). No scoped token or signed resource link grants access. Setup advertises export and returns the Agent list's freeze state separately. Signed-in download requests keep their own cancellation linked to the request, host lifetime and expiry. Each stream verifies one part at a time before writing it to the response. Discard and the fifth concurrent download cancel affected readers.

`TransferService` admits one job at a time. The owner-only `state/agent-transfers` directory stores private attempts, pages and atomic job receipts. A job lives beyond its initiating HTTP request. Startup, periodic and demand-driven cleanup reclaim abandoned and expired content. Startup marks a running receipt interrupted and leaves the freeze visible. A retry re-enters preflight under the same job ID with a new attempt. Backup may resume its own interrupted freeze but cannot borrow a later migration's. Unfreeze shares the [direct export lane](./agent-export.md) and reports `busy` if it is occupied.

`ExportPortableAsync` saves the freeze before waiting for input admission, processor claims, compaction and [accepted saves](./session-save-lane-core.md) to settle. Report queued or managed pending Sessions immediately. Stop waiting for active work after 30 seconds. The overall worker deadline is ten minutes. A failed or cancelled backup releases its own freeze; Migrate retains the freeze. Neither mode stops the Agent's running turns.

## Snapshot and publication

`FileTransferSource` emits a stable logical selection. Check raw authority bindings before `SessionAuthorityReader.Normalize` can overlay them. Reject external runtimes (including archived Sessions), busy or stopping Sessions, queued work and pending identity moves. A partial [wait for all Sessions](./session-save-lane-wait.md) holds received input in `meta.wait.waitAll.deferredQueue` outside the ordinary queue. A nonempty deferred queue blocks export with `busy`; a wait with no pending reports can close with `closedWait`. Refuse restricted creator ancestry, legacy isolation and scripted policy. Exclude spill, temporary attachments and approvals. Report dropped inheritance, creator and Node references. An unset Node can select `master` in file mode.

Select the committed ledger before projecting catalog aliases. Omit terminal self-rows and local aliases whose proof crossed the Agent boundary, even after a move back. Archive ownership follows the physical Session key after a move; older rows can retain the prior Agent column. Read one Session at a time and strip replay handles even from nested `compaction.planner.messages` histories.

Select Tasks by creator or owner and resolve aliases. Omit mixed actors, attachments and note authors. Collect eligible IDs before projecting links and ordered notes; detach excluded parents with a report. Leave note IDs, notifications and recovery state local.

Catalog and Archive pages close their commands before the first pass writes any slot. Each authority uses a bounded raw read and ordinary reader. Check canonical paths, selected regular-file handles and hard links. Skip unsafe, executable and temporary files. Read the active authority and Archive, Task and timer stores and emit the selected rows, files, original media and notices to `PortablePackage.WriteAsync`. `TransferWriteStream` seals 1 MiB parts with individual digests. Repeat selection and file hashing without emitting a second package, comparing the transcript, metadata and policy to detect changes.

Reopen the sealed bytes with `VerifyExportAsync`, including the total digest, inventory, graph, media and per-frame checks. Flush paged details. Only an atomic `ready` receipt makes content available. The [offline converter](./agent-transfer.md#offline-conversion) validates the bytes again under the chosen destination name.

## Evidence

`AgentTransferHttpTests` uses the real administrator and scoped HTTP paths, checks backup, migration, busy, failure, recovery and retry, and converts a downloaded package before opening it in another installation. Stalled responses exercise disconnect, discard and shutdown in Kestrel. Every resume requires administrator credentials, even with a matching ETag.
