using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

// Snapshots are cumulative. Only settlement produces a journal request and ledger row.
internal sealed class LiveUsage(LiveConnection connection)
{
    private long? videoStart;
    private long videoMs;
    private double? seconds;
    private double? active;
    private double? paused;
    private bool complete;

    internal void Video(bool enabled, long now)
    {
        if (enabled)
            videoStart ??= now;
        else if (videoStart is { } start)
        {
            videoMs += now - start;
            videoStart = null;
        }
    }

    internal void Observe(JsonObject? usage, bool final)
    {
        if (SessionWait.Number(usage?["seconds"]) is not double total || total < 0)
            return;
        seconds = total;
        paused = SessionWait.Number(usage?["paused_seconds"]) ?? 0;
        active = SessionWait.Number(usage?["active_seconds"]) ?? total - paused;
        complete = final;
    }

    private bool Official => connection.BaseUrl.AbsoluteUri.TrimEnd('/') == "https://api.openai.com/v1";

    internal JsonObject Result()
    {
        var video = active is double duration ? Math.Min(duration, videoMs / 1000d) : (double?)null;
        var usage = new JsonObject
        {
            ["seconds"] = seconds,
            ["activeSeconds"] = active,
            ["pausedSeconds"] = paused,
            ["videoSeconds"] = video,
            ["videoSecondsEstimated"] = true,
            ["complete"] = complete,
        };
        if (Official)
        {
            usage["usdPerMinute"] = new JsonObject
            {
                ["active"] = 0.05, ["videoSurcharge"] = 0.02, ["paused"] = 0.02,
                ["source"] = "OpenAI GPT-Live 1.2",
            };
            if (complete)
            {
                usage["cost"] = (active * 0.05 + video * 0.02 + paused * 0.02) / 60;
                usage["costEstimated"] = true;
            }
        }
        return usage;
    }

    internal async Task RecordAsync(ILlmJournalStore journal, string sessionId)
    {
        var provider = Official ? "openai" : "live";
        var model = provider + "/" + connection.Model;
        var id = await journal.BeginRequestAsync(sessionId, "live", 1, "", [], [], model, "");
        try
        {
            await journal.AppendAttemptStartAsync(id, 1, model, null, "openai-live", new JsonObject(), "");
            await journal.AppendChatResultAsync(id, 1, new ChatResult(null, Result()), attribution: new(provider));
        }
        finally
        {
            journal.EndRequest(id);
        }
    }
}
