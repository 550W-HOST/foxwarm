using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

/// <summary>
/// How one review or fact-promotion run went, read from the request journal: nothing else keeps
/// it. A run is the only one of its Session and purpose while it runs, so Session, purpose and
/// the run's own time range name its requests, for old runs as for new ones. A request sequence
/// that starts over with another instruction is the next batch.
/// </summary>
internal sealed partial class ReviewProcess(ILlmJournalStore journal, Func<long> clock)
{
    internal const string Recorded = "recorded";
    internal const string NotKept = "not-kept";
    internal const string None = "none";

    // One page of a batch's conversation, and one page of an instruction part.
    internal const int PageCharacters = 100_000;
    internal const int TextCharacters = 40_000;
    internal const int ToolTextCharacters = 20_000;

    private static readonly JsonSerializerOptions Indented = new(JsonData.Options)
    {
        WriteIndented = true,
    };

    private sealed record Batch(List<LlmJournalRequestRow> Requests)
    {
        /// <summary>The instruction's position: everything before it is the Session's own history.</summary>
        internal int Instruction => Requests[0].MessageCount - 1;
    }

    private Task<T> Read<T>(
        ReviewRun run,
        T absent,
        Func<
            ILlmJournalRows,
            IReadOnlyList<LlmJournalRequestRow>,
            IReadOnlyList<LlmJournalUsageRow>,
            T
        > body,
        CancellationToken token
    ) =>
        run.SessionId is not { } session
            ? Task.FromResult(absent)
            : journal.ReadRangeAsync(
                new(
                    session,
                    run.Kind == "facts" ? "review-facts" : "review",
                    run.StartedAt,
                    run.FinishedAt ?? clock()
                ),
                body,
                token
            );

    internal Task<JsonObject> OverviewAsync(ReviewRun run, CancellationToken token) =>
        Read(
            run,
            new JsonObject { ["state"] = None },
            (rows, requests, usage) =>
            {
                var batches = Batches(rows, requests);
                var costs = usage.Where(row => row.Cost is not null).ToArray();
                // Every model that was asked, in order; usage names only those that answered.
                var models = requests
                    .SelectMany(request => rows.Starts(request.RequestId))
                    .Select(start => start.ConcreteModelId)
                    .Concat(usage.Select(row => row.ModelKey))
                    .Distinct()
                    .ToArray();
                return new JsonObject
                {
                    // Failed requests leave no usage, so nothing found doesn't mean nothing sent.
                    ["state"] = batches.Count > 0 ? Recorded : NotKept,
                    ["requests"] = Math.Max(
                        requests.Count,
                        usage.Select(row => row.RequestId).Distinct().Count()
                    ),
                    ["cost"] = costs.Length == 0 ? null : costs.Sum(row => row.Cost!.Value),
                    ["models"] = new JsonArray(models.Select(model => (JsonNode?)model).ToArray()),
                    ["batches"] = new JsonArray(
                        batches.Select(batch => (JsonNode?)Summary(batch, usage)).ToArray()
                    ),
                };
            },
            token
        );

    private static JsonObject Summary(Batch batch, IReadOnlyList<LlmJournalUsageRow> usage)
    {
        var ids = batch.Requests.Select(request => request.RequestId).ToHashSet();
        var completed = usage.Where(row => ids.Contains(row.RequestId)).ToArray();
        return new JsonObject
        {
            ["requests"] = batch.Requests.Count,
            ["startedAt"] = batch.Requests[0].CreatedAt,
            ["updatedAt"] = Math.Max(
                batch.Requests[^1].CreatedAt,
                completed.Length == 0 ? 0 : completed.Max(row => row.CompletedAt)
            ),
        };
    }

    /// <summary>
    /// A page of one batch's conversation from entry <paramref name="after"/> on, or null when the
    /// run has no such batch. The first page also describes the instruction's parts.
    /// </summary>
    internal Task<JsonObject?> BatchAsync(
        ReviewRun run,
        int index,
        int after,
        CancellationToken token
    ) =>
        Read<JsonObject?>(
            run,
            null,
            (rows, requests, _) =>
            {
                if (Batches(rows, requests).ElementAtOrDefault(index) is not { } batch)
                    return null;
                try
                {
                    var last = batch.Requests[^1].RequestId == requests[^1].RequestId;
                    var running = run.Status == "running" && last;
                    var instruction = Instruction(rows, batch);
                    var entries = Entries(rows, batch, instruction, running);
                    var page = new JsonArray();
                    var used = 0;
                    var next = Math.Clamp(after, 0, entries.Count);
                    for (
                        ;
                        next < entries.Count && (page.Count == 0 || used < PageCharacters);
                        next++
                    )
                    {
                        used += entries[next].ToJsonString().Length;
                        page.Add(entries[next]);
                    }
                    var result = new JsonObject
                    {
                        ["entries"] = page,
                        ["next"] = next,
                        ["more"] = next < entries.Count,
                        ["running"] = running,
                    };
                    if (after == 0)
                    {
                        result["history"] = batch.Instruction;
                        result["parts"] = Parts(rows, batch, run.Kind, instruction);
                    }
                    return result;
                }
                catch (InvalidDataException)
                {
                    return new JsonObject { ["unreadable"] = true };
                }
            },
            token
        );

    /// <summary>A page of one instruction part, the system prompt or the tool declarations.</summary>
    internal Task<JsonObject?> TextAsync(
        ReviewRun run,
        int index,
        string part,
        int offset,
        CancellationToken token
    ) =>
        Read<JsonObject?>(
            run,
            null,
            (rows, requests, _) =>
            {
                if (Batches(rows, requests).ElementAtOrDefault(index) is not { } batch)
                    return null;
                var text = part switch
                {
                    "system" => SystemPrompt(rows, batch),
                    "tools" => Tools(rows, batch).Text,
                    _ => Sections(run.Kind, Instruction(rows, batch))
                        .Where(section => section.Id == part)
                        .Select(section => section.Text)
                        .FirstOrDefault(),
                };
                if (text is null)
                    return null;
                var start = Math.Clamp(offset, 0, text.Length);
                var end = Math.Min(text.Length, start + TextCharacters);
                if (end < text.Length && char.IsHighSurrogate(text[end - 1]))
                    end--;
                return new JsonObject
                {
                    ["text"] = text[start..end],
                    ["next"] = end < text.Length ? end : null,
                };
            },
            token
        );

    // A retried first request repeats its instruction; the next batch has another one. Requests
    // whose batch lost its beginning to retention can't be told apart from history and are left out.
    private static List<Batch> Batches(
        ILlmJournalRows rows,
        IReadOnlyList<LlmJournalRequestRow> requests
    )
    {
        var result = new List<Batch>();
        string? instruction = null;
        foreach (var request in requests)
        {
            if (request.Iteration == 0)
            {
                string? sent;
                try
                {
                    sent = LlmJournalReconstruction.ReconstructIds(rows, request.RequestId)[^1];
                }
                catch (Exception error)
                    when (error is InvalidDataException or ArgumentOutOfRangeException)
                {
                    sent = null;
                }
                if (result.Count == 0 || sent is null || sent != instruction)
                    result.Add(new([]));
                instruction = sent;
            }
            if (result.Count > 0)
                result[^1].Requests.Add(request);
        }
        return result;
    }

    private static JsonNode? Payload(ILlmJournalRows rows, string id, string kind) =>
        LlmRequestJournalStore.Codec.Parse(LlmJournalReconstruction.ReadObject(rows, id, kind));

    private static LlmJournalHeader Header(ILlmJournalRows rows, Batch batch) =>
        rows.Header(batch.Requests[0].RequestId)
        ?? throw new InvalidDataException("Missing journal request.");

    private static string Instruction(ILlmJournalRows rows, Batch batch) =>
        Payload(
            rows,
            LlmJournalReconstruction.ReconstructIds(rows, batch.Requests[0].RequestId)[^1],
            "message"
        )
            is JsonObject message
            ? string.Concat(
                (message["parts"] as JsonArray ?? [])
                    .OfType<JsonObject>()
                    .Select(part =>
                        SessionWait.Text(part["system"]) ?? SessionWait.Text(part["text"])
                    )
            )
            : "";

    // The prompt of the attempt that gave the batch's last answer, or of its last attempt: another
    // model can get other instructions than the request was first prepared with.
    private static string SystemPrompt(ILlmJournalRows rows, Batch batch)
    {
        string? prompt = null;
        foreach (var request in Enumerable.Reverse(batch.Requests))
        {
            var starts = rows.Starts(request.RequestId);
            if (starts.Count == 0)
                continue;
            var answered = rows.Outcomes(request.RequestId)
                .Where(item => item.Outcome == "success")
                .Select(item => item.Attempt)
                .ToHashSet();
            var start = starts.LastOrDefault(item => answered.Contains(item.Attempt));
            var id =
                (start ?? starts[^1]).PromptObjectId
                ?? rows.Header(request.RequestId)?.PromptObjectId;
            prompt ??= id;
            if (start is null)
                continue;
            prompt = id;
            break;
        }
        return SessionWait.Text(
                Payload(rows, prompt ?? Header(rows, batch).PromptObjectId, "prompt")
            ) ?? "";
    }

    private static (int Count, string Text) Tools(ILlmJournalRows rows, Batch batch)
    {
        var tools =
            Payload(rows, Header(rows, batch).ToolSchemaObjectId, "tool-schema") as JsonArray ?? [];
        var text = new StringBuilder();
        foreach (var tool in tools.OfType<JsonObject>())
        {
            var body = tool["function"] as JsonObject ?? tool;
            text.Append(SessionWait.Text(body["name"]) ?? SessionWait.Text(body["type"]))
                .Append('\n');
            if (SessionWait.Text(body["description"]) is { Length: > 0 } description)
                text.Append(description).Append('\n');
            if ((body["parameters"] ?? body["input_schema"]) is { } schema)
                text.Append(schema.ToJsonString(Indented)).Append('\n');
            text.Append('\n');
        }
        return (tools.Count, text.ToString().TrimEnd());
    }

    private static JsonArray Parts(
        ILlmJournalRows rows,
        Batch batch,
        string kind,
        string instruction
    )
    {
        var result = new JsonArray();
        foreach (var section in Sections(kind, instruction))
            result.Add(
                new JsonObject { ["id"] = section.Id, ["characters"] = section.Text.Length }
            );
        result.Add(
            new JsonObject { ["id"] = "system", ["characters"] = SystemPrompt(rows, batch).Length }
        );
        var tools = Tools(rows, batch);
        result.Add(
            new JsonObject
            {
                ["id"] = "tools",
                ["characters"] = tools.Text.Length,
                ["count"] = tools.Count,
            }
        );
        return result;
    }

    /// <summary>
    /// The instruction cut at the lines that open its parts. Proposals and facts are one line
    /// each, so their headings are looked for from the end: quoted memory can't move them.
    /// </summary>
    internal static IReadOnlyList<(string Id, string Text)> Sections(string kind, string text)
    {
        static int Before(string text, string heading, int end) =>
            end <= 0 ? -1 : text.LastIndexOf("\n" + heading, end - 1, StringComparison.Ordinal);
        var cuts = new List<(string Id, int Start)> { ("task", 0) };
        var answer = Before(text, ReviewPrompts.AnswerStart, text.Length);
        var end = answer < 0 ? text.Length : answer;
        var facts = kind == "facts" ? Before(text, ReviewPrompts.FactsStart, end) : -1;
        var proposals = Before(text, ReviewPrompts.ProposalsStart, facts < 0 ? end : facts);
        var agents =
            kind == "facts"
                ? text.IndexOf("\n" + ReviewPrompts.AgentsStart, StringComparison.Ordinal)
                : -1;
        if (agents >= 0 && (proposals < 0 || agents < proposals))
            cuts.Add(("agents", agents + 1));
        if (proposals >= 0)
            cuts.Add(("proposals", proposals + 1));
        if (facts >= 0)
            cuts.Add(("facts", facts + 1));
        if (answer >= 0)
            cuts.Add(("answer", answer + 1));
        return cuts.Select(
                (cut, index) =>
                    (
                        cut.Id,
                        text[
                            cut.Start..(
                                index + 1 < cuts.Count ? cuts[index + 1].Start : text.Length
                            )
                        ]
                            .Trim()
                    )
            )
            .Where(section => section.Item2.Length > 0)
            .ToArray();
    }

    // In order: what each request added, then what came of it. While the run continues, entries
    // are only ever added at the end.
    private static List<JsonObject> Entries(
        ILlmJournalRows rows,
        Batch batch,
        string instruction,
        bool running
    )
    {
        var entries = new List<JsonObject>();
        var seen = batch.Instruction + 1;
        var answered = false;
        for (var index = 0; index < batch.Requests.Count; index++)
        {
            var request = batch.Requests[index];
            var ids = LlmJournalReconstruction.ReconstructIds(rows, request.RequestId);
            for (; seen < ids.Count; seen++)
            {
                if (Payload(rows, ids[seen], "message") is not JsonObject message)
                    continue;
                if (SessionWait.Text(message["role"]) == "model")
                {
                    // The response itself is richer than its copy in the next request.
                    if (answered)
                        continue;
                    if (entries.Count > 0 && SessionWait.Text(entries[^1]["type"]) == "missing")
                        entries.RemoveAt(entries.Count - 1);
                }
                entries.Add(ContextEntry(message, request, seen));
            }
            answered = false;
            var settled = false;
            foreach (var start in rows.Starts(request.RequestId))
            {
                var result = rows.LatestResult(request.RequestId, start.Attempt);
                settled = result is not null;
                if (result is null)
                    continue;
                if (result.Outcome == "success")
                {
                    answered = true;
                    Response(entries, instruction, request, start, result);
                }
                else
                    entries.Add(
                        new JsonObject
                        {
                            ["type"] = "failure",
                            ["cancelled"] = result.Outcome == "abort",
                            ["model"] = start.ConcreteModelId,
                            ["at"] = result.CompletedAt,
                            ["message"] = result.ErrorJson is { } error
                                ? SessionWait.Text(
                                    LlmRequestJournalStore.Codec.Parse(error)?["message"]
                                )
                                : null,
                        }
                    );
            }
            // The newest request of a running run is still being answered.
            if (!settled && !(running && index == batch.Requests.Count - 1))
                entries.Add(new JsonObject { ["type"] = "missing", ["at"] = request.CreatedAt });
        }
        return entries;
    }

    private static JsonObject ContextEntry(
        JsonObject message,
        LlmJournalRequestRow request,
        int position
    )
    {
        var meta = message["__meta"] as JsonObject;
        if (meta is null)
            message["__meta"] = meta = [];
        meta["timestamp"] ??= request.CreatedAt;
        meta["id"] = $"{request.RequestId}:{position}";
        var clipped = 0L;
        foreach (var part in (message["parts"] as JsonArray ?? []).OfType<JsonObject>())
            if (part["functionResponse"] is JsonObject response)
                clipped += Clip(response);
        WebUiMessageTransport.ProjectMessage(message);
        var entry = new JsonObject { ["type"] = "message", ["message"] = message };
        if (clipped > 0)
            entry["clipped"] = clipped;
        return entry;
    }

    // Tool output beyond what one card needs; returns the characters left out.
    private static long Clip(JsonNode? node)
    {
        var total = 0L;
        if (node is JsonObject value)
            foreach (var (key, child) in value.ToArray())
            {
                if (Clipped(child) is { } text)
                    value[key] = text;
                total += LeftOut(child) + Clip(child);
            }
        else if (node is JsonArray items)
            for (var index = 0; index < items.Count; index++)
            {
                var child = items[index];
                if (Clipped(child) is { } text)
                    items[index] = text;
                total += LeftOut(child) + Clip(child);
            }
        return total;
    }

    private static long LeftOut(JsonNode? node) =>
        Math.Max(0, (SessionWait.Text(node)?.Length ?? 0) - ToolTextCharacters);

    private static string? Clipped(JsonNode? node) =>
        SessionWait.Text(node) is { Length: > ToolTextCharacters } text
            ? text[..ToolTextCharacters] + "…"
            : null;

    private static void Response(
        List<JsonObject> entries,
        string instruction,
        LlmJournalRequestRow request,
        LlmJournalStartRow start,
        LlmJournalResultRow row
    )
    {
        var result = LlmRequestJournalStore.Codec.Parse(row.ResultJson ?? "{}") as JsonObject ?? [];
        var parts =
            (result["allParts"] as JsonArray)?.OfType<JsonObject>().ToList()
            ?? [new JsonObject { ["text"] = result["text"]?.DeepClone() }];
        var final = parts.All(part => part["functionCall"] is null);
        var texts = final ? parts.Where(part => part.ContainsKey("text")).ToArray() : [];
        var message = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                parts.Except(texts).Select(part => (JsonNode?)part.DeepClone()).ToArray()
            ),
            ["__meta"] = new JsonObject
            {
                ["timestamp"] = row.CompletedAt,
                ["modelId"] = result["modelId"]?.DeepClone() ?? start.ConcreteModelId,
                ["usage"] = result["usage"]?.DeepClone(),
                ["llmRequestId"] = $"{request.RequestId}:{start.Attempt}",
                ["llmRequestTiming"] = new JsonObject
                {
                    ["startedAt"] = start.StartedAt,
                    ["completedAt"] = row.CompletedAt,
                    ["durationMs"] = Math.Max(0, row.CompletedAt - start.StartedAt),
                },
            },
        };
        WebUiMessageTransport.ProjectMessage(message);
        if (message["parts"]!.AsArray().Count > 0)
            entries.Add(new JsonObject { ["type"] = "message", ["message"] = message });
        if (!final)
            return;
        var text = string.Concat(texts.Select(part => SessionWait.Text(part["text"]))).Trim();
        entries.Add(
            new JsonObject
            {
                ["type"] = "answer",
                ["at"] = row.CompletedAt,
                ["text"] = text,
                ["answer"] = ProposalValidator.ExtractJson(text, out _),
                ["facts"] = CitedFacts(instruction, text),
            }
        );
    }

    [GeneratedRegex(@"^- fact:(\S+) \[[^\]\n]*\] \([^\n]*?\): (.*)$", RegexOptions.Multiline)]
    private static partial Regex FactLine();

    // The wording of the facts an answer names, from the list it was given.
    private static JsonObject CitedFacts(string instruction, string answer)
    {
        var result = new JsonObject();
        foreach (Match match in FactLine().Matches(instruction))
            if (answer.Contains(match.Groups[1].Value, StringComparison.Ordinal))
                result[match.Groups[1].Value] = match.Groups[2].Value.TrimEnd();
        return result;
    }
}
