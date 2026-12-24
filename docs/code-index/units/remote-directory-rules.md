# Unit: Remote directory rules

Files: `dotnet/Foxwarm/Tools/Authorization/RemotePaths.cs`, `dotnet/Foxwarm/Nodes/NodeConnectionHub.Paths.cs`, `dotnet/Foxwarm.NodeCore/NodePathPolicy.cs`, `dotnet/Foxwarm.NodePrimitives/CanonicalPaths.cs`, `dotnet/Foxwarm.NodePrimitives/NodePathProtocol.cs`, `dotnet/Foxwarm.Tests/Tools/RemotePathPolicyTests.cs`

## Purpose

Lets the directory conditions of [tool authorization](./tool-authorization.md) decide paths on Nodes whose filesystem Main can't see. The rule syntax is in `skills/access-control/references/tool-policy.md`.

## D-remote-directory-rules

[2026-12-24, user decision] Directory rules decide paths on other Nodes, for reads, writes, edits, patches and file transfers. There is no separate field to opt a rule in: a directory applies on the Node each path is on, and existing Node conditions narrow it. The user accepted that old unscoped rules now also apply on other Nodes.

- **Facts.** `RemotePaths.ResolveAsync` runs in `AssessToolAsync` and in the inbound MCP checks. It asks a Node only when an enabled directory rule with a literal absolute directory can match the caller, tool and Node, and sends the paths and those directories together. Directories with `${...}` name Main locations, so no remote path is inside them. Comparing text on Main is not enough: `..` and symlinks would leave the directory.
- **Unknown.** Without an answer the location is unknown. A restrictive rule then matches and a grant does not, in both rule versions. A case-only difference on a case-insensitive Node is unknown too.
- **Working directory.** Relative paths use the placement the invocation captured (`ToolApprovalScope.Placement`). `exec.cwd` uses the same facts; an operation rule also sees the directory of an exec without `cwd`, for internal callers.
- **Approvals.** The fingerprint contains each path's resolved location, so an approval doesn't cover a path that moved while it waited. It leaves out `NodePaths` (where the rules' directories are), which every check reads again, as for master directories.
- **Explanation.** A probe may ask the Node; its additional obligations only reuse what the probe asked (`PathInspectionRecord`).

## Path resolution service

A resident Node offers `path-resolution` version 1 (`NodePathProtocol`). `NodePathPolicy.Resolve` uses the `NodePaths` rules of the tools themselves, then `CanonicalPaths.Potential`, which Main shares. It follows links as the filesystem does, including `..` after a link inside link text, and keeps missing components below the nearest existing parent. On Windows the existing part takes the name the filesystem reports; device paths and alternate data streams are not resolved. Provider Nodes and `--stdio` hosts don't offer the service, so their locations are unknown.

## Recheck before the effect

`ToolApprovalScope` keeps the locations a check resolved, and the hub sends them with the effect: `expectedPaths` for file tools, `expectedCwd` for exec, `expectedPath` for transfers and the administrator read. The Node resolves again right before the effect and refuses with `PATH_CHANGED` on a difference. A patch checks all its paths before the first change; a streamed write checks again before the final rename. Effects that replace or delete the entry itself (transfer writes, patch deletes) also refuse a final symlink. If the connection was replaced by a client without the service, nothing is sent. The window between that check and the system call remains.

## Tests

`RemotePathPolicyTests` runs a real Node client: new files, `..`, symlinks, patches, both copy ends, delivery, exec directories, old and offline Nodes, and a directory replaced during an approval.
