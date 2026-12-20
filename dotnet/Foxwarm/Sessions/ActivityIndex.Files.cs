using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

/// <summary>
/// The files a Session (or its subtree) changed or sent through file tools, aggregated from the
/// derived tool-effect index for the Session panel. Successful calls only; commands run through
/// exec are not file tools and do not appear.
/// </summary>
internal sealed partial class ActivityIndex
{
    internal const int MaxFiles = 200;

    // Tools whose successful calls change or deliver files; reads and listings are left out.
    private static readonly string[] FileTools =
    [
        "write",
        "edit",
        "image_write_to_file",
        "copy_between_nodes",
        "write_memory",
        "edit_memory",
        "delete_memory",
        "apply_patch_memory",
        "send_file",
    ];

    private sealed class FileEntry
    {
        internal required JsonObject Key { get; init; }
        internal int Count;
        internal long LastAt;
        internal long LastSeq;
        internal string? LastSession;
        internal bool Deleted;
    }

    // Code addresses a stored memory file inside the Agent files workspace.
    private string? MemoryFile(string agent, string file)
    {
        if (manager.AgentStore is not null)
            return AgentCatalog.IsValidName(agent) && AgentFilePaths.Problem(file) is null
                ? $"/{agent}/memory/{file}" : null;
        try
        {
            var directory = Path.GetFullPath(manager.MemoryDirectory(agent));
            var full = Path.GetFullPath(Path.Combine(directory, file));
            return full.StartsWith(directory + Path.DirectorySeparatorChar, StringComparison.Ordinal)
                ? full
                : null;
        }
        catch (Exception error)
            when (error
                    is ArgumentException
                        or IOException
                        or InvalidDataException
                        or InvalidOperationException
                        or NotSupportedException
            )
        {
            return null;
        }
    }

    /// <summary>
    /// Changed, Memory and Sent groups, each newest first and limited to <see cref="MaxFiles"/>
    /// from <paramref name="offset"/> on, with its total. One read of the scope's rows through the index's Session key, aggregated
    /// here (measured faster than expanding the paths with json_each in SQL).
    /// </summary>
    internal JsonObject Files(IReadOnlyCollection<string> sessions, int offset = 0)
    {
        var changed = new Dictionary<string, FileEntry>(StringComparer.Ordinal);
        var memory = new Dictionary<string, FileEntry>(StringComparer.Ordinal);
        var sent = new Dictionary<string, FileEntry>(StringComparer.Ordinal);
        if (hosted is not null)
            hosted.ReadFileEffects(sessions, FileTools, Aggregate);
        else if (File.Exists(path))
        {
            using var connection = OpenRead();
            if (ArchiveToolEffects.TableExists(connection, null, ArchiveToolEffects.Table))
            {
                using var command = connection.CreateCommand();
                command.CommandText =
                    // The Session key, not the tool index: a scope's rows are few next to the
                    // installation's file-tool rows.
                    $"SELECT session_id,seq,started_at,tool,node,refs,agent FROM {ArchiveToolEffects.Table} INDEXED BY sqlite_autoindex_{ArchiveToolEffects.Table}_1 "
                    + "WHERE session_id IN (SELECT value FROM json_each($sessions)) AND outcome='ok' AND refs IS NOT NULL "
                    + $"AND tool IN ({string.Join(',', FileTools.Select(tool => "'" + tool + "'"))})";
                command.Parameters.AddWithValue(
                    "$sessions",
                    new JsonArray(sessions.Select(id => (JsonNode?)id).ToArray()).ToJsonText()
                );
                using var reader = command.ExecuteReader();
                Aggregate(reader);
            }
        }

        void Aggregate(System.Data.Common.DbDataReader reader)
        {
            while (reader.Read())
            {
                JsonObject? refs;
                try
                {
                    refs = JsonNode.Parse(reader.GetString(5)) as JsonObject;
                }
                catch (System.Text.Json.JsonException)
                {
                    continue;
                }
                if (refs is null)
                    continue;
                var session = reader.GetString(0);
                var seq = reader.GetInt64(1);
                var at = reader.GetInt64(2);
                var tool = reader.GetString(3);
                var node = reader.IsDBNull(4) ? null : reader.GetString(4);
                void Count(
                    Dictionary<string, FileEntry> group,
                    string id,
                    Func<JsonObject> key,
                    bool deleted = false
                )
                {
                    if (!group.TryGetValue(id, out var entry))
                        group[id] = entry = new FileEntry { Key = key() };
                    entry.Count++;
                    if (at > entry.LastAt || at == entry.LastAt && seq >= entry.LastSeq)
                    {
                        entry.LastAt = at;
                        entry.LastSeq = seq;
                        entry.LastSession = session;
                        entry.Deleted = deleted;
                    }
                }
                if (tool == "send_file")
                {
                    if (
                        refs["sent"] is JsonObject delivery
                        && SessionWait.Text(delivery["path"]) is { } sentPath
                    )
                        Count(
                            sent,
                            sentPath,
                            () =>
                                new JsonObject
                                {
                                    ["name"] = SessionWait.Text(delivery["name"]),
                                    ["path"] = sentPath,
                                    ["nodeId"] = SessionWait.Text(delivery["node"]) ?? "master",
                                }
                        );
                    continue;
                }
                if (refs["memory"] is JsonObject files)
                {
                    var agent = SessionWait.Text(files["agent"]) ?? "";
                    var deleted = (files["deletedPaths"] as JsonArray ?? [])
                        .Select(SessionWait.Text)
                        .OfType<string>()
                        .ToHashSet(StringComparer.Ordinal);
                    foreach (
                        var file in (files["paths"] as JsonArray ?? [])
                            .Select(SessionWait.Text)
                            .OfType<string>()
                    )
                        Count(
                            memory,
                            agent + "\n" + file,
                            () => new JsonObject
                            {
                                ["agent"] = agent,
                                ["path"] = file,
                                ["nodeId"] = manager.AgentStore is null ? "master" : AgentStorePaths.Endpoint,
                                ["fullPath"] = MemoryFile(agent, file),
                            },
                            deleted.Contains(file)
                        );
                    continue;
                }
                var nodeId = SessionWait.Text(refs["node"]) ?? node ?? "master";
                foreach (
                    var file in (refs["paths"] as JsonArray ?? [])
                        .Select(SessionWait.Text)
                        .OfType<string>()
                )
                {
                    var path = file;
                    if (
                        nodeId == AgentStorePaths.Endpoint
                        && file.StartsWith(AgentFolderPaths.Variable + "/", StringComparison.Ordinal)
                        && !reader.IsDBNull(6)
                    )
                        path = "/" + reader.GetString(6) + file[AgentFolderPaths.Variable.Length..];
                    Count(
                        changed,
                        nodeId + "\n" + path,
                        () => new JsonObject { ["nodeId"] = nodeId, ["path"] = path }
                    );
                }
                // A path the execution could not make absolute: listed, but it opens nothing.
                if (SessionWait.Text(refs["relativePath"]) is { } relative)
                    Count(
                        changed,
                        nodeId + "\n\n" + relative,
                        () =>
                            new JsonObject
                            {
                                ["nodeId"] = nodeId,
                                ["path"] = relative,
                                ["located"] = false,
                            }
                    );
            }
        }
        JsonObject Group(Dictionary<string, FileEntry> group, string countName)
        {
            var items = group
                .Values.OrderByDescending(entry => entry.LastAt)
                .ThenByDescending(entry => entry.LastSeq)
                .Skip(offset)
                .Take(MaxFiles)
                .Select(entry =>
                {
                    var item = (JsonObject)entry.Key.DeepClone();
                    item[countName] = entry.Count;
                    item["lastAt"] = entry.LastAt;
                    item["lastSeq"] = entry.LastSeq;
                    item["sessionId"] = entry.LastSession;
                    if (entry.Deleted)
                        item["deleted"] = true;
                    return (JsonNode?)item;
                })
                .ToArray();
            return new JsonObject { ["items"] = new JsonArray(items), ["total"] = group.Count };
        }
        return new JsonObject
        {
            ["changed"] = Group(changed, "edits"),
            ["memory"] = Group(memory, "edits"),
            ["sent"] = Group(sent, "sends"),
            ["coverage"] = Coverage(),
        };
    }
}
