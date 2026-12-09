using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Vector;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Proposals;

// Reads compaction memory facts of an Agent family from the Archive (the authority; Vector
// holds a derived copy) and renders them for one fact-promotion request.
internal static partial class FactPromotion
{
    internal const int WindowDays = 90;
    internal const int MaxProposals = 5;

    // Characters of fact listing in one request: about 50k tokens.
    internal const int FactBudget = 200_000;

    // Level-1 blocks only: a merged block's facts repeat facts of its sources.
    internal static IReadOnlyList<FactOccurrence> ReadArchive(
        string archivePath,
        IReadOnlyCollection<string> agents,
        long since
    )
    {
        var result = new List<FactOccurrence>();
        if (!File.Exists(archivePath) || agents.Count == 0)
            return result;
        using var connection = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = archivePath,
                Mode = SqliteOpenMode.ReadOnly,
                Pooling = false,
            }.ToString()
        );
        connection.Open();
        using var command = connection.CreateCommand();
        var names = agents
            .Select(
                (agent, index) =>
                {
                    command.Parameters.AddWithValue("$a" + index, agent);
                    return "$a" + index;
                }
            )
            .ToArray();
        command.CommandText =
            $"SELECT session_id,agent,id,memory_facts_json,created_at FROM archive_blocks WHERE level=1 AND memory_facts_json IS NOT NULL AND created_at>=$since AND agent IN ({string.Join(',', names)}) ORDER BY created_at";
        command.Parameters.AddWithValue("$since", since);
        using var reader = command.ExecuteReader();
        while (reader.Read())
        {
            JsonArray? facts;
            try
            {
                facts = JsonNode.Parse(reader.GetString(3)) as JsonArray;
            }
            catch (System.Text.Json.JsonException)
            {
                continue;
            }
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (var fact in facts?.OfType<JsonObject>() ?? [])
            {
                var text = VectorRows.FactText(fact["text"]);
                var kind = SessionWait.Text(fact["kind"]) ?? "";
                if (text.Length == 0)
                    continue;
                var hash = VectorRows.FactHash(kind, text);
                if (!seen.Add(hash))
                    continue;
                var context = VectorRows.FactText(fact["context"]);
                result.Add(
                    new FactOccurrence(
                        reader.GetString(0),
                        reader.GetString(1),
                        reader.GetInt64(2),
                        hash,
                        kind,
                        text,
                        context.Length == 0 ? null : context,
                        SessionWait.Text(fact["attributedTo"]) ?? "both",
                        reader.GetInt64(4)
                    )
                );
            }
        }
        return result;
    }

    // The facts one request shows, by hash: every hash with a pending occurrence (newest
    // first) and then decided ones for recurrence, within the budget.
    internal static (
        string Text,
        IReadOnlyDictionary<string, IReadOnlyList<FactOccurrence>> Shown
    ) Render(
        IReadOnlyList<FactOccurrence> occurrences,
        IReadOnlyList<(string Agent, string File, string Text)> memory,
        int budget = FactBudget
    )
    {
        var groups = occurrences
            .GroupBy(fact => fact.Hash, StringComparer.Ordinal)
            .Select(group => group.OrderBy(fact => fact.CreatedAt).ToArray())
            .OrderByDescending(group => group.Any(fact => fact.State == FactStates.Pending))
            .ThenByDescending(group => group.Max(fact => fact.CreatedAt))
            .ToArray();
        var shown = new Dictionary<string, IReadOnlyList<FactOccurrence>>(StringComparer.Ordinal);
        var lines = new List<(string Kind, string Session, string Line)>();
        var used = 0;
        foreach (var group in groups)
        {
            var first = group[0];
            var sessions = group.Select(fact => fact.SessionId).Distinct().ToArray();
            var state = group.Any(fact => fact.State == FactStates.Pending)
                ? "pending"
                : string.Join(
                    ", ",
                    group
                        .Select(fact =>
                            fact.State + (fact.StateRef is null ? "" : ": " + fact.StateRef)
                        )
                        .Distinct()
                );
            var line = new StringBuilder();
            line.Append($"- fact:{first.Hash} [{state}] ({first.Kind}");
            if (group.Any(fact => fact.AttributedTo == "user"))
                line.Append(", stated by the user");
            line.Append("; ")
                .Append(
                    string.Join(
                        ", ",
                        group.Select(fact => $"{fact.SessionId} B#{fact.BlockId}").Distinct()
                    )
                )
                .Append("): ")
                .Append(first.Text);
            if (first.Context is { } context)
                line.Append(" — Context: ").Append(context);
            if (Covering(first.Text, memory) is { } covered)
                line.Append(" (possibly covered by ").Append(covered).Append(')');
            if (used + line.Length > budget)
                break;
            used += line.Length + 1;
            shown[first.Hash] = group;
            lines.Add((first.Kind, sessions[0], line.ToString()));
        }
        var text = string.Join(
            "\n",
            lines
                .OrderBy(item => item.Kind, StringComparer.Ordinal)
                .ThenBy(item => item.Session, StringComparer.Ordinal)
                .Select(item => item.Line)
        );
        return (text, shown);
    }

    [GeneratedRegex("`([^`\\n]{3,120})`")]
    private static partial Regex Backticked();

    // A memory file that already contains an identifier, command or path the fact quotes.
    private static string? Covering(
        string text,
        IReadOnlyList<(string Agent, string File, string Text)> memory
    )
    {
        foreach (Match match in Backticked().Matches(text))
        foreach (var (agent, file, content) in memory)
            if (content.Contains(match.Groups[1].Value, StringComparison.Ordinal))
                return $"{agent}/memory/{file}";
        return null;
    }

    // Hashes named in a covered/dropped list entry, with or without the fact: prefix.
    internal static IEnumerable<string> Hashes(JsonObject entry) =>
        (entry["facts"] as JsonArray ?? [])
            .Select(SessionWait.Text)
            .OfType<string>()
            .Select(value =>
                value.StartsWith("fact:", StringComparison.Ordinal) ? value[5..] : value
            );
}
