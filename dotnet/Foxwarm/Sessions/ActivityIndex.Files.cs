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
    internal const int MaxFiles = 1000;

    // A group stops after this many rows per file asked for, even short of files (one file
    // changed over and over). It goes on, to the multiple below, while it has fewer files than
    // the caller needs to see.
    internal const int FileRowsPerFile = 200;
    internal const int FileRowsStretch = 16;

    /// <summary>
    /// One group's read: its newest <paramref name="Limit"/> files, and how many of them the
    /// caller needs (those it already shows, and one more when it asked for more).
    /// </summary>
    internal readonly record struct FileRead(int Limit, int Needed = 0);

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
    /// Changed, Memory and Sent groups, each its newest files and whether more may follow.
    /// <paramref name="reads"/> sets a group's read, by name; the others hold
    /// <see cref="DefaultFiles"/>. Each group reads the scope's rows of its own tools from the
    /// newest back and stops once it has its files and one more, or at its row budget, so older
    /// history is not read. A <paramref name="period"/> limits the read to calls started in it.
    /// </summary>
    internal JsonObject Files(
        IReadOnlyCollection<string> sessions,
        IReadOnlyDictionary<string, FileRead>? reads = null,
        (long From, long Until)? period = null,
        bool created = false
    )
    {
        var result = new JsonObject();
        using var connection = hosted is null && File.Exists(path) ? OpenRead() : null;
        if (
            connection is not null
            && !ArchiveToolEffects.TableExists(connection, null, ArchiveToolEffects.Table)
        )
            sessions = [];
        foreach (var group in ArchiveToolEffects.FileGroups)
        {
            var read = reads is not null && reads.TryGetValue(group.Name, out var asked) ? asked : new(DefaultFiles);
            var budget = read.Limit * FileRowsPerFile;
            // Newest first, so a file's first row is its latest and fixes its place.
            var files = new OrderedDictionary<string, JsonObject>(StringComparer.Ordinal);
            var rows = 0;
            var capped = false;
            bool Take(System.Data.Common.DbDataReader reader)
            {
                if (period is { } span && reader.GetInt64(2) < span.From)
                    return false;
                if (rows >= budget && (files.Count >= read.Needed || rows >= budget * FileRowsStretch))
                {
                    capped = true;
                    return false;
                }
                rows++;
                Add(files, group.Name, reader, created);
                return files.Count <= read.Limit;
            }
            if (hosted is not null)
                hosted.ReadFileEffects(sessions, group.Tools, Take, period?.Until);
            else if (connection is not null)
                ReadFileEffects(connection, sessions, group, Take, period?.Until);
            FileRowsRead?.Invoke(group.Name, rows);
            result[group.Name] = new JsonObject
            {
                ["items"] = new JsonArray(
                    files.Values.Take(read.Limit).Select(item => (JsonNode?)item).ToArray()
                ),
                ["more"] = capped || files.Count > read.Limit,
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
        Func<System.Data.Common.DbDataReader, bool> take,
        long? until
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
                    + $"WHERE session_id=$session AND {group.Predicate}{(until is null ? "" : " AND started_at<=$until")} ORDER BY started_at DESC,seq DESC,part DESC,sub DESC";
                if (until is { } last)
                    command.Parameters.AddWithValue("$until", last);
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
        System.Data.Common.DbDataReader reader,
        bool created = false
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
            if (files.TryGetValue(id, out var known))
            {
                if (created && SessionCatalog.Flag(refs["created"]))
                    known["created"] = true;
                return;
            }
            var item = create();
            item["lastAt"] = at;
            item["lastSeq"] = seq;
            item["sessionId"] = session;
            if (deleted)
                item["deleted"] = true;
            if (created && SessionCatalog.Flag(refs["created"]))
                item["created"] = true;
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
