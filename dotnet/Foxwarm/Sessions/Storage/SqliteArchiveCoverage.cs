using System.Text.Json.Nodes;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Sessions;

// Bounded block-linkage lookups for recall navigation: the L1 blocks covering a
// message range and the one parent of a block. Each lookup is an exact query per
// effective lineage part, limited to that part's block rows; nothing walks the
// whole tree or reads message rows.
public sealed partial class SqliteArchiveMessageStore
{
    private const string TopologyColumns =
        "id,level,source_kind,source_start,source_end,source_block_ids_json,raw_start_seq,raw_end_seq,raw_start_timestamp";

    private static ArchiveBlockTopology ReadTopologyRow(SqliteDataReader reader, string session) =>
        new(
            reader.GetInt64(0),
            reader.GetInt32(1),
            reader.GetString(2),
            reader.GetInt64(3),
            reader.GetInt64(4),
            reader.IsDBNull(5)
                ? []
                : (JsonNode.Parse(reader.GetString(5)) as JsonArray)
                    ?.Select(value => value!.GetValue<long>())
                    .ToArray()
                    ?? [],
            reader.GetInt64(6),
            reader.GetInt64(7),
            reader.IsDBNull(8) ? null : reader.GetDouble(8),
            session
        );

    private IReadOnlyList<ArchiveBlockTopology> TopologyQuery(
        string where,
        string order,
        int limit,
        long cap,
        Action<SqliteCommand> bind
    )
    {
        if (!File.Exists(databasePath) || cap <= 0)
            return [];
        using var connection = OpenExistingReadOnly();
        var canonical = ResolveReadOnly(connection, sessionId);
        using var command = connection.CreateCommand();
        command.CommandText =
            $"SELECT {TopologyColumns} FROM archive_blocks WHERE session_id=$s AND id <= $cap AND {where} ORDER BY {order} LIMIT $limit";
        command.Parameters.AddWithValue("$s", canonical);
        command.Parameters.AddWithValue("$cap", cap);
        command.Parameters.AddWithValue("$limit", limit);
        bind(command);
        using var reader = command.ExecuteReader();
        var rows = new List<ArchiveBlockTopology>();
        while (reader.Read())
            rows.Add(ReadTopologyRow(reader, canonical));
        return rows;
    }

    /// <summary>Effective L1 blocks whose message range overlaps msg#first-last, in
    /// message order, at most <paramref name="limit"/>.</summary>
    internal IReadOnlyList<ArchiveBlockTopology> EffectiveLeafBlocksCovering(
        long first,
        long last,
        int limit
    ) =>
        Lineage()
            .SelectMany(part =>
                part.Store.TopologyQuery(
                    "source_kind='message' AND source_start <= $last AND source_end >= $first",
                    "source_start, id",
                    limit,
                    part.Blocks,
                    command =>
                    {
                        command.Parameters.AddWithValue("$first", first);
                        command.Parameters.AddWithValue("$last", last);
                    }
                )
            )
            .GroupBy(row => row.Id)
            .Select(group => group.First())
            .OrderBy(row => row.First)
            .ThenBy(row => row.Id)
            .Take(limit)
            .ToArray();

    /// <summary>The effective block that lists <paramref name="childId"/> among its
    /// sources: by <c>source_block_ids_json</c> when present, otherwise by the
    /// <c>source_start..source_end</c> ID range of older blocks. Parents are created
    /// after their children, so only later IDs are examined.</summary>
    internal ArchiveBlockTopology? EffectiveParentBlock(long childId) =>
        Lineage()
            .Where(part => part.Blocks > childId)
            .SelectMany(part =>
                part.Store.TopologyQuery(
                    """
                    id > $child AND source_kind='block' AND (CASE
                      WHEN source_block_ids_json IS NOT NULL AND json_array_length(source_block_ids_json) > 0
                        THEN EXISTS (SELECT 1 FROM json_each(source_block_ids_json) WHERE value = $child)
                      ELSE $child BETWEEN min(source_start, source_end) AND max(source_start, source_end)
                    END)
                    """,
                    "id",
                    1,
                    part.Blocks,
                    command => command.Parameters.AddWithValue("$child", childId)
                )
            )
            .OrderBy(row => row.Id)
            .FirstOrDefault();
}
