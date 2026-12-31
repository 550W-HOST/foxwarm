using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Proposals;

// Why a proposal is worth making. A manual review names it; fact promotion derives it from its
// recurrence rule. Older and direct proposals have none.
internal static class ProposalBasis
{
    // Happened at least twice.
    internal const string Repeated = "repeated";

    // The user said that it holds beyond the work at hand; Quote has their words.
    internal const string Stated = "stated";

    // Existing text is wrong; Quote has the sentence.
    internal const string Wrong = "wrong";
}

// What a manual review can check about its own Session: which messages a locator covers, what
// the user wrote there, and which files the reviewed range changed.
internal sealed class ReviewEvidence
{
    private const int PageSize = 100;
    private readonly IArchiveSession archive;
    private readonly ReviewRange range;
    private readonly Dictionary<long, JsonObject> active;
    private ReviewChanges? changes;

    internal ReviewEvidence(
        IArchiveSession archive,
        IEnumerable<JsonObject> history,
        ReviewRange range,
        string? node = null,
        string? cwd = null
    )
    {
        this.archive = archive;
        this.range = range;
        Node = node;
        Cwd = cwd;
        active = [];
        foreach (var message in history)
            if (SessionWait.Number(message["__meta"]?["seq"]) is { } seq)
                active[(long)seq] = message;
    }

    // Where the Session works now; null when it has none.
    internal string? Node { get; }
    internal string? Cwd { get; }

    // The raw messages a locator covers, or null for a block that was not found.
    internal (long First, long Last)? Span(string locator)
    {
        if (ProposalService.MessageSpan(locator) is { } span)
            return span;
        return
            ProposalService.BlockId(locator) is { } id
            && archive.ReadEffectiveBlocksRange(id, id).FirstOrDefault() is { } block
            ? (block.RawStartSeq, block.RawEndSeq)
            : null;
    }

    // Whether the locators point to at least two places that don't overlap.
    internal bool SeparatePlaces(IEnumerable<string> locators)
    {
        var spans = locators.Select(Span).OfType<(long First, long Last)>().ToArray();
        return spans.Any(left => spans.Any(right => left.Last < right.First));
    }

    // Whether the user wrote these words in one of the cited messages. Case, punctuation and
    // whitespace may differ.
    internal bool UserWrote(IEnumerable<string> locators, string quote)
    {
        var words = ProposalText.Normalize(quote);
        return words.Length > 0
            && locators
                .Select(Span)
                .OfType<(long First, long Last)>()
                .SelectMany(span => Messages(span.First, span.Last))
                .Where(row => FromUser(row.Seq, row.Message))
                .SelectMany(row => OwnPassages(row.Message))
                .Any(text =>
                    ProposalText.Normalize(text).Contains(words, StringComparison.Ordinal)
                );
    }

    // Summarized rows are only in the Archive; the newest active rows may not be there yet.
    // Read in pages: a range can hold many thousand messages with their tool output.
    private IEnumerable<(long Seq, JsonObject Message)> Messages(long first, long last)
    {
        var left = new SortedDictionary<long, JsonObject>();
        foreach (var (seq, message) in active)
            if (seq >= first && seq <= last)
                left[seq] = message;
        for (var next = first; ; )
        {
            var page = archive.ReadEffectiveMessagesPage(next, last, PageSize);
            foreach (var record in page)
            {
                left.Remove(record.Seq);
                yield return (record.Seq, record.Message);
            }
            if (page.Count < PageSize)
                break;
            next = page[^1].Seq + 1;
        }
        foreach (var (seq, message) in left)
            yield return (seq, message);
    }

    // A person's own input. A message or Task from another Session is not, whatever it quotes.
    private static bool FromUser(long seq, JsonObject message) =>
        SessionWait.Text(message["role"]) == "user"
        && TurnInitiator.FromInput(seq, message) is { } initiator
        && (
            initiator.Kind is "user" or "administrator" or "identity" or "channel"
            || initiator is { Kind: "task", From: null }
        );

    // What the person wrote in a message, each passage on its own: no framing, no quoted messages
    // and, in an answer to ask_user, the chosen options and typed text without the questions.
    private static IEnumerable<string> OwnPassages(JsonObject message)
    {
        if (
            message["__meta"]?["questionAnswer"] is JsonObject answer
            && !SessionCatalog.Flag(answer["viaMessage"])
        )
            return (answer["answers"] as JsonArray ?? [])
                .SelectMany(item =>
                    SessionWait.Strings(item?["selected"]).Append(SessionWait.Text(item?["text"]))
                )
                .Append(SessionWait.Text(answer["note"]))
                .OfType<string>();
        return (message["parts"] as JsonArray ?? [])
            .OfType<JsonObject>()
            .Select(part =>
                SessionWait.Text(part["system"]) is { } system
                    ? SessionSequenceProjection.ParseWrapper(system)
                        is { Tag: "foxwarm-message" } wrapper
                        ? wrapper.Body
                        : null
                    : SessionWait.Text(part["text"])
            )
            .OfType<string>()
            .SelectMany(WebUiTurnIndex.OwnPassages);
    }

    // Whether the reviewed range edited, moved or deleted this file or a directory above it.
    internal bool Changed(string file)
    {
        changes ??= new(Messages(range.First, range.Last).Select(row => row.Message), Node, Cwd);
        return changes.Contains(file, Node, Cwd);
    }
}
