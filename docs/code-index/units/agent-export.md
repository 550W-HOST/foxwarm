# Unit: Single-Agent file-mode export

Files: `dotnet/Foxwarm/Sessions/SessionManager.AgentExport.cs`, `dotnet/Foxwarm/Transfer/AgentExport.cs`, `dotnet/Foxwarm/Transfer/AgentExport.Documents.cs`, `dotnet/Foxwarm/Transfer/AgentExport.Tables.cs`, `dotnet/Foxwarm/Transfer/AgentExportFiles.cs`, `dotnet/Foxwarm/Secrets/SecretStore.Export.cs`, `dotnet/Foxwarm.Tests/Sessions/AgentExportTests.cs`

## D-agent-export

For a `.fwagent` package, use the [WebUI export](./agent-transfer-export.md) and the [offline converter](./agent-transfer.md#offline-conversion). The direct export below has a different inventory, including owned secrets.

**User decision (2026-12-09).** Move an Agent with its Session history using a standalone file installation. The export selects one Agent and all its catalog members, including children and aliases; the target has a new key and no source instance credentials. A normal first boot may create the built-in `main` Agent. An export neither changes what `main` means nor reassigns Session IDs or Node IDs. Deleting the source is a separate administrator action.

`ctl agent export <agent> --out <directory> [--journal] [--wait <seconds>]` freezes the Agent before collecting its state. The source stays frozen on success and when busy work prevents export. The administrator can retry or use `ctl agent unfreeze <agent>`. The transfer state in `agents.json` survives restart; its presence requires installation reader level 4. The first freeze permanently raises the source installation's minimum reader level to at least 4, even after unfreeze. The export removes that state in the copy and sets the target reader floor from the carried metadata.

## Admission and authority

Agent membership changes (including new Sessions and forks), input to the ordered queue, and processor starts all check the same Agent freeze. Already running turns can settle. History and catalog readers continue to use their existing paths. The Agent list and System panel indicate the freeze. The source records the export time and destination after publication.

The model commands retain their builtin identities under [tool authorization](./tool-authorization.md). Export carries `agent.manage`, Main-local source reads, destination writes and [secret facts](../threads/secret-references-and-redaction.md#secret-destination-facts) for the names that will be resealed. Unfreeze carries `agent.manage`. The report and standalone root go to the Main server filesystem, not the calling Session's Node.

## Stores and publication

The export's minimal app configuration leaves Vector unspecified. A hosted destination can rebuild from the Archive with its deployment's embeddings configuration; an explicit `vector: false` in a full installation remains an opt-out. See [hosted import](./hosted-import.md).

The Agent's metadata row is copied, so its display name and description travel with it. Memory inheritance is cleared. When all creator ancestors have empty authorization layers, the copy clears `createdBy` and reports the original creator. Export refuses ancestors with restrictions: neither dropping their layers nor concatenating their first-match rules preserves their intersection.

- Authority JSON is copied as bytes; catalog and alias rows are inserted directly into an initialized destination. SQLite reads the live source with its WAL. Derived indexes and counts belong to the destination stores. Archive messages, blocks, branches, direct effects and selected identity reservations survive the move.
- Tasks follow creator or owner; their notes travel with them. References to outside Sessions are retained and reported. A missing parent Task is detached and reported to keep the destination's foreign key valid. Timers, ToolScript runs and bindings follow their owning Session. [ToolScript retention](./toolscript-retention.md) pauses file deletion while any export is selecting and verifying runs, since both passes read the shared directory. Review proposals and runs follow their Agent, and watermarks and facts follow the selected Sessions.
- The usage ledger travels independently of `--journal`; the flag adds selected requests, attempts and referenced objects. Image blobs and artifact revisions and resources follow references in the authority and Archive. Node workspaces follow the referenced Nodes. Only the Agent's own folder travels; its temporary directories, links, executables, special files and files outside the hosted file limits are reported. Resolve the installation path for local media and the Agent folder's parent for the tree walk. As in [portable export](./agent-transfer-export.md#snapshot), the Agent folder itself must not be a link.
- `SecretStore.ExportOwned` reseals every selected version, preserving ownership and retirement metadata. Instance and other Agents' secrets stay behind. The standalone key also gives fresh text-redaction identity; redaction caches are not portable.
- Global authorization, channel and model configuration, access identities, Node credentials, MCP configuration, logs and derived Vector state belong to the installation. The sibling `<directory>.report.json` identifies omitted stores, dangling references, selected counts and dependencies. Before publishing into a new path, the export opens the staged stores again and compares the selected data with the source. Directory publication uses no-replace rename, including on POSIX systems where ordinary rename can replace an empty directory.
