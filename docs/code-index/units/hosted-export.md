# Unit: Offline hosted tenant export

Files: `dotnet/Foxwarm/Hosted/Export/HostedExport.cs`, `dotnet/Foxwarm/Hosted/Export/ExportTables.cs`, `dotnet/Foxwarm/Hosted/Export/ExportFiles.cs`, `dotnet/Foxwarm/Hosted/Export/ExportSecrets.cs`, `dotnet/Foxwarm.Tests/Hosted/HostedExportTests.CodeWorkspaces.cs`, `dotnet/Foxwarm.Tests/Hosted/HostedExportTests.cs`, `dotnet/Foxwarm.Tests/Hosted/HostedExportTests.Operator.cs`, `dotnet/Foxwarm.Tests/Hosted/HostedExportTests.Fence.cs`, `dotnet/Foxwarm.Tests/Hosted/HostedExportTests.Rotation.cs`, `dotnet/Foxwarm.Tests/Hosted/HostedExportTests.S3.cs`

Secondary files: `dotnet/Foxwarm/Hosted/HostedCli.cs`, `dotnet/Foxwarm/Program.cs`, `dotnet/Foxwarm/Secrets/InstanceKeys.cs`, `dotnet/Foxwarm/Secrets/RedactionContinuity.cs`, `dotnet/Foxwarm/Hosted/Import/HostedImport.cs`, `dotnet/Foxwarm/Hosted/Import/ImportRun.Phases.cs`

## D-hosted-export

`foxwarm hosted export --tenant <slug> --data-root <new-dir> [--journal] [--deployment-config <file>]` creates a standalone file-mode installation for backup or offboarding. The destination's parent must exist. The deployment configuration, from the option or `FOXWARM_DEPLOYMENT_CONFIG`, selects the same blob backend as the serving replicas. Export uses the application and migration database URLs and the current/optional previous KEK files from [hosted bootstrap](./hosted-database.md#d-hosted-bootstrap).

**Offline only; independent of deletion (2026-11-29).** Suspend the tenant and wait for its lease to be released or expire. Export holds the tenant and lease row locks, in lifecycle order, through the last payload read. This waits out old transactions and excludes resume, deletion, renewal and takeover during the copy. Only the control transaction uses migration credentials; tenant reads use the application role with tenant-scoped RLS. Before any payload read, the application connection checks that its database contains the tagged lock connection, its lease relation is the locked relation and row security is active. A committed S3 delete claim can outlive its collector transaction, so export checks for pending deletes under the control locks and refuses until collection finishes. An incomplete identity move, incompatible reader, or locked key also refuses export. The operator profile additionally requires its stopped or storage-fenced [master volume](./hosted-master-host.md#d-hosted-master-host): a database lock does not revoke physical file handles.

Export writes to a private sibling directory and publishes it by exclusive rename after the lock transaction commits. Failure leaves the requested destination untouched, even if another process creates an empty directory at that name while the export runs. An interrupted process can leave a private `.foxwarm-export-*` staging directory in the parent. The hosted tenant remains suspended; the operator chooses whether to resume or delete it. Running both installations with the same inbound Node and webhook credentials duplicates trust; use the offline copy accordingly. The command prints counts and any HTTP token replacement, never the token. Exit codes: 0 exported, 1 failed, 2 invalid usage, 78 preflight refusal.

### File representations

Web Push credentials and browser subscriptions belong to the original installation and are skipped. The serving-owner [portable Agent transfer](./agent-transfer.md) selects one Agent and has its own inventory.

| Hosted authority | File reader |
|---|---|
| Session heads, parts and immutable segments | Raw assembled JSON at `state/sessions/<id>.json`; includes authority without a catalog row |
| Catalog, aliases | `catalog.sqlite` rows, preserving projection-only metadata including the v4 reply excerpt; SQLite maintains its own grouping and activity objects |
| Proposals, review runs, Session review watermarks and fact ledger | `state/proposals.sqlite`, verified by row count and content in key order |
| Archive messages, blocks, branches, direct effects; committed identity reservations | `archive-store.sqlite` and matching `session-id-reservations.jsonl`; both SQLite authority markers and `migrationVersion.json` are written |
| Tasks and notes, timers, ToolScript runs | `tasks.sqlite`, `timers.json`, individual run JSON files |
| Request journal | Usage and redaction ledgers always; `--journal` adds objects, requests, starts, results and usage-ledger coverage with equivalent SQLite rowids |
| Agent files and directories | `agents/`, including installation-level files and large referenced blobs. The operator profile copies only `<FOXWARM_AGENTS_DIR>/<tenant_id>`; literal symlink targets and Unix permission bits are retained. Links are not followed. Special files refuse export. |
| Images and artifacts | All keys in the tenant's PostgreSQL stores or S3 object-identity prefixes, copied to the native file layout. S3 export issues only LIST/GET; it does not probe writes. |
| Config and state documents | Native file paths, including Agent metadata and isolation fields, installation reader floor, Node registry, channel bindings and cursors. Shared deployment endpoints, operator grants and ceiling policies are not tenant settings. |
| Code workspaces | Each entry of the `code-workspaces` document as `state/vscode-web/node-<escaped id>.code-workspace`, its text byte for byte ([D-code-workspace-document](./code-services.md#d-code-workspace-document)) |

Hosted vectors and derived search checkpoints are omitted. When enabled, file mode rebuilds its indexes from the exported Archive; there is no pgvector-to-LanceDB transfer. If the hosted config has a legacy `llm.ollamaBaseUrl` but no `vector` setting, export writes `vector: false` so the standalone owner stays disabled. Cluster lease, operator, login, provider and log records have no file-mode authority in this copy.

### Keys and identity

The fresh owner-only `keys/secrets.key` is sufficient to open the installation. All secret versions retain their metadata and are resealed under that key. Native file-mode OAuth and instance credentials use their existing private file representations. Export preserves recoverable Node and HTTP tokens. When hosted login uses a verifier-only versioned credential, export generates a new standalone HTTP token and names `state/token` in the summary.

Redaction's placeholder HMAC and lookup HMAC identify previously issued placeholders and cached slots. Only these two derived subkeys survive: wrapped under the fresh key, with slot and known payloads resealed under its new AES key. Export can read both payload generations of an interrupted DEK rotation. The wrapped subkeys are stored in a version-2 key file (older readers reject it), independently of the disposable result cache, and in the cache's `redaction-continuity-v1` metadata. Ordinary file keys remain version 1. [Full import](./hosted-import.md#d-hosted-import) installs continuity even if the exported cache was removed and gates the tenant against pre-continuity hosted readers. It uses the retained import fingerprint to preserve the one-live-destination check across offboarding. For a natively provisioned tenant, export preserves the fingerprint derived from its original key across DEK rotations. Exports taken before and after rotation claim the same import identity without copying the original master key.

### Acceptance

`HostedExportTests` imports a real file-store fixture, exports it, then boots file-mode `MainHost` on the new root, reads the stored question context and call sequence, and completes a further model turn with no hosted database or KEK. The operator tests cover physical file modes, links, volume boundaries and exclusive publication. The S3 test covers tenant namespace selection including large Agent contents. The rotation test covers secret and cache readability during interrupted rotation, the versioned login replacement, and full import provenance and continuity after deletion.
