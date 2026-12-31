using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

internal sealed partial class ActivityIndex
{
    /// <summary>The files of one turn sent with a page; the count covers them all.</summary>
    internal const int MaxTurnFiles = 100;

    private static readonly string[] TurnTools = [.. ArchiveToolEffects.FileGroups.SelectMany(group => group.Tools)];

    /// <summary>
    /// The files each turn of a Session changed through file tools, newest first:
    /// <c>{count, items: [{nodeId, path, created?, located?} | {agent, path, fullPath, memory, deleted?}]}</c>,
    /// or null for a turn without any. A file the turn also sent from
    /// the same Node and path is left out, because it is shown on its own. One range read of the Session's index rows serves a page.
    /// </summary>
    internal TurnFilesReader TurnFiles(string session) => ranges =>
    {
        var turns = ranges.Select(_ => ArchiveToolEffects.FileGroups.ToDictionary(group => group.Name,
            _ => new OrderedDictionary<string, JsonObject>(StringComparer.Ordinal))).ToArray();
        void Take(System.Data.Common.DbDataReader reader)
        {
            var seq = reader.GetInt64(1);
            for (var i = 0; i < ranges.Count; i++)
                if (seq >= ranges[i].First && seq <= ranges[i].Last)
                {
                    var tool = reader.GetString(3);
                    var group = ArchiveToolEffects.FileGroups.First(group => group.Tools.Contains(tool)).Name;
                    Add(turns[i][group], group, reader, created: true);
                    return;
                }
        }
        var (first, last) = (ranges.Min(range => range.First), ranges.Max(range => range.Last));
        if (hosted is not null)
            hosted.ReadTurnEffects(session, first, last, TurnTools, Take);
        else if (File.Exists(path))
        {
            using var connection = OpenRead();
            if (ArchiveToolEffects.TableExists(connection, null, ArchiveToolEffects.Table))
            {
                using var command = connection.CreateCommand();
                command.CommandText =
                    $"SELECT session_id,seq,started_at,tool,node,refs,agent FROM {ArchiveToolEffects.Table} "
                    + $"WHERE session_id=$session AND seq BETWEEN $first AND $last AND {ArchiveToolEffects.FilePredicate(TurnTools)} "
                    + "ORDER BY session_id DESC,seq DESC,part DESC,sub DESC";
                command.Parameters.AddWithValue("$session", session);
                command.Parameters.AddWithValue("$first", first);
                command.Parameters.AddWithValue("$last", last);
                using var reader = command.ExecuteReader();
                while (reader.Read())
                    Take(reader);
            }
        }
        return turns.Select(groups =>
        {
            var files = NotSent(groups["changed"].Values, groups["memory"].Values, groups["sent"].Values, "lastSeq");
            if (files.Length == 0)
                return null;
            return new JsonObject { ["count"] = files.Length, ["items"] = new JsonArray(files.Take(MaxTurnFiles).ToArray<JsonNode?>()) };
        }).ToArray();
    };

    /// <summary>
    /// What some Sessions sent and changed through file tools in a period, newest first and at most
    /// <see cref="MaxTurnFiles"/> each: <c>{sent, sentMore, changed, changedMore}</c> with the items
    /// of <see cref="TurnFiles"/>. The database leaves one row for all calls that name the same files,
    /// so one file changed thousands of times doesn't hide the others.
    /// </summary>
    internal JsonObject PeriodFiles(IReadOnlyCollection<string> sessions, long from, long until)
    {
        using var connection = hosted is null && File.Exists(path) ? OpenRead() : null;
        if (connection is not null && !ArchiveToolEffects.TableExists(connection, null, ArchiveToolEffects.Table))
            sessions = [];
        var groups = ArchiveToolEffects.FileGroups.ToDictionary(group => group.Name, group =>
        {
            var files = new OrderedDictionary<string, JsonObject>(StringComparer.Ordinal);
            void Take(System.Data.Common.DbDataReader reader) => Add(files, group.Name, reader, created: true);
            if (hosted is not null)
                hosted.ReadPeriodFiles(sessions, group.Tools, from, until, Take);
            else if (connection is not null)
                ReadPeriodFiles(connection, sessions, group, from, until, Take);
            return files.Values;
        });
        var changed = NotSent(groups["changed"], groups["memory"], groups["sent"], "lastAt");
        foreach (var file in groups["sent"])
            Strip(file);
        static JsonArray Newest(IEnumerable<JsonObject> files) => new(files.Take(MaxTurnFiles).ToArray<JsonNode?>());
        return new JsonObject
        {
            ["sent"] = Newest(groups["sent"]),
            ["sentMore"] = groups["sent"].Count > MaxTurnFiles,
            ["changed"] = Newest(changed),
            ["changedMore"] = changed.Length > MaxTurnFiles,
        };
    }

    private static void ReadPeriodFiles(SqliteConnection connection, IReadOnlyCollection<string> sessions,
        ArchiveToolEffects.FileGroup group, long from, long until, Action<System.Data.Common.DbDataReader> take)
    {
        using var command = connection.CreateCommand();
        command.CommandText = $"""
            SELECT max(session_id),max(seq),max(started_at),'',node,refs,agent
            FROM json_each($sessions) s CROSS JOIN {ArchiveToolEffects.Table} INDEXED BY {FileIndex(connection, group)}
            WHERE session_id=s.value AND {group.Predicate} AND started_at BETWEEN $from AND $until
            GROUP BY node,agent,refs ORDER BY 3 DESC,2 DESC
            """;
        command.Parameters.AddWithValue("$sessions", new JsonArray(sessions.Select(id => (JsonNode?)id).ToArray()).ToJsonString());
        command.Parameters.AddWithValue("$from", from);
        command.Parameters.AddWithValue("$until", until);
        using var reader = command.ExecuteReader();
        while (reader.Read())
            take(reader);
    }

    private static JsonObject[] NotSent(IEnumerable<JsonObject> changed, IEnumerable<JsonObject> memory, IEnumerable<JsonObject> sent, string order)
    {
        static (string?, string?) Place(JsonObject file) => (SessionWait.Text(file["nodeId"]), SessionWait.Text(file["path"]));
        var places = sent.Select(Place).ToHashSet();
        var files = changed.Concat(memory.Select(file => { file["memory"] = true; return file; }))
            .Where(file => file["located"] is not null || !places.Contains(Place(file)))
            .OrderByDescending(file => SessionWait.Number(file[order])).ToArray();
        foreach (var file in files)
            Strip(file);
        return files;
    }

    private static void Strip(JsonObject file)
    {
        foreach (var field in new[] { "lastAt", "lastSeq", "sessionId" })
            file.Remove(field);
    }
}
