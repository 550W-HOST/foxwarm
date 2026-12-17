using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Code;

// The Explorer namespace mirrors the agents directory: /<agent>/... belongs to that Agent,
// /00_SYSTEM.local.md and /@skills/... belong to the installation.
internal sealed class CodeAgentFiles(IAgentStore store, string? agent, string path)
{
    private bool Root => agent is null && path.Length == 0;
    private bool Shared => agent is null && !Root && path != FrameworkPrompt.LocalFileName;

    internal static CodeAgentFiles Resolve(IAgentStore store, string? target)
    {
        if (target is null || !target.StartsWith('/'))
            throw new CodeServiceException("InvalidPath", "An Agent file path is required.");
        if (target == "/") return new(store, null, "");
        var parts = target[1..].Split('/', 2);
        if (parts is [FrameworkPrompt.LocalFileName]) return new(store, null, parts[0]);
        if (parts[0] == Skills.SharedDirectory)
            return new(store, null, AgentFilePaths.Require(target[1..]));
        if (!AgentCatalog.IsValidName(parts[0]) || !store.AgentExists(parts[0]))
            throw AgentFileErrors.NotFound(target);
        var path = parts.Length == 1 ? "" : AgentFilePaths.Require(parts[1]);
        return new(store, parts[0], path);
    }

    private void RequireMutable(bool createDirectory = false)
    {
        if (path.Length == 0)
            throw new CodeServiceException("NoPermissions", "Agent folders are managed in Management Center › Agents.");
        if (Shared && path == Skills.SharedDirectory && !createDirectory)
            throw new CodeServiceException("NoPermissions", "Only files and folders inside the shared skills folder can be changed.");
    }

    internal JsonObject Stat()
    {
        var stat = Root ? new AgentFileKind("directory", 0, DateTime.UnixEpoch)
            : store.Kind(agent, path) ?? throw AgentFileErrors.NotFound(path);
        var time = new DateTimeOffset(stat.LastWriteUtc).ToUnixTimeMilliseconds();
        return new() { ["type"] = stat.Kind == "directory" ? 2 : 1, ["ctime"] = time, ["mtime"] = time, ["size"] = stat.Length };
    }

    internal JsonObject List()
    {
        var entries = new JsonArray();
        void Add(string name, bool directory) => entries.Add(new JsonObject { ["name"] = name, ["type"] = directory ? 2 : 1 });
        if (Root)
        {
            if (store.FileExists(null, FrameworkPrompt.LocalFileName)) Add(FrameworkPrompt.LocalFileName, false);
            if (store.Kind(null, Skills.SharedDirectory)?.Kind == "directory") Add(Skills.SharedDirectory, true);
            foreach (var name in store.Agents()) Add(name, true);
        }
        else
        {
            if (Stat()["type"]!.GetValue<int>() != 2) throw new CodeServiceException("FileNotADirectory", "Not a directory: " + path);
            foreach (var entry in store.List(agent, path)) Add(entry.Name, entry.IsDirectory);
        }
        return new() { ["entries"] = entries };
    }

    internal async Task<byte[]> ReadAsync(CancellationToken token)
    {
        if (path.Length == 0) throw new CodeServiceException("FileIsADirectory", "Is a directory.");
        return (await store.ReadAsync(agent, path, token)).Bytes;
    }

    internal async Task<JsonObject> WriteAsync(HttpContext context, bool create, bool overwrite)
    {
        RequireMutable();
        var token = context.RequestAborted;
        var limits = store.Limits;
        if (context.Request.ContentLength > limits.FileBytes) throw AgentFileErrors.FileTooLarge(path, limits);
        if (context.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } size)
            size.MaxRequestBodySize = limits.FileBytes == long.MaxValue ? null : limits.FileBytes + 1;
        var existing = store.Stat(agent, path);
        if (existing is null && !create) throw AgentFileErrors.NotFound(path);
        if (existing?.IsDirectory == true) throw new CodeServiceException("FileIsADirectory", "Is a directory: " + path);
        if (existing is not null && !overwrite) throw AgentFileErrors.Exists(path);
        var bytes = await CodeFileService.ReadBoundedAsync(context.Request.Body, limits.FileBytes, token);
        await store.WriteAsync(agent, path, bytes, existing?.Generation ?? 0, token);
        return new() { ["success"] = true };
    }

    internal async Task<JsonObject> MutateAsync(string operation, JsonObject body, CancellationToken token)
    {
        RequireMutable(operation == "create-directory");
        switch (operation)
        {
            case "create-directory" when agent is not null || Shared:
                await store.MakeDirectoryAsync(agent, path, token);
                break;
            case "delete":
                await store.DeleteAsync(agent, path, CodeFileService.Bool(body["recursive"]), null, token);
                break;
            case "rename":
                var target = Resolve(store, body["newPath"]?.GetValue<string>());
                target.RequireMutable();
                if (target.Agent != agent || target.Shared != Shared)
                    throw new CodeServiceException("NoPermissions", "Cannot rename across Agent or installation folders.");
                await store.RenameAsync(agent, path, target.Path, CodeFileService.Bool(body["overwrite"]), token);
                break;
            default:
                throw new CodeServiceException("NoPermissions", "Unsupported Agent folder operation.");
        }
        return new() { ["success"] = true };
    }

    private string? Agent => agent;
    private string Path => path;
}
