using System.Text.Json.Nodes;
using Foxwarm.Audio;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Images;

/// <summary>
/// The per-request listening budget. When appended input brings new audio, clips are counted
/// from the newest back; once the total would pass the budget, that clip and every older one in
/// active history get a persisted `audioRef.omitted = "budget"` marker in the same commit.
/// The marker changes the request prefix once, at that point, and never again.
/// </summary>
internal static class AudioBudget
{
    internal const string Marker = "budget";

    internal static IReadOnlyList<(int Index, HistoryMessage Message)> Apply(
        SessionHistory history,
        IReadOnlyList<JsonObject> appended,
        long budgetMs = AudioClip.RequestBudgetMs
    )
    {
        if (!appended.Any(message => CanonicalMessage.IsVisible(message) && Clips(message).Any()))
            return [];
        long total = 0;
        var exceeded = false;
        bool Count(JsonObject part)
        {
            var duration = ProviderAudioParts.DurationMs((JsonObject)part["audioRef"]!);
            if (!exceeded && total + duration <= budgetMs)
            {
                total += duration;
                return false;
            }
            exceeded = true;
            part["audioRef"]!["omitted"] = Marker;
            return true;
        }
        foreach (var message in appended.Reverse())
            if (CanonicalMessage.IsVisible(message))
                foreach (var part in Clips(message).Reverse())
                    Count(part);
        var replacements = new List<(int, HistoryMessage)>();
        for (var index = history.Count - 1; index >= 0; index--)
        {
            var row = history[index];
            if (
                !row.IsModelVisible
                || !row.ToJsonString().Contains("\"audioRef\"", StringComparison.Ordinal)
            )
                continue;
            var message = row.ToJson();
            var changed = false;
            foreach (var part in Clips(message).Reverse())
                changed |= Count(part);
            if (changed)
                replacements.Add((index, HistoryMessage.FromJson(message)));
        }
        return replacements;
    }

    private static IEnumerable<JsonObject> Clips(JsonObject message) =>
        (message["parts"] as JsonArray ?? [])
            .OfType<JsonObject>()
            .Where(part => ProviderAudioParts.IsAudio(part) && !ProviderAudioParts.IsOmitted(part))
            .ToArray();
}
