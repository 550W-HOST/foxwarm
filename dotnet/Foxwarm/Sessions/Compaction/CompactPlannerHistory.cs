using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

// The inherited prefix is never part of the planner transcript or its completion diagnostic.
internal sealed class CompactPlannerHistory(CompactCandidates candidates, IArchiveSession? archive = null)
{
    internal const double InputFraction = .95;
    private long? snapshotTokens;
    private JsonObject[]? shortened;
    internal List<JsonObject> PlannerMessages { get; } = [];
    internal bool IncludesTail { get; private set; } = candidates.Split < candidates.History.Count;
    internal bool OmitImages { get; private set; }

    internal RequestHistory ForRequest()
    {
        var count = IncludesTail ? candidates.History.Count : candidates.Split;
        return RequestHistory.FromMutable(
            (shortened ?? candidates.History).Take(count).Concat(PlannerMessages).ToArray()
        );
    }

    internal RequestHistory OmitTail(bool omitImages = false)
    {
        IncludesTail = false;
        OmitImages |= omitImages;
        return ForRequest();
    }

    // Only the detached input changes. Candidates and the compatible-prefix check
    // must continue to refer to the exact rows the owner captured.
    internal bool TryShortenPrefix()
    {
        if (archive is null || IncludesTail || shortened is not null)
            return false;
        var result = SessionCompactor.PruneResponses(candidates.History.ToArray(), archive, candidates.Split);
        if (result.Replaced == 0)
            return false;
        shortened = result.Rows;
        return true;
    }

    internal bool NeedsShorterInput(ConcreteHostModel leaf, string instructions, JsonArray? tools)
    {
        if (!IncludesTail)
            return false;
        var rate = ProviderAudioParts.TokensPerSecondForProvider(leaf.ProviderType);
        snapshotTokens ??= candidates.History.Sum(row => EstimatedTokens(row, rate));
        var estimate = snapshotTokens.Value
            + CompactCandidateBuilder.Tokens(instructions)
            + (tools is { Count: > 0 } ? CompactCandidateBuilder.Tokens(tools.ToJsonText()) : 0)
            + PlannerMessages.Sum(row => EstimatedTokens(row, rate));
        // Leave 5% for estimation error, wire overhead and the planner's response.
        return estimate > leaf.ContextLimit * InputFraction;
    }

    internal static long EstimatedTokens(JsonObject row, int audioTokensPerSecond)
    {
        if (!CanonicalMessage.IsVisible(row))
            return 0;
        var estimate = ImageTokenEstimate.Message(row, audioTokensPerSecond);
        // Resolution, detail and provider affect the actual cost of an image.
        return estimate.Tokens + 1600L * estimate.Images;
    }
}
