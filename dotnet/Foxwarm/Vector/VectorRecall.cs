using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using static Foxwarm.Vector.VectorText;

namespace Foxwarm.Vector;

internal sealed record StructuredVectorRecall(
    IReadOnlyList<PreviewItem> Items,
    JsonArray Sources,
    string SearchLabel,
    int HitCount,
    IReadOnlyList<string> Notices,
    IReadOnlyList<JsonObject>? Candidates = null,
    int OmittedActive = 0
);

internal static class VectorRecall
{
    internal static int Limit(JsonNode? value)
    {
        if (
            value is null
            || value is JsonValue scalar
                && scalar.TryGetValue<string>(out var text)
                && text.Length == 0
        )
            return 5;
        var number = SessionWait.Number(value);
        if (number is null || !double.IsFinite(number.Value))
            throw new InvalidDataException("limit must be a positive number when provided.");
        return (int)Math.Clamp(Math.Floor(number.Value), 1, 20);
    }

    private static (long First, long Last)? Range(JsonObject hit)
    {
        static long? Positive(JsonNode? value) =>
            SessionWait.Number(value) is { } number
            && number > 0
            && number <= 9007199254740991
            && Math.Floor(number) == number
                ? (long)number
                : null;
        var first =
            Positive(hit["raw_start_seq"]) ?? Positive(hit["start_seq"]) ?? Positive(hit["seq"]);
        var last = Positive(hit["raw_end_seq"]) ?? Positive(hit["end_seq"]) ?? first;
        return first is { } start && last is { } end
            ? (Math.Min(start, end), Math.Max(start, end))
            : null;
    }

    private static JsonObject MessageSource(ArchiveMessageRecord record)
    {
        var message = (JsonObject)record.Message.DeepClone();
        var meta = message["__meta"] as JsonObject ?? new JsonObject();
        if (message["__meta"] is null)
            message["__meta"] = meta;
        meta["seq"] = record.Seq;
        meta["timestamp"] = record.Timestamp;
        meta["contextArchiveItem"] = new JsonObject { ["kind"] = "message", ["seq"] = record.Seq };
        return message;
    }

    // The candidate kept in a cursor window remembers which rows this source showed.
    private static JsonObject WithSelection(
        JsonObject hit,
        IReadOnlyList<ArchiveMessageRecord> rows
    )
    {
        var copy = (JsonObject)hit.DeepClone();
        copy["selected_seqs"] = new JsonArray(
            rows.Select(row => (JsonNode?)JsonValue.Create(row.Seq)).ToArray()
        );
        return copy;
    }

    private static JsonObject BlockSource(ArchiveBlockRecord block, TimeZoneInfo? zone)
    {
        var message = block.ToMessage(zone);
        message["__meta"]!["contextArchiveItem"] = new JsonObject
        {
            ["kind"] = "block",
            ["id"] = block.Id,
        };
        return message;
    }

    internal static async Task<StructuredVectorRecall> SearchAsync(
        VectorService vector,
        Func<string, IArchiveSession> archiveReader,
        string query,
        int limit,
        VectorSearchOptions options,
        string effectiveScope,
        string? resolvedSessionId,
        JsonObject? filters = null,
        bool preferBlocks = false,
        bool bounded = false,
        Action<JsonObject>? fallbackWarning = null,
        Func<string, bool>? sourceAllowed = null,
        bool filterSources = false,
        RecallNavigation? navigation = null,
        CancellationToken cancellationToken = default,
        Func<ArchiveMessageRecord, bool>? readable = null,
        TimeZoneInfo? zone = null
    )
    {
        if (Trim(query).Length == 0)
            throw new InvalidDataException("Search query must be non-empty.");
        // Leaving out active-context sources consumes candidates; keep some headroom.
        var candidateLimit = Math.Max(limit * 4, 20) + (navigation?.Excludes == true ? 20 : 0);
        VectorSearchResult detailed;
        var unavailable = false;
        try
        {
            detailed = await vector.SearchAsync(
                query,
                candidateLimit,
                options with
                {
                    PreferBlocks = preferBlocks,
                },
                cancellationToken
            );
        }
        catch (VectorUnavailableException error)
            when (error.Code == "VECTOR_UNAVAILABLE"
                && vector.Initializing
                && effectiveScope == "current-session"
                && resolvedSessionId is not null
            )
        {
            // The exact-Session Archive fallback is bounded and authoritative even while
            // the optional owner is initializing. Never query unrepaired dense metadata.
            unavailable = true;
            detailed = new([], new JsonObject { ["ready"] = false, ["errorCode"] = error.Code });
        }
        var hits = detailed.Hits;
        var fallbackUsed = false;
        cancellationToken.ThrowIfCancellationRequested();
        if (
            effectiveScope == "current-session"
            && resolvedSessionId is not null
            && (
                detailed.Lexical["configured"]?.GetValue<bool>() != true
                || detailed.Lexical["ready"]?.GetValue<bool>() != true
                || detailed.Lexical["backfilling"]?.GetValue<bool>() == true
                || detailed.Lexical["errorCode"] is not null
            )
        )
        {
            try
            {
                var lexical = ArchiveLexicalRecall.Search(
                    archiveReader(resolvedSessionId),
                    archiveReader,
                    query,
                    candidateLimit,
                    options
                );
                hits = VectorRuntime.Fuse(hits, lexical, candidateLimit);
                fallbackUsed = lexical.Count > 0;
            }
            catch { }
        }
        var hybridUsed = detailed.Lexical["used"]?.GetValue<bool>() == true;
        var labelText =
            unavailable ? "bounded identifier fallback (Vector unavailable)"
            : hybridUsed
                ? fallbackUsed ? "hybrid search with bounded identifier fallback"
                    : "hybrid search"
            : fallbackUsed ? "semantic search with bounded identifier fallback"
            : "vector search";
        var selected = Reload(
            archiveReader,
            hits,
            query,
            bounded ? limit : candidateLimit,
            options,
            resolvedSessionId,
            filters,
            bounded,
            fallbackWarning,
            sourceAllowed,
            filterSources,
            navigation: navigation,
            cancellationToken: cancellationToken,
            readable: readable,
            zone: zone
        );
        return selected with { SearchLabel = labelText };
    }

    internal static StructuredVectorRecall Reload(
        Func<string, IArchiveSession> archiveReader,
        IReadOnlyList<JsonObject> hits,
        string query,
        int limit,
        VectorSearchOptions options,
        string? resolvedSessionId,
        JsonObject? filters = null,
        bool bounded = false,
        Action<JsonObject>? fallbackWarning = null,
        Func<string, bool>? sourceAllowed = null,
        bool filterSources = false,
        bool strict = false,
        RecallNavigation? navigation = null,
        CancellationToken cancellationToken = default,
        // Bounded only: a message source is anchored on a message this accepts, and a source
        // without one, including one that can't be read any more, is skipped before it counts
        // toward the limit or a rank.
        Func<ArchiveMessageRecord, bool>? readable = null,
        TimeZoneInfo? zone = null
    )
    {
        var renderer = new ContextPreviewRenderer(filters ?? new(), 1000);
        // A cursor page reuses its window's selection; only a new search leaves out
        // the caller's active context.
        var excluding = navigation?.Excludes == true && !strict;
        var items = new List<PreviewItem>();
        var sources = new JsonArray();
        var candidates = new List<JsonObject>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var hit in hits)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var sourceId = Text(hit["session_id"]);
            if (sourceId.Length == 0 || sourceAllowed is not null && !sourceAllowed(sourceId))
            {
                if (strict)
                    throw new InvalidDataException(
                        "A recalled source is no longer accessible; start a new search."
                    );
                continue;
            }
            // Reloaded, shown and named under the source's current canonical identity, not the
            // ID its dense row stored before a rename or move, so drill-down hints open it.
            var readId =
                bounded && resolvedSessionId is not null
                    ? resolvedSessionId
                    : archiveReader(sourceId).CanonicalSessionId;
            if (strict && hit["compatibility"] is JsonObject compatibility)
            {
                // This source was already unavailable when the filtered window was made.
                // Preserve that classification/excerpt, not a newly substituted source.
                var excerpt = Text(compatibility["fallbackExcerpt"]);
                items.Add(new("", excerpt, excerpt, null));
                sources.Add(compatibility.DeepClone());
                candidates.Add(hit);
                continue;
            }
            var archive = archiveReader(readId);
            var kind = Text(hit["kind"]);
            var blockId = SessionWait.Number(hit["block_id"]);
            var modernFact = kind == "fact" && blockId.HasValue;
            var range = Range(hit);
            PreviewItem? item = null;
            JsonObject? source = null;
            // In the caller's active context: counted as left out instead of shown.
            var leftOut = false;
            JsonObject? remembered = null;
            // Not a match once the active rows are set aside, and not shown.
            var dropped = false;
            var reason = "legacy-source-identity-unavailable";
            var key = Text(hit["source_family"] ?? hit["id"]);
            if (kind == "block" || modernFact)
            {
                if (
                    blockId is { } number
                    && number > 0
                    && number <= 9007199254740991
                    && Math.Floor(number) == number
                    && new ArchiveContextReader(archive).Block((long)number) is { } stored
                )
                {
                    var block = ArchiveContextReader.HydrateBlock(archive, stored);
                    var own = ArchiveContextReader.BlockItem(block, readId, zone);
                    if (excluding && navigation!.IsActiveBlock(block.SessionId, block.Id))
                    {
                        // Only a block the filters would keep counts as left out.
                        leftOut = renderer.Passes(own.Search);
                        dropped = !leftOut;
                    }
                    var placement = navigation
                        ?.ForBlock(resolvedSessionId, sourceId, block)
                        .ParentLabel(block);
                    var facts =
                        (hit["matched_facts"] as JsonArray)?.OfType<JsonObject>().Take(3).ToArray()
                        ?? [];
                    var factText = string.Join(
                        "\n\n",
                        facts.Select(fact =>
                            "[matched memory fact"
                            + (
                                Text(fact["fact_kind"]).Length > 0
                                    ? ": " + Text(fact["fact_kind"])
                                    : ""
                            )
                            + (
                                Text(fact["attributed_to"]).Length > 0
                                    ? ", attributed:" + Text(fact["attributed_to"])
                                    : ""
                            )
                            + "]\n"
                            + CompactPrompt.TruncateGraphemes(Text(fact["text"]), 1000, "", false)
                        )
                    );
                    item = own with
                    {
                        Heading = $"[vector source session:{readId}] " + own.Heading,
                        Navigation = placement is null ? null : "[" + placement.Full + "]",
                        CompactNavigation = placement is null
                            ? null
                            : "[" + placement.Compact + "]",
                        Body = own.Body + (factText.Length == 0 ? "" : "\n\n" + factText),
                        Search =
                            own.Search
                            + "\n"
                            + string.Join('\n', facts.Select(fact => Text(fact["text"]))),
                    };
                    key = Text(hit["source_family"]);
                    if (key.Length == 0)
                        key = $"vector:block:{sourceId}:{block.Id}";
                    source = new()
                    {
                        ["key"] = key,
                        ["sessionId"] = readId,
                        ["kind"] = "block",
                        ["sourceRange"] = new JsonObject
                        {
                            ["startSeq"] = block.RawStartSeq,
                            ["endSeq"] = block.RawEndSeq,
                        },
                        // Its first original message: where Conversation shows the block's range.
                        ["anchorSeq"] = block.RawStartSeq,
                        ["blockId"] = block.Id,
                        ["placement"] = placement?.Full,
                        ["messages"] = new JsonArray(BlockSource(block, zone)),
                        ["matchedFacts"] = new JsonArray(
                            facts
                                .Select(fact =>
                                    (JsonNode?)
                                        new JsonObject
                                        {
                                            ["kind"] = fact["fact_kind"]?.DeepClone(),
                                            ["text"] = CompactPrompt.TruncateGraphemes(
                                                Text(fact["text"]),
                                                300,
                                                "",
                                                false
                                            ),
                                        }
                                )
                                .ToArray()
                        ),
                    };
                }
                else
                    reason = "archive-block-source-missing";
            }
            if (
                item is null
                && !(modernFact && reason == "archive-block-source-missing")
                && range is { } rawRange
            )
            {
                IReadOnlyList<ArchiveMessageRecord> records =
                    bounded && !filterSources
                        ? []
                        : archive
                            .ReadEffectiveMessagesRange(rawRange.First, rawRange.Last)
                            .Where(record =>
                                (options.StartTime is null || record.Timestamp >= options.StartTime)
                                && (options.EndTime is null || record.Timestamp < options.EndTime)
                            )
                            .ToArray();
                if (
                    (options.StartTime is not null || options.EndTime is not null)
                    && records.Count == 0
                )
                {
                    if (strict)
                        throw new InvalidDataException(
                            "A recalled source is no longer available; start a new search."
                        );
                    continue;
                }
                var activeCount = 0;
                if (hit["selected_seqs"] is JsonArray chosen)
                {
                    // A cursor page shows the rows this window selected, nothing else.
                    var seqs = chosen
                        .Select(value => SessionWait.Number(value))
                        .OfType<double>()
                        .Select(value => (long)value)
                        .ToHashSet();
                    records = records.Where(record => seqs.Contains(record.Seq)).ToArray();
                }
                else if (excluding && records.Count > 0)
                {
                    // Filters, the selected window and the left-out count all use the
                    // rows outside the caller's active context. A source whose matching
                    // content is only in active rows is left out, not shown without it.
                    var split = records.ToLookup(navigation!.IsActive);
                    var active = split[true].ToArray();
                    activeCount = active.Length;
                    if (active.Length > 0)
                    {
                        var kept = split[false].ToArray();
                        var keptMatches =
                            kept.Length > 0
                            && renderer.Passes(
                                string.Join("\n\n", kept.Select(VectorRawWindow.SearchText))
                            );
                        if (!keptMatches)
                        {
                            leftOut = renderer.Passes(
                                string.Join("\n\n", active.Select(VectorRawWindow.SearchText))
                            );
                            dropped = !leftOut && kept.Length == 0;
                        }
                        records = kept;
                    }
                }
                var window =
                    leftOut || dropped ? new VectorRawSelection([], 0, 0, 0, [])
                    : bounded && !filterSources
                        ? VectorRawWindow.Bounded(
                            archive,
                            rawRange.First,
                            rawRange.Last,
                            query,
                            Text(hit["chunk_text"]),
                            cancellationToken,
                            readable
                        )
                    : hit["selected_seqs"] is JsonArray && records.Count > 0
                        ? new VectorRawSelection(records, records[0].Seq, records[^1].Seq, 0, [])
                    : VectorRawWindow.Select(
                        records,
                        query,
                        Text(hit["chunk_text"]),
                        filters,
                        readId
                    );
                if (activeCount > 0)
                    window = window with { OmittedCount = window.OmittedCount + activeCount };
                if (readable is not null && window.Records.Count == 0)
                    dropped = !leftOut;
                if (window.Records.Count > 0)
                {
                    var messageItems = window
                        .Records.Select(record => renderer.ArchivedMessage(record, readId))
                        .ToArray();
                    var coverage = navigation
                        ?.ForMessages(resolvedSessionId, sourceId, window.Records)
                        .Summary(window.Records);
                    key = Text(hit["source_family"]);
                    if (key.Length == 0)
                        key = $"vector:raw:{sourceId}:{rawRange.First}-{rawRange.Last}";
                    item = new(
                        $"[vector source session:{readId}; full hit msg#{rawRange.First}-{rawRange.Last}; selected msg#{window.FirstSeq}-{window.LastSeq}; omitted {window.OmittedCount} message(s)]",
                        string.Join(
                            "\n\n",
                            renderer
                                .GroupTools(messageItems)
                                .Select(message =>
                                    (message.Heading.Length > 0 ? message.Heading + "\n" : "")
                                    + message.Body
                                )
                        ),
                        bounded && !filterSources
                            ? ""
                            : string.Join("\n\n", records.Select(VectorRawWindow.SearchText)),
                        string.Join(
                            "\n\n",
                            messageItems
                                .Select(message => message.OmittedTools)
                                .Where(text => !string.IsNullOrEmpty(text))
                        ),
                        window.Notices,
                        DrillDown: ContextPreviewRenderer.ArchiveDrill(
                            readId,
                            $"msg#{window.FirstSeq}-{window.LastSeq}"
                        ),
                        Navigation: coverage?.Full,
                        CompactNavigation: coverage?.Compact
                    );
                    source = new()
                    {
                        ["key"] = key,
                        ["sessionId"] = readId,
                        ["kind"] = "messages",
                        ["sourceRange"] = new JsonObject
                        {
                            ["startSeq"] = rawRange.First,
                            ["endSeq"] = rawRange.Last,
                        },
                        ["messages"] = new JsonArray(
                            window
                                .Records.Select(record => (JsonNode?)MessageSource(record))
                                .ToArray()
                        ),
                    };
                    if (window.AnchorSeq > 0)
                        source["anchorSeq"] = window.AnchorSeq;
                    if (coverage is not null)
                        source["coverage"] = coverage.Full;
                    if (bounded)
                        remembered = WithSelection(hit, window.Records);
                }
                else if (leftOut || dropped)
                {
                    key = Text(hit["source_family"]);
                    if (key.Length == 0)
                        key = $"vector:raw:{sourceId}:{rawRange.First}-{rawRange.Last}";
                }
                else if (reason != "archive-block-source-missing")
                    reason = "archive-message-source-missing";
            }
            if (leftOut || dropped)
            {
                if (seen.Add(key) && leftOut)
                    navigation!.CountOmitted();
                continue;
            }
            if (item is null)
            {
                if (strict)
                    throw new InvalidDataException(
                        "A recalled source is no longer available; start a new search."
                    );
                // Nothing readable to show or open.
                if (readable is not null)
                    continue;
                try
                {
                    var warning = new JsonObject
                    {
                        ["classification"] = "vector-recall-compatibility-fallback",
                        ["reason"] = reason,
                        ["sourceSessionId"] = SafeClip(Trim(sourceId), 160),
                        ["agent"] = SafeClip(Trim(Text(hit["agent"])), 160),
                        ["memoryKind"] = SafeClip(kind, 160),
                        ["sourceKind"] = SafeClip(Text(hit["source_kind"]), 160),
                        ["blockId"] = blockId,
                        ["rawStartSeq"] = range?.First,
                        ["rawEndSeq"] = range?.Last,
                    };
                    if (fallbackWarning is not null)
                        fallbackWarning(warning);
                    else
                        Console.Error.WriteLine(EcmaJson.Stringify(warning));
                }
                catch { }
                var text =
                    SessionWait.Text(hit["text"])
                    ?? SessionWait.Text(hit["chunk_text"])
                    ?? "[empty vector hit]";
                var label = range is { } fallbackRange
                    ? $"msg#{fallbackRange.First}-{fallbackRange.Last}"
                    : "seq:" + Text(hit["seq"]);
                item = new($"[vector source session:{readId} {label}]", text, text, null);
                source = new()
                {
                    ["key"] = key,
                    ["sessionId"] = readId,
                    ["kind"] = "unavailable",
                    ["messages"] = new JsonArray(),
                    ["fallbackExcerpt"] = CompactPrompt.TruncateGraphemes(text, 500, "", false),
                };
                key =
                    "vector:fallback:"
                    + (Text(hit["id"]) is { Length: > 0 } id ? id : sourceId + ":" + label);
            }
            if (!seen.Add(key))
                continue;
            items.Add(item);
            candidates.Add(remembered ?? hit);
            if (bounded)
            {
                if (source is not null)
                {
                    source["rank"] = sources.Count + 1;
                    source["denseDistance"] = hit["_distance"]?.DeepClone();
                    source["lexicalScore"] = hit["lexical_score"]?.DeepClone();
                    source["lexicalRank"] = hit["lexical_rank"]?.DeepClone();
                    source["fusionScore"] = hit["fusion_score"]?.DeepClone();
                    source["locator"] = new JsonObject
                    {
                        ["sessionId"] = Text(source["sessionId"]),
                        ["kind"] = Text(source["kind"]),
                        ["sourceRange"] = source["sourceRange"]?.DeepClone(),
                    };
                    sources.Add(source);
                }
            }
            if (!filterSources && items.Count >= limit)
                break;
        }
        IReadOnlyList<string> notices = [];
        if (filterSources)
        {
            // A cursor already selected these immutable sources with the bound filters.
            // In particular, its bounded compatibility excerpt may omit the original match.
            var filtered = strict
                ? (
                    Items: (IReadOnlyList<PreviewItem>)items,
                    Notices: (IReadOnlyList<string>)Array.Empty<string>()
                )
                : renderer.FilterItems(items);
            notices = filtered.Notices;
            var selected = filtered.Items.Take(limit).ToHashSet(ReferenceEqualityComparer.Instance);
            for (var index = items.Count - 1; index >= 0; index--)
            {
                if (selected.Contains(items[index]))
                    continue;
                items.RemoveAt(index);
                candidates.RemoveAt(index);
                sources.RemoveAt(index);
            }
            for (var index = 0; index < sources.Count; index++)
                sources[index]!["rank"] = index + 1;
        }
        return new(
            items,
            sources,
            "",
            hits.Count,
            notices,
            candidates,
            navigation?.OmittedActive ?? 0
        );
    }
}
