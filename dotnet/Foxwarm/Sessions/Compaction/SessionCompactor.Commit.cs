using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed class CompactionSnapshotIncompatibleException(string message)
    : InvalidOperationException(message);

internal sealed partial class SessionCompactor
{
    // Replace the planned range, then carry forward the source's committed tail. Prewarm
    // and commit each take their own snapshot, so commit can include later appends.
    private (
        List<HistoryMessage> History,
        List<ArchiveBlockRecord> Blocks
    ) ReplaceSnapshot(
        SessionSnapshot original,
        IReadOnlyList<HistoryMessage> source,
        CompactCandidates candidates,
        CompactPlan plan,
        long nextBlockId,
        long now,
        TimeZoneInfo zone
    )
    {
        var operations = new List<(CompactOperation Operation, ArchiveBlockRecord Record)>();
        foreach (var op in plan.Operations)
        {
            var sourceIds =
                op.Kind == "block"
                    ? new JsonArray(
                        candidates
                            .Items.Skip(op.CandidateStart)
                            .Take(op.CandidateEnd - op.CandidateStart + 1)
                            .Where(item => item.Kind == "block")
                            .Select(item => (JsonNode?)JsonValue.Create(item.Start))
                            .ToArray()
                    )
                    : null;
            var summary = FormatSummary(op.Summary, op.MemoryFacts);
            var record = new ArchiveBlockRecord(
                original.Id,
                hosted.Agent,
                nextBlockId++,
                op.Level,
                op.Kind,
                op.First.Start,
                op.Last.End,
                sourceIds,
                op.RawStart,
                op.RawEnd,
                op.First.StartTimestamp,
                op.Last.EndTimestamp,
                summary,
                op.MemoryFacts is null ? null : (JsonArray)op.MemoryFacts.DeepClone(),
                now,
                op.FrictionScore
            );
            operations.Add((op, record));
        }
        // Preserved raw rows retire when a regular compaction merges the block that kept them;
        // they remain in the Archive.
        var retired = candidates.InContext
            ? new HashSet<long>()
            : plan
                .Operations.Where(op => op.Kind == "block")
                .SelectMany(op =>
                    candidates
                        .Items.Skip(op.CandidateStart)
                        .Take(op.CandidateEnd - op.CandidateStart + 1)
                        .Where(item => item.Kind == "block")
                        .Select(item => item.Start)
                )
                .ToHashSet();
        var history = new List<HistoryMessage>();
        var cursor = 0;
        foreach (var (op, record) in operations)
        {
            AppendRetained(
                original.History.Skip(cursor).Take(op.HistoryStart - cursor),
                plan.Remove,
                retired,
                history,
                candidates.InContext
            );
            history.Add(HistoryMessage.FromJson(record.ToMessage(zone)));
            var sources = candidates
                .Items.Skip(op.CandidateStart)
                .Take(op.CandidateEnd - op.CandidateStart + 1)
                .Where(item => item.Kind == op.Kind)
                .SelectMany(item =>
                    Enumerable.Range(item.HistoryStart, item.HistoryEnd - item.HistoryStart + 1)
                )
                .ToHashSet();
            for (var index = op.HistoryStart; index <= op.HistoryEnd; index++)
            {
                var row = original.History[index];
                if (!sources.Contains(index))
                {
                    // Rows inside the range that are not sources of this block, such as
                    // lifecycle boundaries or preserved rows, keep their order after it.
                    AppendRetained([row], plan.Remove, retired, history, false);
                    continue;
                }
                if (row.Sequence is long seq && plan.Preserve.Contains(seq))
                {
                    var preserved = row.ToJson();
                    ((JsonObject)preserved["__meta"]!)["preservedFromBlockId"] = record.Id;
                    history.Add(HistoryMessage.FromJson(preserved));
                }
            }
            cursor = op.HistoryEnd + 1;
        }
        AppendRetained(
            original.History.Skip(cursor).Take(candidates.Split - cursor),
            plan.Remove,
            retired,
            history,
            candidates.InContext
        );
        history.AddRange(source.Skip(candidates.Split));
        history.RemoveAll(record =>
            record.Sequence is not null && CompactCandidateBuilder.Completion(record.ToJson())
        );
        return (history, operations.Select(item => item.Record).ToList());
    }

    private CompactionPreparation PrepareCompact(
        SessionState live,
        SessionSnapshot original,
        CompactCandidates candidates,
        CompactPlan plan,
        long archiveMaximum,
        string trigger
    )
    {
        if (
            live.HistoryVersion != original.HistoryVersion
            || live.History.Count < original.History.Count
            || original
                .History.Where((message, index) => !message.ContentEquals(live.History[index]))
                .Any()
        )
            throw new CompactionSnapshotIncompatibleException(
                "Compaction snapshot changed incompatibly before authority commit."
            );
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var zone = live.Clock.Zone;
        var nextBlockId =
            plan.Operations.Count > 0
                ? SessionBlockCounter.Resolve(live.History, live.AuthorityEnvelope, archiveMaximum)
                : CompactCandidateBuilder.Number(live.AuthorityEnvelope["nextBlockId"]) ?? 1;
        var (history, operations) = ReplaceSnapshot(
            original, live.History, candidates, plan, nextBlockId, now, zone
        );
        nextBlockId += operations.Count;
        var memorySnapshot =
            SessionWait.Text(live.AuthorityEnvelope["persistentMemorySnapshot"]) ?? "";
        var liveRows = live.History.Select(row => row.ToJson()).ToArray();
        // The ratio scales the Session model's reported usage, so audio counts at its rate.
        var catalog = models.Capture();
        var audioRate = ProviderAudioParts.TokensPerSecondForModel(
            catalog,
            catalog.All.Count == 0
                ? null
                : catalog.Resolve(SessionWait.Text(live.AuthorityEnvelope["model"]))
        );
        var estimatedBefore =
            PendingEstimateBefore(liveRows, live.AuthorityEnvelope)
            ?? EstimateContext(liveRows, memorySnapshot, audioRate);
        var estimatedAfter = EstimateContext(
            history.Select(row => row.ToJson()),
            memorySnapshot,
            audioRate
        );
        var consumed = original.History.Take(candidates.Split);
        if (candidates.InContext)
            consumed = consumed.Where(
                (row, index) =>
                    !(row.Sequence is long kept && plan.Preserve.Contains(kept))
                    && (
                        row.Sequence is long removed && plan.Remove.Contains(removed)
                        || plan.Operations.Any(op =>
                            index >= op.HistoryStart && index <= op.HistoryEnd
                        )
                    )
            );
        var completion = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["system"] = CompletionMarker(
                        live,
                        CompactedSkillNames(consumed),
                        now,
                        zone
                    ),
                }
            ),
            ["__meta"] = new JsonObject { ["seq"] = live.NextMessageSeq, ["timestamp"] = now },
        };
        InputWrapperMetadata.StampSequence(completion);
        var compaction = new JsonObject
        {
            ["trigger"] = trigger,
            ["blocks"] = new JsonArray(operations.Select(item => new JsonObject
            {
                ["id"] = item.Id,
                ["level"] = item.Level,
            }).ToArray()),
        };
        compaction["estimatedTokens"] = new JsonObject
        {
            ["before"] = estimatedBefore,
            ["after"] = estimatedAfter,
        };
        if (plan.Planner is not null)
            compaction["planner"] = plan.Planner.ToJson();
        completion["compaction"] = compaction;
        history.Add(HistoryMessage.FromJson(completion));
        var frozenHistory = SessionHistory.FromMessages(history);
        var envelope = (JsonObject)live.AuthorityEnvelope.DeepClone();
        envelope.Remove("pruningEstimate");
        envelope["nextBlockId"] = nextBlockId;
        var meta = (JsonObject)live.Meta.DeepClone();
        meta["messageCount"] = history.Count;
        var staged = live.Snapshot() with
        {
            History = frozenHistory,
            Meta = meta,
            NextMessageSeq = live.NextMessageSeq + 1,
            HistoryVersion = live.HistoryVersion + 1,
            AuthorityEnvelope = envelope,
        };
        var previousNext = live.NextMessageSeq;
        var previousVersion = live.HistoryVersion;
        void Publish(SessionState state)
        {
            state.AuthorityEnvelope.Remove("pruningEstimate");
            state.PublishCommittedHistoryRewrite(
                frozenHistory,
                previousVersion,
                previousNext,
                previousNext + 1,
                nextBlockId
            );
        }
        return new CompactionPreparation(
            staged,
            operations,
            [completion],
            Publish
        );
    }

    private static void AppendRetained(
        IEnumerable<HistoryMessage> source,
        IReadOnlySet<long> removed,
        IReadOnlySet<long> retired,
        List<HistoryMessage> output,
        bool retainDisplayOnly
    )
    {
        foreach (var record in source)
        {
            var row = record.ToJson();
            // These active records have no recorded Archive identity. Keep their
            // content even when ordinary numbered presentation rows expire.
            if (
                record.Sequence is null
                && CompactCandidateBuilder.Meta(row)?["contextBlock"] is null
            )
            {
                output.Add(record);
                continue;
            }
            if (
                !retainDisplayOnly && !CompactCandidateBuilder.Visible(row)
                || CompactCandidateBuilder.Completion(row)
            )
                continue;
            var seq = record.Sequence;
            var preservedFrom = CompactCandidateBuilder.Number(
                CompactCandidateBuilder.Meta(row)?["preservedFromBlockId"]
            );
            if (
                preservedFrom is > 0
                && (
                    seq is not null && removed.Contains(seq.Value)
                    || retired.Contains(preservedFrom.Value)
                )
            )
                continue;
            output.Add(record);
        }
    }

    /// <summary>The stored block summary: the summary text followed by its memory facts.</summary>
    internal static string FormatSummary(string summary, JsonArray? facts)
    {
        if (facts is not { Count: > 0 })
            return summary;
        var lines = facts
            .OfType<JsonObject>()
            .Select(fact =>
            {
                var extras = new List<string>();
                if (
                    fact["context"]?.GetValue<string>() is string context
                    && context.Trim().Length > 0
                )
                    extras.Add("context: " + context.Trim());
                if (fact["attributedTo"]?.GetValue<string>() is string attributed)
                    extras.Add("attributed to: " + attributed);
                return $"- **{fact["kind"]?.GetValue<string>()}:** {fact["text"]?.GetValue<string>()?.Trim()}{(extras.Count == 0 ? "" : $" _({string.Join("; ", extras)})_")}";
            });
        return summary.Trim() + "\n\n### Memory facts\n" + string.Join('\n', lines);
    }

    internal static IReadOnlyList<string> CompactedSkillNames(IEnumerable<HistoryMessage> consumed)
    {
        var names = new List<string>();
        foreach (var record in consumed)
        foreach (var part in (record.ToJson()["parts"] as JsonArray)?.OfType<JsonObject>() ?? [])
        {
            if (part["functionCall"] is not JsonObject call)
                continue;
            var name = SessionWait.Text(call["name"]);
            var args = call["args"] as JsonObject;
            // `ctl skill load <name>` counts as the skill load it runs.
            if (
                name == "ctl"
                && call["argsParseError"] is null
                && args is not null
                && Foxwarm.Tools.CtlParser.Describe(args) is { Source: "builtin", Name: "skill" } described
            )
            {
                name = "skill";
                args = described.Args;
            }
            if (
                name != "load_skill"
                && !(
                    name == "skill"
                    && SessionWait.Text(args?["action"]) == "load"
                    // A resource read is an ordinary read, not a skill load.
                    && args?.ContainsKey("path") != true
                )
            )
                continue;
            var skill = SessionWait.Text(args?["skillName"]);
            if (
                skill is not null
                && OpenAIRequestText.Trim(skill) is { Length: > 0 } trimmed
                && !names.Contains(trimmed)
            )
                names.Add(trimmed);
        }
        return names;
    }

    /// <summary>
    /// Estimated model-visible history plus the persistent memory snapshot. The WebUI context
    /// overview scales the last provider-reported usage by after/before, treating the estimated
    /// share a compaction removed as its share of real context.
    /// </summary>
    private static long EstimateContext(
        IEnumerable<JsonObject> rows,
        string memorySnapshot,
        int audioTokensPerSecond
    ) =>
        CompactCandidateBuilder.Tokens(memorySnapshot)
        + rows.Sum(row => CompactPlannerHistory.EstimatedTokens(row, audioTokensPerSecond));

    /// <summary>
    /// When no model reply with usage follows the previous completion, its pre-compaction estimate
    /// still describes the context that the last reported usage measured, so the ratio spans both
    /// compactions.
    /// </summary>
    private static long? PendingEstimateBefore(IEnumerable<JsonObject> rows, JsonObject envelope)
    {
        long? before = null;
        var pruning = envelope["pruningEstimate"] as JsonObject;
        var boundary = SessionWait.Number(pruning?["seq"]);
        foreach (var row in rows)
        {
            if (
                CompactCandidateBuilder.Completion(row)
                && CompactCandidateBuilder.Finite(row["compaction"]?["estimatedTokens"]?["before"])
                    is double value
            )
                before = (long)value;
            else if (
                SessionWait.Text(row["role"]) == "model"
                && row["__meta"]?["usage"] is JsonObject
            )
                before = null;
            if (boundary.HasValue && SessionWait.Number(row["__meta"]?["seq"]) == boundary
                && SessionWait.Number(pruning?["before"]) is double original)
                before = (long)original;
        }
        return before;
    }

    private static string CompletionMarker(
        SessionState state,
        IReadOnlyList<string> skills,
        long now,
        TimeZoneInfo zone
    )
    {
        static string Attribute(string value) => LocalSessionTurnHost.EscapeFoxwarmAttribute(value);
        var parent = SessionWait.Text(state.AuthorityEnvelope["parentSessionId"]);
        var hint =
            skills.Count == 0
                ? ""
                : " hint=\""
                    + Attribute(
                        "Note: The following skill(s) were loaded with `ctl skill load` but their content was compacted away: "
                            + string.Join(", ", skills.Select(skill => "`" + skill + "`"))
                            + ". If you still need them, run `ctl skill load <name>` again."
                    )
                    + "\"";
        return $"<foxwarm-system kind=\"session-boundary\" event=\"compact-completed\" parentSessionId=\"{Attribute(string.IsNullOrEmpty(parent) ? "(none)" : parent)}\" currentSessionId=\"{Attribute(state.Id)}\"{SessionBoundary.Placement(state)} time=\"{ArchiveBlockRecord.LocalTimestamp(now, zone)}\"{hint} />";
    }
}
