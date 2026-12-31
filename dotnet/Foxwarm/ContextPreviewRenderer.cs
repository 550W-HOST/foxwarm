using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm;

// Selected-page Message previews; search input and folded display are deliberately independent.
internal sealed partial class ContextPreviewRenderer
{
    private readonly int budget;
    private readonly bool externalRead;
    private readonly string detail;
    private readonly HashSet<string> parts;
    private readonly string? literal;
    private readonly Regex? include;
    private readonly Regex? exclude;
    private readonly Regex? literalRegex;
    private readonly List<string> warnings = [];
    private bool Active => literal is not null || include is not null || exclude is not null;

    internal ContextPreviewRenderer(
        JsonObject options,
        int defaultBudget = 6000,
        bool externalRead = false
    )
    {
        this.externalRead = externalRead;
        parts = new HashSet<string>(["text", "tools", "images"], StringComparer.Ordinal);
        if (options.ContainsKey("parts"))
        {
            if (
                options["parts"] is not JsonArray values
                || values.Any(value =>
                    SessionWait.Text(value) is not ("text" or "tools" or "images")
                )
            )
                throw new InvalidDataException("parts must be an array of text, tools, or images.");
            parts = values
                .Select(value => SessionWait.Text(value)!)
                .ToHashSet(StringComparer.Ordinal);
        }
        var requested = SessionWait.Number(options["previewLength"]);
        if (options["previewLength"] is not null && requested is null)
            throw new InvalidDataException("previewLength must be a number when provided.");
        var value = requested is null or 0 ? defaultBudget : Math.Floor(requested.Value);
        if (!double.IsFinite(value))
            throw new InvalidDataException("previewLength must be a number when provided.");
        budget = (int)Math.Clamp(value, 1000, 20000);
        if (value < 1000)
            warnings.Add($"[warning] previewLength {value} is below the minimum; using 1000.");
        if (value > 20000)
            warnings.Add($"[warning] previewLength {value} exceeds the maximum; using 20000.");
        detail = SessionWait.Text(options["toolDetail"]) ?? "names";
        if (detail is not ("names" or "snippets" or "full"))
            throw new InvalidDataException("toolDetail must be names, snippets, or full.");
        literal =
            SessionWait.Text(options["contentFilter"]) is string filter
            && SessionGoal.Trim(filter).Length > 0
                ? SessionGoal.Trim(filter)
                : null;
        include = Pattern(options["includeRegex"], "includeRegex");
        exclude = Pattern(options["excludeRegex"], "excludeRegex");
        literalRegex = literal is null
            ? null
            : new Regex(
                Regex.Escape(literal),
                RegexOptions.IgnoreCase | RegexOptions.ECMAScript | RegexOptions.CultureInvariant
            );
    }

    private static Regex? Pattern(JsonNode? value, string label)
    {
        if (value is null || SessionWait.Text(value) == "")
            return null;
        if (SessionWait.Text(value) is not string pattern)
            throw new InvalidDataException(label + " must be a string.");
        try
        {
            return new Regex(
                pattern,
                RegexOptions.IgnoreCase | RegexOptions.ECMAScript | RegexOptions.CultureInvariant
            );
        }
        catch (ArgumentException error)
        {
            throw new InvalidDataException($"Invalid {label}: {error.Message}");
        }
    }

    internal static string Clip(string text, int limit)
    {
        if (limit <= 0)
            return "";
        if (text.Length <= limit)
            return text;
        var end = Math.Max(0, limit - 1);
        if (
            end > 0
            && end < text.Length
            && char.IsHighSurrogate(text[end - 1])
            && char.IsLowSurrogate(text[end])
        )
            end--;
        return text[..end] + "…";
    }

    private string Snippet(string text, int length)
    {
        text = SessionGoal.Trim(text);
        if (text.Length <= length)
            return text;
        var matches = new[] { literalRegex, include }
            .Where(regex => regex is not null)
            .Select(regex => regex!.Match(text))
            .Where(match => match.Success)
            .OrderBy(match => match.Index)
            .ToArray();
        if (matches.Length == 0)
            return Clip(text, length);
        var match = matches[0];
        var window = Math.Max(20, length - 2);
        var start = Math.Max(0, match.Index - Math.Max(0, window - Math.Max(1, match.Length)) / 2);
        var end = Math.Min(text.Length, start + window);
        if (end - start < window)
            start = Math.Max(0, end - window);
        if (start > 0 && char.IsLowSurrogate(text[start]) && char.IsHighSurrogate(text[start - 1]))
            start++;
        if (
            end > start
            && end < text.Length
            && char.IsHighSurrogate(text[end - 1])
            && char.IsLowSurrogate(text[end])
        )
            end--;
        return (start > 0 ? "…" : "")
            + SessionGoal.Trim(text[start..end])
            + (end < text.Length ? "…" : "");
    }

    internal static string NormalizeSearch(string text) =>
        SessionGoal.Trim(text.Replace("\r\n", "\n", StringComparison.Ordinal));

    private static string SearchText(PreviewItem item) =>
        NormalizeSearch(item.Search.Length == 0 ? item.Body : item.Search);

    private bool Matches(string text)
    {
        var search = NormalizeSearch(text);
        return (literal is null || search.Contains(literal, StringComparison.OrdinalIgnoreCase))
            && (include is null || include.IsMatch(search))
            && (exclude is null || !exclude.IsMatch(search));
    }

    /// <summary>Whether text passes this renderer's content filters; true without filters.</summary>
    internal bool Passes(string text) => Matches(text);

    // Navigation lines (a run label before the item, block labels after its heading)
    // give way to the body: complete, then with long chains elided, then left out.
    private string? RenderItem(
        PreviewItem item,
        int max,
        string? lead = null,
        string? compactLead = null
    )
    {
        if (lead is null && item.Navigation is null)
            return RenderItem(item, max, "", "", Math.Min(20, item.Body.Length));
        var wanted = Math.Min(item.Body.Length, Math.Max(120, max * 2 / 5));
        return RenderItem(item, max, lead ?? "", item.Navigation ?? "", wanted)
            ?? RenderItem(
                item,
                max,
                compactLead ?? lead ?? "",
                item.CompactNavigation ?? item.Navigation ?? "",
                wanted
            )
            // A run label stays: without it the item would read as part of the previous run.
            ?? RenderItem(item, max, compactLead ?? lead ?? "", "", Math.Min(20, item.Body.Length));
    }

    private string? RenderItem(
        PreviewItem item,
        int max,
        string lead,
        string navigation,
        int minBody
    )
    {
        var prefix =
            (lead.Length > 0 ? lead + "\n" : "")
            + (item.Heading.Length > 0 ? item.Heading + "\n" : "")
            + (navigation.Length > 0 ? navigation + "\n" : "");
        var folded = detail != "full" && !string.IsNullOrEmpty(item.OmittedTools);
        var toolMatch = Active && folded && Matches(item.OmittedTools!);
        string Notice(bool truncated) =>
            truncated && item.QuietTruncation && !toolMatch ? ""
            : truncated
                ? "[Truncated preview"
                    + (item.ToolOnly ? "; " + item.ActivityLocator : "")
                    + (toolMatch ? "; match in omitted tool content" : "")
                    + "]"
            : toolMatch ? "[Matched in omitted tool call/result content]"
            : "";
        var note = Notice(false);
        var usable = max - prefix.Length - (note.Length > 0 ? note.Length + 1 : 0);
        var truncated = item.Body.Length > usable;
        if (truncated)
        {
            note = Notice(true);
            usable = max - prefix.Length - note.Length - 1;
        }
        // Keep an explicit omission notice rather than presenting a budget excerpt as the full body.
        if (usable < minBody)
            return null;
        var body = truncated
            ? (Active ? Snippet(item.Body, usable) : Clip(item.Body, usable))
            : item.Body;
        return prefix + body + (note.Length > 0 ? "\n" + note : "");
    }

    internal string Render(
        string sessionId,
        string runtime,
        int total,
        double start,
        IReadOnlyList<JsonObject> messages
    )
    {
        var items = messages
            .Select((message, index) => Item(message, (int)start + index, sessionId))
            .ToArray();
        return RenderItems(
            items,
            runtime,
            matched =>
                $"Session `{sessionId}` - showing {matched} of {total} message(s)"
                + (
                    matched == messages.Count
                        ? ""
                        : $" ({matched} matched after filters from {messages.Count} selected)"
                )
                + ":",
            messages.Count == 0
                ? $"No messages found in session `{sessionId}` (total: {total} messages)."
                : $"No messages matched the requested filters in session `{sessionId}` (total: {total} messages)."
        );
    }

    internal int Budget => budget;

    internal static string SeqRange(long first, long last) =>
        first == last ? $"msg#{first}" : $"msg#{first}-{last}";

    internal PreviewItem ArchivedMessage(ArchiveMessageRecord record, string? ownerId = null)
    {
        var item = Item(record.Message, sessionId: ownerId ?? record.SessionId);
        var source =
            ownerId is not null && ownerId != record.SessionId
                ? "[inherited: " + record.SessionId + "]"
                : "[local]";
        return item with
        {
            Heading =
                $"[#{record.Seq}{Time(record.Timestamp)}] "
                + source
                + " "
                + Text(record.Message["role"])
                + Visibility(record.Message)
                + ":",
            Sequence = record.Seq,
            DrillDown = ArchiveDrill(ownerId ?? record.SessionId, "msg#" + record.Seq),
            ActivityTime = Time(record.Timestamp)[6..] + " ",
            ActivityLocator = "(#" + record.Seq + ") " + source + Visibility(record.Message),
        };
    }

    internal string LiveCall(JsonObject args)
    {
        if (!externalRead)
            return CtlCommandText.For("view_session", args);
        var external = (JsonObject)args.DeepClone();
        external["action"] = "read";
        return "foxwarm_session(" + EcmaJson.Stringify(external) + ")";
    }

    internal string RenderLive(string sessionId, SessionViewPage page, JsonObject options)
    {
        var items = page.Messages.Select(row => Item(row.Message, row.Index, sessionId)).ToArray();
        JsonObject Navigation(bool older)
        {
            var args = (JsonObject)options.DeepClone();
            args["sessionId"] = sessionId;
            args.Remove(older ? "start" : "before");
            args[older ? "before" : "start"] = older ? page.Begin : page.End;
            args["count"] = page.Count;
            args["historyVersion"] = page.HistoryVersion;
            return args;
        }
        var navigation = new List<string>
        {
            page.Begin > 0 && page.Count > 0
                ? "Older: " + LiveCall(Navigation(true))
                : "No older eligible page.",
        };
        if (externalRead && page.End < page.Total && page.Count > 0)
            navigation.Add("Newer: " + LiveCall(Navigation(false)));
        return RenderItems(
            items,
            $"Session `{sessionId}` · active indices [{page.Begin},{page.End}) of {page.Total}; historyVersion:{page.HistoryVersion}.\n"
                + SessionStatus.Runtime(page.Runtime, page.Live),
            matched => $"{matched} matches from {items.Length} selected eligible source records.",
            page.Count == 0 ? "Header only."
                : items.Length == 0 ? "No eligible content in this range."
                : "No selected records matched these page filters; older history was not searched.",
            navigation,
            runningCallId: SessionWait.Text(page.Runtime["state"]) == "running-tool"
                ? SessionWait.Text(page.Runtime["tool"]?["id"])
                : null,
            closing: page.Draft is { } draft ? max => Draft(draft, max) : null
        );
    }

    internal (IReadOnlyList<PreviewItem> Items, IReadOnlyList<string> Notices) FilterItems(
        IReadOnlyList<PreviewItem> items
    )
    {
        var notices = new List<string>(warnings);
        var selected = items.AsEnumerable();

        void Filter(Func<PreviewItem, bool> predicate, string label)
        {
            var before = selected.Count();
            selected = selected.Where(predicate).ToArray();
            var removed = before - selected.Count();
            if (removed > 0)
                notices.Add(
                    label.Replace(
                        "{count}",
                        removed.ToString(System.Globalization.CultureInfo.InvariantCulture),
                        StringComparison.Ordinal
                    )
                );
        }
        if (literal is not null)
            Filter(
                item => SearchText(item).Contains(literal, StringComparison.OrdinalIgnoreCase),
                "[filter] contentFilter excluded {count} item(s) because the literal case-insensitive content filter did not match."
            );
        if (include is not null)
            Filter(
                item => include.IsMatch(SearchText(item)),
                "[filter] includeRegex excluded {count} additional item(s) that remained after earlier filter stages."
            );
        if (exclude is not null)
            Filter(
                item => !exclude.IsMatch(SearchText(item)),
                "[filter] excludeRegex excluded {count} additional item(s) that remained after earlier filter stages."
            );
        return (selected.ToArray(), notices);
    }

    internal string RenderItems(
        IReadOnlyList<PreviewItem> items,
        string context,
        Func<int, string> titleFor,
        string empty,
        IReadOnlyList<string>? extraNotices = null,
        int? maxItems = null,
        string? runningCallId = null,
        // A section after the items, rendered within the given length. It may take two fifths of
        // the budget, and what the items leave.
        Func<int, string?>? closing = null
    )
    {
        var filtered = FilterItems(items);
        var selected = filtered.Items;
        var notices = filtered.Notices.ToList();
        var sourceMatches = (maxItems is { } maximum ? selected.Take(maximum) : selected).ToArray();
        var matched = GroupTools(sourceMatches, runningCallId);
        var example = sourceMatches.FirstOrDefault(item => item.DrillDown is not null)?.DrillDown;
        var footer =
            "Details: toolDetail:\"snippets\" or \"full\"; increase previewLength or narrow the range."
            + (
                example is not null ? " Archive example: " + example
                : externalRead ? " Archive originals are not available through this endpoint."
                : ""
            );
        var totalBudget = budget - footer.Length - 2;
        var contentBudget = totalBudget - (closing?.Invoke(totalBudget * 2 / 5) is { } ending ? ending.Length + 2 : 0);
        string Finish(string content) =>
            content
            + (contentBudget < totalBudget ? "\n\n" + closing!(totalBudget - content.Length - 2) : "")
            + "\n\n"
            + footer;
        var selectionOmitted = selected.Count() - sourceMatches.Length;
        if (selectionOmitted > 0)
            notices.Add(
                $"[selection] {selectionOmitted} additional matched item(s) omitted by the requested result limit."
            );
        var priority = (extraNotices ?? [])
            .Concat(matched.SelectMany(item => item.PriorityNotices ?? []))
            .Select(SessionGoal.Trim)
            .Where(notice => notice.Length > 0)
            .Take(4)
            .ToArray();
        var title = titleFor(sourceMatches.Length);
        string Prefix(int reserveForBody)
        {
            var available = Math.Max(0, contentBudget - reserveForBody);
            var sections = new List<string>();
            var used = 0;
            void Append(string text, int max)
            {
                var separator = sections.Count > 0 ? 1 : 0;
                if (text.Length == 0 || max <= separator)
                    return;
                var bounded = Clip(text, max - separator);
                if (bounded.Length == 0)
                    return;
                sections.Add(bounded);
                used += bounded.Length + separator;
            }
            var titleReserve = Math.Min(160, title.Length) + 1;
            Append(context, Math.Max(0, Math.Min(Math.Max(360, budget / 10), available - used - titleReserve)));
            foreach (var notice in priority)
            {
                var remaining = available - used - titleReserve;
                var action =
                    // Persisted notices keep the former call form.
                    notice.Contains("recall(", StringComparison.Ordinal)
                    || notice.Contains("view_session(", StringComparison.Ordinal)
                    || notice.Contains(CtlCommandText.Prefix("recall"), StringComparison.Ordinal)
                    || notice.Contains(
                        CtlCommandText.Prefix("view_session"),
                        StringComparison.Ordinal
                    )
                    || notice.Contains("foxwarm_session(", StringComparison.Ordinal);
                if (action && notice.Length + 1 > remaining)
                    Append(
                        "[Navigation exceeds this preview budget; rerun with "
                            + (
                                externalRead
                                    ? "previewLength:20000"
                                    : CtlCommandText.Option("view_session", "previewLength", 20000)
                            )
                            + " or shorter page filters.]",
                        remaining
                    );
                else
                    Append(notice, Math.Max(0, action ? remaining : Math.Min(560, remaining)));
            }
            var medium = string.Join('\n', notices);
            Append(
                medium,
                Math.Min(medium.Length + 1, Math.Max(0, available - used - titleReserve))
            );
            Append(title, Math.Max(0, available - used));
            return string.Join('\n', sections);
        }
        if (matched.Length == 0)
        {
            var suffix = "\n\n" + empty;
            return Finish(Clip((Prefix(suffix.Length) + suffix).TrimStart(), contentBudget));
        }
        var prefix = Prefix(242);
        var output = prefix.Length > 0 ? prefix + "\n\n" : "";
        // Items not displayed: skipped ones (at most the first six sequence numbers are
        // kept) followed by the remaining tail from `from`. Constant work per call.
        var skippedCount = 0;
        var skippedSeqs = new List<long?>(6);
        string Omission(int from)
        {
            var tailCount = matched.Length - from;
            var count = skippedCount + tailCount;
            string range;
            if (skippedCount == 0)
            {
                // A trailing run keeps its range.
                var first = matched[from].Sequence;
                var last = matched[^1].Sequence;
                range = first is null || last is null ? "" : $" (#{first}–#{last})";
            }
            else
            {
                // Items skipped in between are listed.
                var seqs = skippedSeqs
                    .Concat(
                        Enumerable
                            .Range(from, Math.Min(tailCount, 6))
                            .Select(index => matched[index].Sequence)
                    )
                    .Take(6)
                    .ToArray();
                range = seqs.Any(seq => seq is null)
                    ? ""
                    : " ("
                        + string.Join(", ", seqs.Select(seq => $"#{seq}"))
                        + (count > 6 ? ", …" : "")
                        + ")";
            }
            return $"[{count} item(s){range} not displayed: previewLength budget {budget}.]";
        }
        // A run is adjacent items with the same label and consecutive sequence numbers,
        // ascending or descending; a gap starts a new run with its own range.
        var runEnd = new int[matched.Length];
        var linked = new bool[matched.Length];
        for (var index = matched.Length - 1; index >= 0; index--)
        {
            runEnd[index] = index;
            if (index + 1 >= matched.Length || matched[index].Section is null)
                continue;
            var (current, next) = (matched[index], matched[index + 1]);
            var step = current.Sequence is long a && next.Sequence is long b ? b - a : (long?)null;
            var nextStep =
                index + 2 < matched.Length
                && linked[index + 1]
                && next.Sequence is long c
                && matched[index + 2].Sequence is long d
                    ? d - c
                    : (long?)null;
            linked[index] =
                next.Section == current.Section
                && (
                    current.Sequence is null && next.Sequence is null
                    || step is 1 or -1 && (nextStep is null || nextStep == step)
                );
            if (linked[index])
                runEnd[index] = runEnd[index + 1];
        }
        // A run label is printed before the first displayed item of its run.
        (string Full, string Compact)? Section(int index, bool continues)
        {
            var label = matched[index].Section;
            if (label is null || continues)
                return null;
            var compact = matched[index].CompactSection ?? label;
            if (
                matched[index].Sequence is not long first
                || matched[runEnd[index]].Sequence is not long last
            )
                return ($"[{label}]", $"[{compact}]");
            var range = SeqRange(Math.Min(first, last), Math.Max(first, last));
            return ($"[{range} {label}]", $"[{range} {compact}]");
        }
        // An item that does not fit is skipped; later, shorter items are still tried.
        var tail = 0;
        var shown = -1;
        for (var index = 0; index < matched.Length; index++)
        {
            var remaining = matched.Length - index;
            var available = contentBudget - output.Length;
            if (available <= 120)
            {
                tail = remaining;
                break;
            }
            var reserve =
                skippedCount > 0 || index + 1 < matched.Length ? Omission(index + 1).Length + 2 : 0;
            // After a skipped item the run label is repeated, so the next item is not
            // read as part of the range named above it.
            var section = Section(index, shown >= 0 && shown == index - 1 && linked[shown]);
            var separator =
                shown < 0 ? ""
                : section is null
                && detail == "names"
                && matched[shown].ToolOnly
                && matched[index].ToolOnly
                    ? "\n"
                : "\n\n";
            var max = available - separator.Length - reserve;
            var itemBudget = Math.Min(max, Math.Max(320, max / remaining));
            var item = RenderItem(matched[index], itemBudget, section?.Full, section?.Compact);
            if (item is null)
            {
                if (skippedCount < 6)
                    skippedSeqs.Add(matched[index].Sequence);
                skippedCount++;
                continue;
            }
            output += separator + item;
            shown = index;
        }
        if (skippedCount + tail > 0)
        {
            var note = "\n\n" + Omission(matched.Length - tail);
            output = Clip(output, contentBudget - note.Length) + note;
        }
        return Finish(Clip(output, contentBudget).TrimEnd());
    }
}
