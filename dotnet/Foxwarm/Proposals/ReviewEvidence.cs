using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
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
internal sealed partial class ReviewEvidence
{
    private readonly IArchiveSession archive;
    private readonly ReviewRange range;
    private readonly Dictionary<long, JsonObject> active;
    private HashSet<string>? changed;

    internal ReviewEvidence(
        IArchiveSession archive,
        IEnumerable<JsonObject> history,
        ReviewRange range
    )
    {
        this.archive = archive;
        this.range = range;
        active = [];
        foreach (var message in history)
            if (SessionWait.Number(message["__meta"]?["seq"]) is { } seq)
                active[(long)seq] = message;
    }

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
                .Any(row =>
                    ProposalText
                        .Normalize(Text(row.Message))
                        .Contains(words, StringComparison.Ordinal)
                );
    }

    // Summarized rows are only in the Archive; the newest active rows may not be there yet.
    private IEnumerable<(long Seq, JsonObject Message)> Messages(long first, long last)
    {
        var archived = archive.ReadEffectiveMessagesRange(first, last);
        var seen = archived.Select(record => record.Seq).ToHashSet();
        return archived
            .Select(record => (record.Seq, record.Message))
            .Concat(
                active
                    .Where(row => row.Key >= first && row.Key <= last && !seen.Contains(row.Key))
                    .Select(row => (row.Key, row.Value))
            );
    }

    // A person's own input. A message or Task from another Session is not, whatever it quotes.
    private static bool FromUser(long seq, JsonObject message) =>
        SessionWait.Text(message["role"]) == "user"
        && TurnInitiator.FromInput(seq, message) is { } initiator
        && (
            initiator.Kind is "user" or "administrator" or "identity" or "channel"
            || initiator is { Kind: "task", From: null }
        );

    private static string Text(JsonObject message) =>
        string.Join(
            '\n',
            (message["parts"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Select(part => SessionWait.Text(part["text"]) ?? SessionWait.Text(part["system"]))
                .OfType<string>()
        );

    // Whether the reviewed range edited, moved or deleted this file or a directory above it.
    // Shell commands are read for the paths they name, so this errs towards "changed".
    internal bool Changed(string file)
    {
        changed ??= ChangedPaths();
        var path = Clean(file);
        for (var end = path.Length; end > 0; end = path.LastIndexOf('/', end - 1))
        {
            var name = path[..end];
            if (
                changed.Contains(name)
                || changed.Any(item =>
                    item.EndsWith("/" + name, StringComparison.Ordinal)
                    || name.EndsWith("/" + item, StringComparison.Ordinal)
                )
            )
                return true;
        }
        return false;
    }

    private HashSet<string> ChangedPaths()
    {
        var paths = new HashSet<string>(StringComparer.Ordinal);
        foreach (
            var call in Messages(range.First, range.Last)
                .SelectMany(row => row.Message["parts"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Select(part => part["functionCall"] as JsonObject)
                .OfType<JsonObject>()
        )
        {
            var args = call["args"] as JsonObject ?? [];
            switch (SessionWait.Text(call["name"]))
            {
                case "edit" or "write":
                    if (SessionWait.Text(args["filePath"]) is { } path)
                        paths.Add(Clean(path));
                    foreach (
                        Match header in PatchHeader()
                            .Matches(SessionWait.Text(args["apply_patch"]) ?? "")
                    )
                        paths.Add(Clean(header.Groups[1].Value));
                    break;
                case "exec":
                    // One simple command at a time: listing a directory after deleting another
                    // is no change.
                    foreach (
                        var command in Separator().Split(SessionWait.Text(args["command"]) ?? "")
                    )
                    {
                        Named(command, ChangingCommand());
                        foreach (Match target in Redirect().Matches(command))
                            paths.Add(Clean(target.Groups[1].Value));
                    }
                    break;
                case "run_script":
                    // Its calls and their arguments can be anywhere in the script.
                    var script = args.ToJsonText().Replace("\\n", "\n");
                    if (ChangingScript().IsMatch(script))
                        foreach (Match word in Word().Matches(script))
                            if (word.Value.Contains('/') || word.Value.Contains('.'))
                                paths.Add(Clean(word.Value.TrimEnd('\\')));
                    break;
            }
        }
        paths.Remove("");
        return paths;

        void Named(string text, Regex changes)
        {
            // The command's own words are not paths: a checkout may be in a directory named git.
            if (changes.Match(text) is { Success: true } change)
                foreach (Match word in Word().Matches(text[(change.Index + change.Length)..]))
                    if (!word.Value.StartsWith('-'))
                        paths.Add(Clean(word.Value));
        }
    }

    private static string Clean(string path)
    {
        path = path.Trim().Replace('\\', '/').TrimEnd('/');
        while (path.StartsWith("./", StringComparison.Ordinal))
            path = path[2..];
        return path is "." or ".." ? "" : path;
    }

    [GeneratedRegex(@"^\*\*\* (?:Add|Update|Delete) File: (.+)$", RegexOptions.Multiline)]
    private static partial Regex PatchHeader();

    [GeneratedRegex(
        @"(?:^|[\s;&|(])(?:rm|mv|rmdir|unlink|tee|sed\s+-i\S*|git\s+(?:rm|mv)|Remove-Item|Move-Item)\s",
        RegexOptions.Multiline
    )]
    private static partial Regex ChangingCommand();

    [GeneratedRegex(
        @"[""'\\](?:edit|write)[""'\\]|(?:^|[\s;&|(""'])(?:rm|mv|rmdir|tee|sed\s+-i\S*|git\s+(?:rm|mv))\s",
        RegexOptions.Multiline
    )]
    private static partial Regex ChangingScript();

    [GeneratedRegex(@">\s*(?!/dev/)([^\s""'`;&|<>()]+)")]
    private static partial Regex Redirect();

    [GeneratedRegex(@"&&|[;|\n]")]
    private static partial Regex Separator();

    [GeneratedRegex(@"[^\s""'`;&|<>(),=]+")]
    private static partial Regex Word();
}
