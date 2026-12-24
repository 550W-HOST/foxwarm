using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal const int BriefLimit = 256 * 1024;
    private static readonly UTF8Encoding BriefUtf8 = new(false, true);

    // Only bound Sessions participate. Physical writes can come from another Agent, so use
    // the same absolute path the file tool reports; the store endpoint is Agent-relative.
    private readonly ConcurrentDictionary<string, (string Agent, string File)> briefFiles = new();

    private void WatchBrief(string id, string agent, string path) =>
        briefFiles[id] = (agent, AgentStore is null
            ? Path.GetFullPath(path, AgentDirectory(agent))
            : AgentFolderPaths.Variable + "/" + path);

    internal async Task<JsonObject> SessionBriefAsync(SessionOwner source, JsonObject args, CancellationToken token)
    {
        Keys(args, ["sessionId", "path", "clear"], []);
        using var use = await UseRequiredAsync(OptionalString(args, "sessionId") ?? source.Id);
        var owner = use.Owner;
        if (owner.Id != source.Id && !IsDescendantSession(owner.Id, source.Id))
            throw new InvalidOperationException($"Session `{owner.Id}` is not this Session or one of its descendants.");
        var clear = OptionalBool(args, "clear") == true;
        if (OptionalString(args, "path") is { } raw)
        {
            if (clear)
                throw new InvalidDataException("clear=true cannot be combined with path.");
            var path = AgentFolderPaths.StorePath(raw);
            if (!path.EndsWith(".md", StringComparison.OrdinalIgnoreCase)
                || path.StartsWith("memory/", StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("A brief must be a .md file outside memory/.");
            var (read, files) = PromptFileRead(source.Agent, owner.Agent, path);
            await AuthorizeToolAsync(source, read, files, token);
            if (FolderFiles.Kind(owner.Agent, path) is { Kind: not "file" })
                throw new InvalidDataException("A brief must be a regular file.");
            await owner.Entry.SaveLane.CommitSettingsAsync(new JsonObject { ["briefPath"] = path }, models);
            WatchBrief(owner.Id, owner.Agent, path);
        }
        else if (clear)
            await ClearBriefAsync(owner);

        var result = await ReadBriefAsync(owner.Id, token);
        result.Remove("text");
        result["sessionId"] = owner.Id;
        return result;
    }

    internal async Task ClearBriefAsync(SessionOwner owner)
    {
        await owner.Entry.SaveLane.CommitSettingsAsync(new JsonObject { ["briefPath"] = null }, models);
        briefFiles.TryRemove(owner.Id, out _);
    }

    // Direct calls and ToolScript subcalls settle here with their actual paths, before any
    // truncation or filtering for display or audit. A file can serve several Sessions.
    internal async Task BriefFilesChangedAsync(string agent, JsonArray paths)
    {
        if (briefFiles.IsEmpty)
            return;
        foreach (var item in paths.OfType<JsonObject>())
        {
            var node = SessionWait.Text(item["nodeId"]);
            if (node != (AgentStore is null ? "master" : AgentStorePaths.Endpoint))
                continue;
            var path = SessionWait.Text(item["resolved"]);
            foreach (var (id, binding) in briefFiles)
                if (binding.File == path && (AgentStore is null || binding.Agent == agent))
                    await RefreshBriefAsync(id);
        }
    }

    private async Task RefreshBriefAsync(string id)
    {
        try
        {
            await ReadBriefAsync(id, CancellationToken.None);
        }
        catch (Exception error)
        {
            // Presentation failures must not turn a successful write into a failed tool call.
            Console.Error.WriteLine($"Could not refresh brief for {id}: {error.GetType().Name}");
        }
    }

    internal async Task<JsonObject> ReadBriefAsync(string id, CancellationToken token, bool includeCodeTarget = false)
    {
        var row = await Catalog.QueryAsync(() => Catalog.Get(id));
        if (SessionWait.Text(row?["briefPath"]) is not { } path)
            return new() { ["state"] = "unbound" };
        var agent = SessionWait.Text(row!["agent"])!;
        var stamp = new JsonObject { ["state"] = "missing" };
        string? text = null;
        try
        {
            // File-mode Stat reads the whole file to compute its generation. Use metadata
            // only, then take bytes and generation together from the bounded read.
            if (FolderFiles.Kind(agent, path) is { Kind: "file" } info)
            {
                stamp["bytes"] = info.Length;
                stamp["updatedAt"] = new DateTimeOffset(info.LastWriteUtc).ToUnixTimeMilliseconds();
                var file = await FolderFiles.ReadBoundedAsync(agent, path, BriefLimit, token);
                if (file is null)
                    stamp["state"] = "too-large";
                else
                {
                    stamp["bytes"] = file.Bytes.Length;
                    stamp["generation"] = file.Generation.ToString(System.Globalization.CultureInfo.InvariantCulture);
                    try
                    {
                        var decoded = BriefUtf8.GetString(file.Bytes).TrimStart('\uFEFF');
                        if (!decoded.Contains('\0'))
                            text = decoded;
                    }
                    catch (DecoderFallbackException) { }
                    stamp["state"] = text is null ? "not-text" : "ok";
                }
            }
        }
        catch (FileNotFoundException) { }
        catch (IOException)
        {
            stamp["state"] = "unavailable";
        }
        if (!JsonNode.DeepEquals(row["brief"], stamp))
        {
            var change = await Catalog.SetBriefAsync(id, path, stamp);
            if (change.ChangedIds.Length > 0)
            {
                if (FindCanonical(id) is { } owner)
                    owner.PublishStateChanged();
                else
                    Changed?.Invoke(new(id, SessionEventKind.StateChanged, null));
            }
        }
        stamp["path"] = path;
        if (includeCodeTarget && AgentStore is null)
            stamp["masterCwd"] = AgentDirectory(agent);
        if (includeCodeTarget)
            stamp["codeTarget"] = new JsonObject
            {
                ["nodeId"] = AgentStore is null ? "master" : AgentStorePaths.Endpoint,
                ["resolvedPath"] = AgentStore is null
                    ? Path.GetFullPath(path, AgentDirectory(agent))
                    : $"/{agent}/{path}",
            };
        if (text is not null)
            stamp["text"] = text;
        return stamp;
    }
}
