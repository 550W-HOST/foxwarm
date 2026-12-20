# Unit: ACP Agent entry

Files: `dotnet/Foxwarm/Sessions/AcpBinding.cs`

## Enrollment and Session authority

The [dedicated access identity](./dotnet-access-identities.md#d-config-shared-access-identities) can create native Sessions in the configured Agents and reopen only the projects it enrolled. `CreateNamedAsync` saves `acpBinding` (grant ID, primary cwd, stable workspace Node ID) together with the initial placement. The random Node suffix identifies the project on the wire. `SessionCatalog.AcpRows` pages the file catalog by that suffix, filtered by grant, current Agent and optional exact project root. A missing projection confers no access.

Renaming within an Agent preserves the binding. A cross-Agent move removes it from authority and catalog. Clear retains the binding. Fresh child and fork creation do not copy it. Execution rights follow the current parent chain independently of the right to open a Session.