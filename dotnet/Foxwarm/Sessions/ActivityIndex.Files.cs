using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

/// <summary>
/// The files a Session (or its subtree) changed or sent through file tools, aggregated from the
/// derived tool-effect index for the Session panel. Successful calls only; commands run through
/// exec are not file tools and do not appear.
/// </summary>
internal sealed partial class ActivityIndex
{
    /// <summary>The files a group holds unless a page asks for more.</summary>
    internal const int DefaultFiles = 5;
    internal const int MaxFiles = 200;

    // A group stops after this many rows even short of files (one file changed over and over);
    // each step of depth reads four times as far.
    internal const int FileRowBudget = 1000;
    internal const int MaxFileDepth = 8;

    /// <summary>Observes the rows one group's read took, for tests and measurement.</summary>
    internal Action<string, int>? FileRowsRead;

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
    /// Changed, Memory and Sent groups (or only <paramref name="only"/>), each newest first:
    /// up to <paramref name="limit"/> files from <paramref name="offset"/> on, and whether more
    /// may follow. Each group reads the scope's rows of its own tools from the newest back and
    /// stops once it has the files it needs and one more, or at its row budget, which
    /// <paramref name="depth"/> widens, so older history is not read.
    /// </summary>
    internal JsonObject Files(
        IReadOnlyCollection<string> sessions,
        int offset = 0,
        int limit = DefaultFiles,
        string? only = null,
        int depth = 0
    )
    {
        var needed = (long)offset + limit + 1;
        var budget = (long)FileRowBudget << (2 * Math.Clamp(depth, 0, MaxFileDepth));
        var result = new JsonObject();
        using var connection = hosted is null && File.Exists(path) ? OpenRead() : null;
        if (
            connection is not null
            && !ArchiveToolEffects.TableExists(connection, null, ArchiveToolEffects.Table)
        )
            sessions = [];
        foreach (var group in ArchiveToolEffects.FileGroups)
        {
            if (only is not null && only != group.Name)
                continue;
            // Newest first, so a file's first row is its latest and fixes its place.
            var files = new OrderedDictionary<string, JsonObject>(StringComparer.Ordinal);
            var rows = 0;
            var capped = false;
            bool Take(System.Data.Common.DbDataReader reader)
            {
                if (rows == budget)
                {
                    capped = true;
                    return false;
                }
                rows++;
                Add(files, group.Name, reader);
                return files.Count < needed;
            }
            if (hosted is not null)
                hosted.ReadFileEffects(sessions, group.Tools, Take);
            else if (connection is not null)
                ReadFileEffects(connection, sessions, group, Take);
            FileRowsRead?.Invoke(group.Name, rows);
            result[group.Name] = new JsonObject
            {
                ["items"] = new JsonArray(
                    files.Values.Skip(offset).Take(limit).Select(item => (JsonNode?)item).ToArray()
                ),
                ["more"] = capped || files.Count > (long)offset + limit,
            };
        }
        result["coverage"] = Coverage();
        return result;
    }

    // A merge of one newest-first cursor per Session. The cursors walk the group's partial
    // index alone, and only a row that is taken is read from the table.
    private static void ReadFileEffects(
        SqliteConnection connection,
        IReadOnlyCollection<string> sessions,
        ArchiveToolEffects.FileGroup group,
        Func<System.Data.Common.DbDataReader, bool> take
    )
    {
        // An upgraded installation builds the index after start; until then the primary key
        // finds the Session's rows.
        var index = HasIndex(connection, group.Index)
            ? group.Index
            : $"sqlite_autoindex_{ArchiveToolEffects.Table}_1";
        var cursors = new List<SqliteCommand>();
        var newest = new PriorityQueue<SqliteDataReader, (long At, long Seq, string Session)>(
            Comparer<(long At, long Seq, string Session)>.Create(
                (left, right) =>
                    right.At != left.At ? right.At.CompareTo(left.At)
                    : right.Seq != left.Seq ? right.Seq.CompareTo(left.Seq)
                    : string.CompareOrdinal(right.Session, left.Session)
            )
        );
        void Queue(SqliteDataReader reader, string session)
        {
            if (reader.Read())
                newest.Enqueue(reader, (reader.GetInt64(1), reader.GetInt64(2), session));
            else
                reader.Dispose();
        }
        using var row = connection.CreateCommand();
        row.CommandText =
            $"SELECT session_id,seq,started_at,tool,node,refs,agent FROM {ArchiveToolEffects.Table} WHERE rowid=$row";
        var rowid = row.Parameters.Add("$row", SqliteType.Integer);
        try
        {
            foreach (var session in sessions)
            {
                var command = connection.CreateCommand();
                cursors.Add(command);
                command.CommandText =
                    $"SELECT rowid,started_at,seq FROM {ArchiveToolEffects.Table} INDEXED BY {index} "
                    + $"WHERE session_id=$session AND {group.Predicate} ORDER BY started_at DESC,seq DESC,part DESC,sub DESC";
                command.Parameters.AddWithValue("$session", session);
                Queue(command.ExecuteReader(), session);
            }
            while (newest.TryDequeue(out var cursor, out var key))
            {
                rowid.Value = cursor.GetInt64(0);
                using (var found = row.ExecuteReader())
                    if (found.Read() && !take(found))
                        break;
                Queue(cursor, key.Session);
            }
        }
        finally
        {
            // Disposing a command closes its reader.
            foreach (var command in cursors)
                command.Dispose();
        }
    }

    private static bool HasIndex(SqliteConnection connection, string name)
    {
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT 1 FROM sqlite_master WHERE type='index' AND name=$name";
        command.Parameters.AddWithValue("$name", name);
        return command.ExecuteScalar() is not null;
    }

    private void Add(
        OrderedDictionary<string, JsonObject> files,
        string group,
        System.Data.Common.DbDataReader reader
    )
    {
        JsonObject? refs;
        try
        {
            refs = JsonNode.Parse(reader.GetString(5)) as JsonObject;
        }
        catch (System.Text.Json.JsonException)
        {
            return;
        }
        if (refs is null)
            return;
        var session = reader.GetString(0);
        var seq = reader.GetInt64(1);
        var at = reader.GetInt64(2);
        var node = reader.IsDBNull(4) ? null : reader.GetString(4);
        void Note(string id, Func<JsonObject> create, bool deleted = false)
        {
            if (files.ContainsKey(id))
                return;
            var item = create();
            item["lastAt"] = at;
            item["lastSeq"] = seq;
            item["sessionId"] = session;
            if (deleted)
                item["deleted"] = true;
            files.Add(id, item);
        }
        if (group == "sent")
        {
            if (
                refs["sent"] is JsonObject delivery
                && SessionWait.Text(delivery["path"]) is { } sentPath
            )
                Note(
                    sentPath,
                    () =>
                        new JsonObject
                        {
                            ["name"] = SessionWait.Text(delivery["name"]),
                            ["path"] = sentPath,
                            ["nodeId"] = SessionWait.Text(delivery["node"]) ?? "master",
                        }
                );
            return;
        }
        if (refs["memory"] is JsonObject memory)
        {
            var agent = SessionWait.Text(memory["agent"]) ?? "";
            var deleted = (memory["deletedPaths"] as JsonArray ?? [])
                .Select(SessionWait.Text)
                .OfType<string>()
                .ToHashSet(StringComparer.Ordinal);
            foreach (
                var file in (memory["paths"] as JsonArray ?? [])
                    .Select(SessionWait.Text)
                    .OfType<string>()
            )
                if (group == "memory")
                    Note(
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
            return;
        }
        if (group != "changed")
            return;
        var nodeId = SessionWait.Text(refs["node"]) ?? node ?? "master";
        foreach (
            var file in (refs["paths"] as JsonArray ?? [])
                .Select(SessionWait.Text)
                .OfType<string>()
        )
        {
            var shown = file;
            if (
                nodeId == AgentStorePaths.Endpoint
                && file.StartsWith(AgentFolderPaths.Variable + "/", StringComparison.Ordinal)
                && !reader.IsDBNull(6)
            )
                shown = "/" + reader.GetString(6) + file[AgentFolderPaths.Variable.Length..];
            Note(
                nodeId + "\n" + shown,
                () => new JsonObject { ["nodeId"] = nodeId, ["path"] = shown }
            );
        }
        // A path the execution could not make absolute: listed, but it opens nothing.
        if (SessionWait.Text(refs["relativePath"]) is { } relative)
            Note(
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
