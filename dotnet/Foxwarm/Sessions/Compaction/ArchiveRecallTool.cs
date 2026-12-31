using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Tools;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

internal static class ArchiveRecallTool
{
    public static JsonObject Definition() =>
        JsonNode
            .Parse(
                """
                {
                  "type": "function",
                  "name": "recall",
                  "description": "Read archived conversation context or find historical evidence. Use target for known message/block references, text_query for a bounded literal search in one Session without Vector, or vector_query for semantic search. Filters narrow the selected results; they do not search unselected history.",
                  "parameters": {
                    "type": "object",
                    "properties": {
                      "sessionId": {
                        "type": "string",
                        "description": "Session for exact lookup, literal search or semantic search in one Session. Defaults to this Session."
                      },
                      "agentName": {
                        "type": "string",
                        "description": "Agent whose Sessions a semantic search covers; `*` for every Agent. Omit for this Agent."
                      },
                      "target": {
                        "type": "string",
                        "description": "What to open: overview (default), blocks, B#126, msg:B#126 or msg#10637-10680. block#126 is also accepted. Message numbers are Archive sequences, not active-history indices. Results name blocks whose raw span has a message, and each parent. Omit with text_query or vector_query."
                      },
                      "vector_query": {
                        "type": "string",
                        "description": "Search earlier context by meaning and return matching source messages or block summaries. Items already in your active context are left out."
                      },
                      "limit": {
                        "type": "number",
                        "description": "Maximum search results. Defaults to 5, up to 20."
                      },
                      "cursor": {
                        "type": "string",
                        "description": "Opaque continuation cursor returned by structured semantic recall. Continues the same bounded ranked window; keep the query, filters, scope, time range, and limit unchanged. If the cursor expires, start a new search."
                      },
                      "startTime": {
                        "type": "string",
                        "description": "Inclusive ISO-8601 timestamp lower bound for semantic results. Date/time filters use UTC and the half-open [startTime,endTime) interval."
                      },
                      "endTime": {
                        "type": "string",
                        "description": "Exclusive ISO-8601 timestamp upper bound for semantic results. Date/time filters use UTC and the half-open [startTime,endTime) interval."
                      },
                      "scope": {
                        "type": "string",
                        "enum": [
                          "current-session",
                          "current-agent"
                        ],
                        "description": "Scope for semantic search: this Session, or every Session of this Agent (default)."
                      },
                      "previewLength": {
                        "type": "number",
                        "description": "Total character budget for preview text. Omit or use 0 for the default; other values are bounded to 1,000–20,000. An opened B#N shows its own summary in full outside this budget. ToolScript exact-message reads return complete canonical JSON within ToolScript data limits."
                      },
                      "contentFilter": {
                        "type": "string",
                        "description": "Keep retrieved items containing this text, ignoring case, and show the matching area when possible. Omit to read the complete selected context."
                      },
                      "includeRegex": {
                        "type": "string",
                        "description": "Keep retrieved items matching this regular expression, ignoring case."
                      },
                      "excludeRegex": {
                        "type": "string",
                        "description": "Exclude retrieved items matching this regular expression, ignoring case."
                      },
                      "preferBlocks": {
                        "type": "boolean",
                        "description": "Give context-block summaries a small ranking preference in semantic search."
                      },
                      "toolDetail": {
                        "type": "string",
                        "description": "names (default) shows compact tool activity; snippets adds short argument and result excerpts; full includes complete tool content within the preview budget.",
                        "enum": [
                          "names",
                          "snippets",
                          "full"
                        ]
                      },
                      "text_query": {
                        "type": "string",
                        "description": "Literal text to find in archived messages of one Session, ignoring case. Reads a bounded range and reports its extent and older continuation. Do not combine with target or vector_query. Items already in your active context are left out."
                      },
                      "beforeSeq": {
                        "type": "number",
                        "description": "Exclusive Archive message sequence for continuing a text_query into older messages. Omit to search from the newest messages."
                      }
                    },
                    "required": [],
                    "additionalProperties": false
                  },
                  "strict": false,
                  "defaultInject": true
                }
                """
            )!
            .AsObject();

    private const string Help =
        "Supported targets: overview, blocks, B#N or block#N, msg:B#N, msg#N or msg#A-B. Start with a visible block and drill down one layer at a time.";

    private sealed record Target(string Kind, long First = 0, long Last = 0);

    private static long Positive(string raw) =>
        long.TryParse(raw, out var value) && value is > 0 and <= 9007199254740991L
            ? value
            : throw new InvalidDataException("Target IDs must be positive safe integers. " + Help);

    private static Target Parse(JsonNode? value)
    {
        if (value is null)
            return new("overview");
        if (SessionWait.Text(value) is not string raw)
            throw new InvalidDataException("recall target must be a string selector. " + Help);
        var text = SessionGoal.Trim(raw);
        if (
            text.Length == 0
            || text.Equals("overview", StringComparison.OrdinalIgnoreCase)
            || text.Equals("help", StringComparison.OrdinalIgnoreCase)
        )
            return new("overview");
        if (text.Equals("blocks", StringComparison.OrdinalIgnoreCase))
            return new("blocks");
        var block = Regex.Match(
            text,
            @"^(?:(msg)\s*:\s*)?(?:b|block)#(\d+)$",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
        );
        if (block.Success)
            return new(
                block.Groups[1].Success ? "raw-block" : "block",
                Positive(block.Groups[2].Value)
            );
        var messages = Regex.Match(
            text,
            @"^msg#(\d+)(?:-(?:msg#|#)?(\d+))?$",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
        );
        if (messages.Success)
        {
            var first = Positive(messages.Groups[1].Value);
            var last = messages.Groups[2].Success ? Positive(messages.Groups[2].Value) : first;
            return new("messages", Math.Min(first, last), Math.Max(first, last));
        }
        throw new InvalidDataException($"Could not parse recall target `{text}`. " + Help);
    }

    private static long? TimeBound(JsonNode? value, string name)
    {
        if (value is null)
            return null;
        var text = SessionWait.Text(value);
        if (
            text is null
            || !DateTimeOffset.TryParse(
                text,
                CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal,
                out var parsed
            )
        )
            throw new InvalidDataException($"{name} must be an ISO-8601 timestamp.");
        return parsed.ToUniversalTime().ToUnixTimeMilliseconds();
    }

    private static JsonObject StructuredExact(
        string id,
        Target target,
        IReadOnlyList<ArchiveMessageRecord> records,
        ArchiveStats stats,
        string? coverage
    )
    {
        var result = new JsonObject
        {
            ["kind"] = "exact-archive-messages",
            ["sessionId"] = id,
            ["target"] = $"msg#{target.First}-{target.Last}",
            ["complete"] = true,
            ["truncated"] = false,
            ["fullAvailable"] = true,
            ["availableCount"] = records.Count,
            ["range"] = new JsonObject { ["startSeq"] = target.First, ["endSeq"] = target.Last },
            ["messages"] = new JsonArray(
                records
                    .Select(record =>
                    {
                        // Exact reads reach the model; audit evidence stays administrator-only and
                        // file captions are for the timeline.
                        var copy = record.Message.DeepClone();
                        InputSender.Strip(copy);
                        Foxwarm.ToolScript.FileCaptions.RemoveFromMessage(copy);
                        return (JsonNode?)copy;
                    })
                    .ToArray()
            ),
            ["availableRange"] = new JsonObject
            {
                ["firstSeq"] = stats.First,
                ["lastSeq"] = stats.Last,
                ["count"] = stats.Count,
            },
        };
        // One line per run of messages with the same covering blocks.
        if (coverage is not null)
            result["coverage"] = coverage;
        return result;
    }

    public static async Task<JsonObject> ExecuteAsync(
        SessionManager manager,
        SessionOwner source,
        JsonObject? args,
        CancellationToken cancellationToken = default,
        bool programmatic = false
    )
    {
        try
        {
            args ??= new JsonObject();
            var allowed = new[]
            {
                "sessionId",
                "agentName",
                "target",
                "vector_query",
                "text_query",
                "beforeSeq",
                "limit",
                "cursor",
                "startTime",
                "endTime",
                "scope",
                "preferBlocks",
                "previewLength",
                "contentFilter",
                "includeRegex",
                "excludeRegex",
                "toolDetail",
            };
            var unknown = args.Select(item => item.Key)
                .Where(key => !allowed.Contains(key, StringComparer.Ordinal))
                .ToArray();
            if (unknown.Length > 0)
                throw new InvalidDataException(
                    "Unsupported recall arguments: "
                        + string.Join(", ", unknown)
                        + ". Use an exact target, contentFilter and previewLength/toolDetail to inspect selected context. "
                        + Help
                );
            if (args["sessionId"] is not null && SessionWait.Text(args["sessionId"]) is null)
                throw new InvalidDataException("sessionId must be a string.");
            var literalMode = args.ContainsKey("text_query");
            if (literalMode && (args.ContainsKey("target") || args.ContainsKey("vector_query")))
                throw new InvalidDataException(
                    "text_query cannot be combined with target or vector_query."
                );
            if (!literalMode && args.ContainsKey("beforeSeq"))
                throw new InvalidDataException("beforeSeq requires text_query.");
            if (
                literalMode
                && (
                    SessionWait.Text(args["text_query"]) is not string textQuery
                    || ContextPreviewRenderer.NormalizeSearch(textQuery).Length == 0
                )
            )
                throw new InvalidDataException("text_query must be a nonempty literal string.");
            SessionManager.ValidateVectorScopeArguments(args);
            var id = SessionGoal.Trim(SessionWait.Text(args["sessionId"]) ?? source.Id);
            if (id.Length == 0)
                id = source.Id;
            await manager.AuthorizeToolAsync(
                source,
                new("recall", "builtin", "recall", args),
                null,
                cancellationToken
            );
            if (
                SessionWait.Text(args["vector_query"]) is { } semantic
                && SessionGoal.Trim(semantic).Length > 0
            )
            {
                var query = SessionGoal.Trim(semantic);
                var pageSize = Foxwarm.Vector.VectorRecall.Limit(args["limit"]);
                var scope = manager.ResolveVectorScope(source, args);
                var startTime = TimeBound(args["startTime"], "startTime");
                var endTime = TimeBound(args["endTime"], "endTime");
                if (startTime is not null && endTime is not null && startTime >= endTime)
                    throw new InvalidDataException("startTime must be earlier than endTime.");
                var options = scope.Options with { StartTime = startTime, EndTime = endTime };
                var semanticRenderer = new ContextPreviewRenderer(args, 1000);
                if (programmatic)
                {
                    var binding = new JsonObject
                    {
                        ["query"] = query,
                        ["owner"] = source.Id,
                        ["agent"] = source.Agent,
                        ["scope"] = scope.Scope,
                        ["sessionId"] = scope.SessionId,
                        ["startTime"] = startTime,
                        ["endTime"] = endTime,
                        ["limit"] = pageSize,
                    };
                    foreach (
                        var field in new[]
                        {
                            "contentFilter",
                            "includeRegex",
                            "excludeRegex",
                            "preferBlocks",
                            "toolDetail",
                        }
                    )
                        binding[field] = args[field]?.DeepClone();
                    var fingerprint = binding.ToJsonText();
                    RecallWindowStore.RecallWindow window;
                    Foxwarm.Vector.StructuredVectorRecall selected;
                    var offset = 0;
                    if (args["cursor"] is not null)
                    {
                        var cursor =
                            SessionWait.Text(args["cursor"])
                            ?? throw new InvalidDataException(
                                "cursor must be a nonempty opaque continuation cursor."
                            );
                        (window, offset) = source.RecallWindows.Read(cursor, fingerprint);
                        var page = window.Candidates.Skip(offset).Take(pageSize).ToArray();
                        selected = Foxwarm.Vector.VectorRecall.Reload(
                            manager.ArchiveReader,
                            page,
                            query,
                            pageSize,
                            options,
                            scope.SessionId,
                            args,
                            bounded: true,
                            sourceAllowed: id =>
                                manager.VectorCanonicalSourceAllowed(id, scope.Options),
                            filterSources: true,
                            strict: true,
                            // Labels only: the window already holds the rows selected
                            // outside the caller's active context.
                            zone: manager.Clock.Zone,
                            navigation: new RecallNavigation(
                                manager.ArchiveReader,
                                RecallActiveContext.For(source)
                            )
                        );
                        if (selected.Sources.Count != page.Length)
                            throw new InvalidDataException(
                                "A recalled source changed; start a new search."
                            );
                    }
                    else
                    {
                        selected = await Foxwarm.Vector.VectorRecall.SearchAsync(
                            manager.Vector,
                            manager.ArchiveReader,
                            query,
                            RecallWindowStore.SourceLimit,
                            options,
                            scope.Scope,
                            scope.SessionId,
                            args,
                            args["preferBlocks"]?.GetValue<bool>() == true,
                            bounded: true,
                            sourceAllowed: id =>
                                manager.VectorCanonicalSourceAllowed(id, scope.Options),
                            filterSources: true,
                            zone: manager.Clock.Zone,
                            navigation: new RecallNavigation(
                                manager.ArchiveReader,
                                RecallActiveContext.For(source)
                            )
                        );
                        window = source.RecallWindows.Add(
                            fingerprint,
                            selected.Candidates!,
                            selected.Sources,
                            selected.HitCount
                        );
                    }
                    var items = selected
                        .Sources.OfType<JsonObject>()
                        .Take(pageSize)
                        .Select(item => (JsonNode?)item.DeepClone())
                        .ToArray();
                    for (var index = 0; index < items.Length; index++)
                        items[index]!["rank"] = offset + index + 1;
                    var windowComplete = offset + items.Length >= window.Candidates.Count;
                    var response = new JsonObject
                    {
                        ["kind"] = "semantic-archive-recall",
                        ["query"] = query,
                        ["scope"] = scope.Scope,
                        ["sessionId"] = scope.SessionId,
                        ["dateRange"] = new JsonObject
                        {
                            ["startTime"] = startTime,
                            ["endTime"] = endTime,
                            ["timezone"] = "UTC",
                            ["interval"] = "[startTime,endTime)",
                        },
                        ["pageSize"] = pageSize,
                        ["items"] = new JsonArray(items),
                        ["totalRanked"] = window.TotalRanked,
                        ["availableCount"] = window.Candidates.Count,
                        ["windowComplete"] = windowComplete,
                        ["complete"] = false,
                        ["fullAvailable"] = false,
                        ["bounded"] = true,
                    };
                    if (args["cursor"] is null)
                        response["omittedActive"] = selected.OmittedActive;
                    if (!windowComplete)
                        response["nextCursor"] = RecallWindowStore.Cursor(
                            window,
                            offset + items.Length
                        );
                    return response;
                }
                if (args["cursor"] is not null)
                    throw new InvalidDataException("cursor requires programmatic recall.");
                var result = await Foxwarm.Vector.VectorRecall.SearchAsync(
                    manager.Vector,
                    manager.ArchiveReader,
                    query,
                    pageSize,
                    options,
                    scope.Scope,
                    scope.SessionId,
                    args,
                    args["preferBlocks"]?.GetValue<bool>() == true,
                    sourceAllowed: id => manager.VectorCanonicalSourceAllowed(id, scope.Options),
                    zone: manager.Clock.Zone,
                    navigation: new RecallNavigation(
                        manager.ArchiveReader,
                        RecallActiveContext.For(source)
                    )
                );
                var omitted = RecallNavigation.Notice(result.OmittedActive);
                return Output(
                    semanticRenderer.RenderItems(
                        result.Items,
                        "",
                        matched =>
                            $"Recall {result.SearchLabel} for `{query}` ({scope.Scope}; source archive ranges loaded before preview) - showing {matched} unique source group(s) from {result.HitCount} ranked source group(s).",
                        omitted is null
                            ? "No archived source messages or blocks found for this vector_query."
                            : "No archived source messages or blocks outside your active context found for this vector_query.",
                        omitted is null ? result.Notices : [omitted, .. result.Notices],
                        maxItems: pageSize
                    )
                );
            }
            if (literalMode)
            {
                // Catalog identity and read-only Archive access do not hydrate a
                // target owner. Retained/deleted exact-target expansion stays separate.
                var existing = manager.AuthorizationTarget(id);
                if (existing is null)
                    return Output($"Session `{id}` not found.");
                await manager.AuthorizeToolAsync(
                    source,
                    new("recall", "builtin", "recall", args),
                    null,
                    cancellationToken
                );
                var archive = manager.ArchiveReader(existing.Id);
                if (archive.CanonicalSessionId != existing.Id)
                    throw new InvalidOperationException(
                        "Archive identity changed; retry the lookup."
                    );
                var result = Literal(
                    archive,
                    existing.Id,
                    args,
                    RecallActiveContext.For(source),
                    cancellationToken
                );
                await manager.AuthorizeToolAsync(
                    source,
                    new("recall", "builtin", "recall", args),
                    null,
                    cancellationToken
                );
                var current = manager.AuthorizationTarget(id);
                if (
                    current?.Id != existing.Id
                    || current.Agent != existing.Agent
                    || archive.CanonicalSessionId != existing.Id
                )
                    throw new InvalidOperationException(
                        "Archive identity changed; retry the lookup."
                    );
                return result;
            }
            var owner = await manager.GetExistingAsync(id, cancellationToken);
            if (owner is null)
                return Output($"Session `{id}` not found.");
            await manager.AuthorizeToolAsync(
                source,
                new("recall", "builtin", "recall", args),
                null,
                cancellationToken,
                owner
            );
            var target = Parse(args["target"]);
            var renderer = new ContextPreviewRenderer(args, 1000);
            var zone = manager.Clock.Hosted ? manager.Clock.Zone : null;
            var reader = new ArchiveContextReader(owner.Archive, zone);
            string Advice(params string[] targets) =>
                "Drill down: "
                + string.Join(
                    "; ",
                    targets.Select(item =>
                        CtlCommandText.For(
                            "recall",
                            new JsonObject { ["sessionId"] = id, ["target"] = item }
                        )
                    )
                );
            if (target.Kind == "overview")
            {
                var stats = reader.Stats();
                var topology = reader.Topology();
                var frontier = reader.Frontier(topology);
                var levels = string.Join(
                    ", ",
                    topology
                        .GroupBy(row => row.Level)
                        .OrderBy(group => group.Key)
                        .Select(group =>
                            $"L{group.Key}: {group.Count()} (latest B#{group.Max(row => row.Id)})"
                        )
                );
                var range =
                    stats.Count == 0
                        ? "none"
                        : $"msg#{stats.First}-{stats.Last} ({stats.Count} messages)";
                var blocks =
                    topology.Count == 0
                        ? "none"
                        : $"B#{topology.Min(row => row.Id)}-B#{topology.Max(row => row.Id)} ({topology.Count} total; frontier: {frontier.Count}; {levels})";
                return Output(
                    ContextPreviewRenderer.Clip(
                        $"Recall overview for session `{id}`.\n\nAvailable message log: {range}.\nCTX-BLOCK archive: {blocks}.\n\n{Help}\n"
                            + Advice(
                                frontier.Count > 0 ? ["blocks", $"B#{frontier[0].Id}"] : ["blocks"]
                            ),
                        renderer.Budget
                    )
                );
            }
            if (target.Kind == "blocks")
            {
                var index = new ArchiveTopologyIndex(reader.Topology());
                var frontier = index.Frontier;
                var items = reader
                    .Blocks(frontier.Select(row => row.Id).ToArray())
                    .Select(frontierBlock =>
                        ArchiveCoverage.ListItem(
                            ArchiveContextReader.HydrateBlock(owner.Archive, frontierBlock),
                            index.Interleaved(
                                index.Row(frontierBlock.Id)
                                    ?? ArchiveCoverage.Topology(frontierBlock)
                            ),
                            zone: zone
                        )
                    )
                    .ToArray();
                return Output(
                    BlockListRenderer(args, items.Length)
                        .RenderItems(
                            items,
                            $"Current CTX-BLOCK frontier for session `{id}`, sorted by message range.",
                            matched => $"{matched} of {frontier.Count} top-level blocks:",
                            "No current CTX-BLOCK frontier blocks matched this lookup.",
                            [Advice("overview")]
                        )
                );
            }
            ArchiveBlockRecord? block = null;
            if (target.Kind is "block" or "raw-block")
            {
                block = reader.Block(target.First);
                if (block is null)
                    return Output(
                        ContextPreviewRenderer.Clip(
                            $"No CTX-BLOCK B#{target.First} found in session `{id}`.\n"
                                + Advice("overview", "blocks"),
                            renderer.Budget
                        )
                    );
                await manager.RecallTargets.BlockAsync(
                    source.Id,
                    id,
                    target.Kind == "raw-block" ? "msg:B#" : "B#",
                    block,
                    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                );
                if (target.Kind == "raw-block")
                    target = new("messages", block.RawStartSeq, block.RawEndSeq);
            }
            // The caller's active context maps through its own lineage caps, so reading a
            // parent names the inherited rows the caller still has in context.
            var coverage = new ArchiveCoverage(owner.Archive, RecallActiveContext.For(source));
            if (target.Kind == "block" && block is not null)
            {
                var index = new ArchiveTopologyIndex(reader.Topology());
                IReadOnlyList<ArchiveBlockTopology> Interleaved(ArchiveBlockRecord value) =>
                    index.Interleaved(index.Row(value.Id) ?? ArchiveCoverage.Topology(value));
                var own = ArchiveContextReader.HydrateBlock(owner.Archive, block);
                // The block's own summary is always complete; the preview budget covers its children.
                var lead =
                    ArchiveCoverage.ListItem(own, Interleaved(own), zone: zone).Heading.TrimEnd(':')
                    + (own.FrictionScore is int score ? $" frictionScore={score}" : "")
                    + (block.SessionId != id ? $" (inherited from `{block.SessionId}`)" : "")
                    + $" in session `{id}`.\n"
                    + coverage.Placement(block)
                    + "\n\n"
                    + block.Summary
                    + "\n\n";
                if (block.SourceKind == "block")
                {
                    var children = reader.Children(block);
                    var items = children
                        .Select(child =>
                            ArchiveCoverage.ListItem(
                                ArchiveContextReader.HydrateBlock(owner.Archive, child),
                                Interleaved(child),
                                zone: zone
                            )
                        )
                        .ToArray();
                    return Output(
                        lead
                            + BlockListRenderer(args, items.Length)
                                .RenderItems(
                                    items,
                                    "",
                                    _ => $"{children.Count} child blocks, source order:",
                                    "No child blocks matched the requested filters.",
                                    [Advice($"msg:B#{block.Id}")]
                                )
                    );
                }
                var messages = reader.Messages(block.SourceStart, block.SourceEnd);
                return Output(
                    lead
                        + renderer.RenderItems(
                            messages.Select(record => renderer.ArchivedMessage(record, id)).ToArray(),
                            "",
                            matched =>
                                $"Showing {matched} of {messages.Count} messages in its raw span:",
                            "No source messages matched the requested filters.",
                            [Advice($"msg:B#{block.Id}")]
                        )
                );
            }
            if (block is null)
                await manager.RecallTargets.MessagesAsync(
                    source.Id,
                    id,
                    target.First,
                    target.Last,
                    DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
                );
            var records = reader.Messages(target.First, target.Last);
            var available = reader.Stats();
            var labels = coverage.MessageLabels(records);
            if (programmatic)
                return StructuredExact(
                    id,
                    target,
                    records,
                    available,
                    coverage.Summary(records, labels)?.Full
                );
            var header =
                $"Archived messages for session `{id}` at msg#{target.First}-{target.Last}.";
            if (block is not null)
                header =
                    $"Raw span of CTX-BLOCK B#{block.Id}; other blocks' messages can interleave. "
                    + header;
            return Output(
                renderer.RenderItems(
                    records
                        .Select(record =>
                            renderer.ArchivedMessage(record, id) with
                            {
                                Section = labels.GetValueOrDefault(record.Seq)?.Full,
                                CompactSection = labels.GetValueOrDefault(record.Seq)?.Compact,
                            }
                        )
                        .ToArray(),
                    header,
                    matched => $"Showing {matched} of {records.Count} selected messages.",
                    $"No archived messages matched this lookup. Available message log: {(available.Count == 0 ? "none" : $"msg#{available.First}-{available.Last}")}.",
                    [Advice("overview")]
                )
            );
        }
        catch (Foxwarm.Vector.VectorUnavailableException error)
        {
            var result = ToolFailure.Result(error.Message, error.Code);
            if (error.Retryable)
                result["retryable"] = true;
            return result;
        }
        catch (Exception error)
            when (error
                    is InvalidDataException
                        or IOException
                        or ArgumentException
                        or InvalidOperationException
            )
        {
            return ToolFailure.Result(error.Message);
        }
    }

    private static JsonObject Literal(
        IArchiveSession archive,
        string id,
        JsonObject args,
        RecallActiveContext? active,
        CancellationToken token
    )
    {
        var query = ContextPreviewRenderer.NormalizeSearch(SessionWait.Text(args["text_query"])!);
        var limit = Foxwarm.Vector.VectorRecall.Limit(args["limit"]);
        long? before = null;
        if (args.ContainsKey("beforeSeq"))
        {
            if (
                SessionWait.Number(args["beforeSeq"]) is not { } number
                || !double.IsFinite(number)
                || number != Math.Truncate(number)
                || number < 1
                || number > 9007199254740991L
            )
                throw new InvalidDataException("beforeSeq must be a positive safe integer.");
            before = (long)number;
        }
        var options = (JsonObject)args.DeepClone();
        // Reuse the existing match-centered preview, without changing the user's
        // separate page filters or the semantic retrieval/ranking path.
        if (!options.ContainsKey("contentFilter"))
            options["contentFilter"] = query;
        var renderer = new ContextPreviewRenderer(options, 1000);
        // 100 examined messages outside the caller's active context bound decoding and
        // matching; active rows are skipped without counting, within a fixed page cap.
        // Stop examination at the hit limit so older hits are reachable next time.
        var hits = new List<(PreviewItem Item, ArchiveMessageRecord Record)>();
        long? newest = null;
        long? oldest = null;
        var scanned = 0;
        var skipped = 0;
        var omitted = 0;
        long? upper = before - 1;
        for (var page = 0; page < LiteralPageLimit && scanned < 100 && hits.Count < limit; page++)
        {
            var candidates = archive.ReadEffectiveMessagesPage(null, upper, 100, descending: true);
            if (candidates.Count == 0)
                break;
            foreach (var record in candidates)
            {
                token.ThrowIfCancellationRequested();
                newest ??= record.Seq;
                oldest = record.Seq;
                upper = record.Seq - 1;
                var inContext = active?.HasMessage(record) == true;
                if (inContext)
                    skipped++;
                else
                    scanned++;
                var item = renderer.ArchivedMessage(record, id);
                if (
                    ContextPreviewRenderer
                        .NormalizeSearch(item.Search)
                        .Contains(query, StringComparison.OrdinalIgnoreCase)
                )
                {
                    // Only an active hit the result filters would keep counts as left out.
                    if (!inContext)
                        hits.Add((item, record));
                    else if (renderer.Passes(item.Search.Length == 0 ? item.Body : item.Search))
                        omitted++;
                }
                if (hits.Count == limit || scanned == 100)
                    break;
            }
            if (active is null)
                break;
        }
        var labels = new ArchiveCoverage(archive, active).MessageLabels(
            hits.Select(hit => hit.Record).ToArray()
        );
        var remaining =
            oldest is { } last && archive.ReadEffectiveMessagesPage(null, last - 1, 1).Count > 0;
        var next = (JsonObject)args.DeepClone();
        next["sessionId"] = id;
        next["beforeSeq"] = oldest;
        var continuation = remaining
            ? "Older literal search: " + CtlCommandText.For("recall", next)
            : "No older messages remain in this Session's accessible Archive range.";
        var extent =
            scanned + skipped == 0
                ? "No messages examined in the requested range."
                : $"Examined {scanned} archived messages at seq #{oldest}–#{newest} (newest first"
                    + (skipped > 0 ? $"; skipped {skipped} in your active context" : "")
                    + ").";
        var notices = new List<string>();
        if (RecallNavigation.Notice(omitted) is { } notice)
            notices.Add(notice);
        notices.Add(continuation);
        return Output(
            renderer.RenderItems(
                hits.Select(hit =>
                        hit.Item with
                        {
                            Section = labels.GetValueOrDefault(hit.Record.Seq)?.Full,
                            CompactSection = labels.GetValueOrDefault(hit.Record.Seq)?.Compact,
                        }
                    )
                    .ToArray(),
                $"Literal Archive lookup in Session `{id}`. {extent}",
                matched =>
                    $"{matched} matching source record(s) from {hits.Count} literal hit(s) in this bounded range.",
                hits.Count == 0
                    ? omitted > 0
                        ? "No literal matches outside your active context in the examined range."
                        : "No literal matches in the examined range."
                    : "Literal hits were excluded by the result filters.",
                notices
            )
        );
    }

    private static JsonObject Output(string text) => new() { ["output"] = text };

    // Bounds the pages a literal search reads while skipping the caller's active rows.
    private const int LiteralPageLimit = 20;

    // A block list's default budget shows each block's ID, level, spans and the start
    // of its summary, so navigation needs no larger previewLength at each step.
    private static ContextPreviewRenderer BlockListRenderer(JsonObject args, int count) =>
        new(args, Math.Clamp(count * 320 + 400, 1000, 20000));
}
