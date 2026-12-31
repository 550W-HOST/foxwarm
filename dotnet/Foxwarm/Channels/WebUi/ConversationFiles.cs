using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Channels.WebUi.ConversationMessage;

namespace Foxwarm.Channels.WebUi;

/// <summary>Reads the files changed by a Session's calls recorded in each of these sequence ranges.</summary>
internal delegate IReadOnlyList<JsonObject?> TurnFilesReader(IReadOnlyList<(long First, long Last)> ranges);

/// <summary>
/// Which Activity rows end a turn's work, and the messages those turns cover. Tool rows name the
/// start of their turn (<see cref="SessionEntry.TurnStart"/>), so nothing before the page is read.
/// Rows recorded without it have no files here.
/// </summary>
internal static class ConversationFiles
{
    internal const string Field = "turnStart";

    /// <summary>The start of the turn a tool message belongs to.</summary>
    internal static long? TurnStart(JsonObject message) =>
        Parts(message).Select(part => part["functionResponse"]?["__meta"]?[Field]).OfType<JsonValue>()
            .Select(value => (long?)SessionWait.Number(value)).FirstOrDefault();

    /// <summary>
    /// The files are shown on the last row of a turn. A row that joins several turns, because the
    /// input between them is hidden, covers each turn that ends in it, once none is running.
    /// </summary>
    internal static IEnumerable<(int Index, long First, long Last)> Rows(IReadOnlyList<ConversationRow> rows,
        IReadOnlyDictionary<long, long> starts, long? running, bool busy)
    {
        var later = new HashSet<long>();
        for (var i = rows.Count - 1; i >= 0; i--)
        {
            if (rows[i].Activity is not { } activity || rows[i].RuntimeOnly) continue;
            var turns = rows[i].Messages.Select(message => starts.TryGetValue(Seq(message), out var start) ? start : (long?)null)
                .OfType<long>().Distinct().ToArray();
            var ended = turns.Where(turn => !later.Contains(turn)).ToArray();
            // A turn that goes on in a later row started after the ones that end here.
            var next = turns.Where(later.Contains).Select(turn => (long?)turn).Min();
            later.UnionWith(turns);
            if (ended.Length > 0 && !turns.Contains(running ?? 0) && !(busy && activity["dynamic"]?.GetValue<bool>() == true))
                yield return (i, ended.Min(), next - 1 ?? rows[i].Last);
        }
    }
}
