using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Tools;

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
        static (string?, string?) Place(JsonObject file) => (SessionWait.Text(file["nodeId"]), SessionWait.Text(file["path"]));
        return turns.Select(groups =>
        {
            var sent = groups["sent"].Values.Select(Place).ToHashSet();
            var files = groups["changed"].Values.Concat(groups["memory"].Values.Select(file => { file["memory"] = true; return file; }))
                .Where(file => file["located"] is not null || !sent.Contains(Place(file)))
                .OrderByDescending(file => SessionWait.Number(file["lastSeq"])).ToArray();
            if (files.Length == 0)
                return null;
            foreach (var file in files)
                foreach (var field in new[] { "lastAt", "lastSeq", "sessionId" })
                    file.Remove(field);
            return new JsonObject { ["count"] = files.Length, ["items"] = new JsonArray(files.Take(MaxTurnFiles).ToArray<JsonNode?>()) };
        }).ToArray();
    };
}
