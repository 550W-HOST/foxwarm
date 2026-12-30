using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Proposals;

// Reads compaction memory facts of an Agent family from the Archive (the authority; Vector
// holds a derived copy) and renders them for one fact-promotion request.
internal static partial class FactPromotion
{
    internal const int WindowDays = 90;
    internal const int MaxProposals = 5;

    // Bound both input and the number of evidence IDs a reviewer must return.
    internal const int BatchSize = 64;
    internal const int FactBudget = 32_000;
    internal const int MaxBatches = 8;

    // Level-1 blocks only: a merged block's facts repeat facts of its sources.
    internal static IReadOnlyList<FactOccurrence> ReadArchive(
        IArchiveStore archive,
        IReadOnlyCollection<string> agents,
        long since
    )
    {
        var result = new List<FactOccurrence>();
        foreach (var block in archive.ReadFactBlocks(agents, since))
        {
            JsonArray? facts;
            try
            {
                facts = JsonNode.Parse(block.FactsJson) as JsonArray;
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
                        block.SessionId,
                        block.Agent,
                        block.Id,
                        hash,
                        kind,
                        text,
                        context.Length == 0 ? null : context,
                        SessionWait.Text(fact["attributedTo"]) ?? "both",
                        block.CreatedAt
                    )
                );
            }
        }
        return result;
    }

    // Keep occurrences together. Prioritize recurring and user-stated rules, then put similar
    // wording side by side. Already decided facts can supply evidence, never pending work.
    internal static (
        string Text,
        IReadOnlyDictionary<string, IReadOnlyList<FactOccurrence>> Shown
    ) Render(
        IReadOnlyList<FactOccurrence> occurrences,
        IReadOnlyList<(string Agent, string File, string Text)> memory,
        IReadOnlySet<string> seen
    )
    {
        var groups = occurrences
            .GroupBy(fact => fact.Hash, StringComparer.Ordinal)
            .Select(group => group.OrderBy(fact => fact.CreatedAt).ToArray())
            .OrderByDescending(group => group.Any(fact => fact.State == FactStates.Pending))
            .ThenByDescending(group =>
                group.Any(f => f.AttributedTo == "user" && f.Kind is "preference" or "decision")
            )
            .ThenByDescending(group => group.Any(f => f.SessionId != group[0].SessionId))
            .ThenBy(group => group[0].Kind, StringComparer.Ordinal)
            .ThenBy(group => group[0].Text, StringComparer.OrdinalIgnoreCase)
            .ThenBy(group => group[0].Hash, StringComparer.Ordinal)
            .ToArray();
        var shown = new Dictionary<string, IReadOnlyList<FactOccurrence>>(StringComparer.Ordinal);
        var lines = new List<(string Kind, string Session, string Line)>();
        var used = 0;
        var references = 0;
        foreach (var group in groups)
        {
            var first = group[0];
            var pending = group.Any(f => f.State == FactStates.Pending);
            if (pending && (shown.Count >= BatchSize || seen.Contains(first.Hash)))
                continue;
            if (!pending && ++references > 8)
                break;
            var state = pending ? "pending" : first.State;
            var line = new StringBuilder();
            line.Append($"- fact:{first.Hash} [{state}] ({first.Kind}");
            if (group.Any(fact => fact.AttributedTo == "user"))
                line.Append(", stated by the user");
            line.Append("; ")
                .Append(
                    string.Join(
                        ", ",
                        group
                            .DistinctBy(f => f.SessionId)
                            .Take(8)
                            .Select(f => $"{f.SessionId} B#{f.BlockId}")
                    )
                )
                .Append("): ")
                .Append(first.Text);
            if (first.Context is { } context)
                line.Append(" — Context: ").Append(context);
            if (Covering(first.Text, memory) is { } covered)
                line.Append(" (possibly covered by ").Append(covered).Append(')');
            var limit = pending ? FactBudget - 4000 : FactBudget;
            if (used + line.Length + 1 > limit)
            {
                if (shown.Count > 0)
                    continue;
                throw new InvalidDataException("A fact exceeds the review batch limit.");
            }
            used += line.Length + 1;
            shown[first.Hash] = group;
            lines.Add((first.Kind, first.SessionId, line.ToString()));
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
