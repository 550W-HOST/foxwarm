using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class LiveCall
{
    private async Task ProcessAsync(object item)
    {
        var now = Environment.TickCount64;
        LiveReport? report = null;
        switch (item)
        {
            case Remote(var remote):
                await UpstreamAsync(remote, now);
                break;
            case Browser(var command):
                switch (SessionWait.Text(command["type"]))
                {
                    case "video":
                        await VideoAsync(command, now);
                        break;
                    case "frame":
                        AcceptFrame(command);
                        break;
                    case "stop":
                        report = Stop(null, null);
                        break;
                }
                break;
            case FrameRequest frame:
                await RequestFrameAsync(frame);
                break;
            case ForegroundEvent value:
                report = work.Observe(value, now);
                break;
            case PeriodicTimer:
                if (transcript.Take(now) is { } request)
                {
                    if (request.Text is { } text && LiveTranscript.IsStop(text))
                        report = Stop(request.Id, text);
                    else
                        report = work.Submit(request, source is not null);
                }
                else
                    report = work.Progress(now);
                break;
        }
        if (report is not null)
        {
            RequireCurrent();
            if (report.Text is not null)
                await AppendAsync(report.Id, report.Text, report.Speak);
            await LiveWire.SendAsync(browser, new JsonObject
            {
                ["type"] = "work", ["state"] = report.State,
            }, attached.Token);
        }
    }

    private async Task UpstreamAsync(JsonObject message, long now)
    {
        var type = SessionWait.Text(message["type"]);
        if (type == "session.delegation.created")
        {
            if (SessionWait.Text(message["delegation"]?["target"]) == "client"
                && SessionWait.Text(message["delegation"]?["id"]) is { Length: > 0 } id
                && SessionWait.Number(message["offset_ms"]) is double offset)
                transcript.Delegate(id, (int)offset, now);
            return;
        }
        if (SessionWait.Text(message["delta"]) is not string text
            || SessionWait.Number(message["start_ms"]) is not double start
            || SessionWait.Number(message["end_ms"]) is not double end)
            return;
        var input = type == "session.input_transcript.delta";
        if (input)
            transcript.Input((int)start, (int)end, text, now);
        else
            transcript.Output((int)start);
        await LiveWire.SendAsync(browser, new JsonObject
        {
            ["type"] = "caption", ["speaker"] = input ? "user" : "assistant",
            ["text"] = text, ["start"] = start, ["end"] = end,
        }, attached.Token);
    }

    private async Task AppendAsync(string? id, string text, bool speak)
    {
        id ??= transcript.LatestId;
        if (id is null)
            return;
        var parts = LiveText.Parts(text);
        for (var i = 0; i < parts.Count; i++)
        {
            RequireCurrent();
            await LiveWire.SendAsync(upstream, new JsonObject
            {
                ["type"] = speak && i == parts.Count - 1 ? "session.commentary.append" : "session.thinking.append",
                ["event_id"] = Guid.NewGuid().ToString("N"), ["delegation_id"] = id, ["content"] = parts[i],
            }, Token);
        }
    }

    private LiveReport Stop(string? id, string? words)
    {
        var (report, completion) = work.Stop(id);
        // The stop was requested while attached. Its display receipt outlives hangup.
        _ = RecordStopAsync(completion, words);
        return report;
    }

    private async Task RecordStopAsync(Task<ForegroundEnding>? completion, string? words)
    {
        try
        {
            var outcome = (completion is null ? ForegroundEnding.Busy : await completion) switch
            {
                ForegroundEnding.Busy => "Stop unavailable for this work.",
                ForegroundEnding.Cancelled => "Stopped.",
                _ => "Stop not confirmed.",
            };
            using var mutation = sessions.AdmitCurrentOwner(owner);
            if (mutation is null || owner.Id != sessionId)
                return;
            var notice = new JsonObject
            {
                ["role"] = "model", ["modelVisible"] = false,
                ["parts"] = new JsonArray(new JsonObject { ["text"] = $"[Live call] {words ?? "Stop background work"} — {outcome}" }),
                ["__meta"] = new JsonObject { ["noticeType"] = "live-stop" },
            };
            await owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            {
                if (state.ConversationVersion != version || state.Id != sessionId)
                    throw new OperationCanceledException();
                return LocalSessionTurnHost.PrepareCanonicalAppend(state, [notice], [], false, false,
                    () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());
            });
            owner.Entry.InvokeCommitted(owner.Entry.Snapshot());
        }
        catch (OperationCanceledException) { }
        catch (Exception error) { owner.Entry.RecordBestEffortFailure(error); }
    }
}
