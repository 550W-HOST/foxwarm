using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed record LiveReport(string? Id, string State, string? Text = null, bool Speak = false);

// Single consumer on the call's event loop. The owner checks the exact input identities
// again on Stop, including queued corrections which moved to another segment.
internal sealed class LiveWork(
    SessionEntry entry,
    SessionRegistry registry,
    JsonObject sender,
    JsonObject? author,
    Action requireCurrent,
    CancellationToken revoked,
    Func<string, string> redact
)
{
    private sealed record Job(string Id, ForegroundTicket Ticket);
    private readonly Dictionary<string, Job> jobs = [];
    private Job? latest;
    private Job? selected;
    private string? turn;
    private long? busySince;
    private readonly HashSet<string> committed = [];
    private long started;
    private long lastProgress;
    private string? progress;
    private string? announced;
    private (Task<ForegroundEnding> Completion, string? Id, HashSet<ForegroundInput> Inputs)? stopping;

    internal LiveReport Submit(LiveTranscript.Request request, bool video)
    {
        requireCurrent();
        if (request.Text is not { } text || !video && LiveTranscript.ReferenceOnly().IsMatch(text)
            || MessageRouter.IsKnownCommand(text, allowMention: true))
            return new(request.Id, "clarify", "Ask the user to repeat the request.", true);
        var ticket = registry.Ingress.SubmitUser(entry.State.Id, text, "live", sender, author,
            requireCurrent, revoked, queueIfBusy: true);
        latest = new(request.Id, ticket);
        jobs.Add(ticket.InputId, latest);
        progress = null;
        busySince = null;
        return new(request.Id, "received", "The Session received the request.");
    }

    internal (LiveReport Report, Task<ForegroundEnding>? Completion) Stop(string? id)
    {
        requireCurrent();
        if (latest is null || jobs.Count == 0 || stopping is not null)
            return (new(id, "unavailable", "The Session could not stop this work from the call.", true), null);
        var inputs = jobs.Values.Select(job => job.Ticket.Input).ToHashSet();
        var completion = entry.Foreground.StopDelegatedAsync(inputs, revoked);
        stopping = (completion, id, inputs);
        progress = null;
        busySince = null;
        return (new(id, "stopping", "The Session received the stop request."), completion);
    }

    internal LiveReport? Observe(ForegroundEvent value, long now)
    {
        switch (value.Kind)
        {
            case ForegroundEventKind.Committed when value.TurnId is not null && value.InputId is { } input
                && jobs.TryGetValue(input, out var job):
                committed.Add(input);
                selected = job;
                turn = value.TurnId;
                announced = progress = null;
                started = now;
                lastProgress = now - 10000;
                return job == latest ? new(job.Id, "running") : null;
            case ForegroundEventKind.Answer when selected is not null && selected == latest && value.TurnId == turn:
                busySince = null;
                latest = null;
                progress = null;
                return new(selected.Id, "completed", SafeText(value.Text) ?? "The result is in chat.", true);
            case ForegroundEventKind.Progress when selected is not null && selected == latest
                && value.TurnId == turn && stopping is null:
                busySince = null;
                if (value.Text is null)
                {
                    progress = null;
                    return new(selected.Id, "approval", "The Session needs approval in chat.", true);
                }
                progress = SafeText(value.Text) ?? "The Session is still working.";
                break;
            case ForegroundEventKind.Ended when value.End is { } end:
                if (end.Ending == ForegroundEnding.Queued)
                {
                    if (latest is not null && end.InputId == latest.Ticket.InputId && jobs.ContainsKey(end.InputId)
                        && stopping is null)
                        busySince = now;
                    return null;
                }
                Job? finished = null;
                if (end.InputId is { } id)
                    jobs.Remove(id, out finished);
                if (end.TurnId is not null && end.TurnId == turn)
                {
                    finished = selected ?? finished;
                    selected = null;
                    turn = progress = null;
                    foreach (var key in committed)
                        jobs.Remove(key);
                    committed.Clear();
                }
                if (finished is null || finished != latest
                    || stopping is { } pending && pending.Inputs.Contains(finished.Ticket.Input)
                        && end.Ending is ForegroundEnding.Cancelled or ForegroundEnding.NotStarted)
                    break;
                busySince = null;
                return End(finished.Id, end);
        }
        return null;
    }

    internal LiveReport? Progress(long now)
    {
        if (stopping is { Completion.IsCompletedSuccessfully: true } stop)
        {
            stopping = null;
            if (stop.Completion.Result == ForegroundEnding.Cancelled)
            {
                foreach (var input in stop.Inputs)
                    jobs.Remove(input.Id);
                if (selected is not null && stop.Inputs.Contains(selected.Ticket.Input))
                    selected = null;
                return new(stop.Id, "stopped", "The Session stopped the work you delegated.", true);
            }
            return stop.Completion.Result == ForegroundEnding.Busy
                ? new(stop.Id, "unavailable", "The Session could not stop this work from the call.", true)
                : new(stop.Id, "unavailable", "The Session could not confirm the stop.", true);
        }
        if (busySince is long since && now - since >= 3000 && latest is not null && stopping is null)
        {
            busySince = null;
            var summary = SafeText(entry.Foreground.Activity?.Text);
            return new(latest.Id, selected == latest ? "running" : "received", summary is null
                ? "The Session is busy. Your request has been received."
                : "The Session is busy. Current activity: " + summary, true);
        }
        if (selected is null || selected != latest || stopping is not null || progress is null
            || progress == announced || now - started < 5000 || now - lastProgress < 10000)
            return null;
        announced = progress;
        lastProgress = now;
        return new(selected.Id, "running", progress, true);
    }

    private LiveReport End(string id, ForegroundEnd end) => end.Ending switch
    {
        ForegroundEnding.Completed => new(id, "completed", "The result is in chat.", true),
        ForegroundEnding.Suspended => new(id, "waiting", "The Session is waiting; details are in chat.", true),
        ForegroundEnding.Cancelled => new(id, "stopped", "The Session stopped the work.", true),
        ForegroundEnding.Refusal => new(id, "failed", "The Session declined the request.", true),
        ForegroundEnding.MaxTokens or ForegroundEnding.MaxTurnRequests =>
            new(id, "failed", "The Session reached a limit; details are in chat.", true),
        ForegroundEnding.NotStarted or ForegroundEnding.Rejected =>
            new(id, "failed", "The Session did not start the request.", true),
        _ => new(id, "failed", "The Session could not confirm the result.", true),
    };

    private string? SafeText(string? text) => string.IsNullOrWhiteSpace(text) || text.Contains("NO_ACTION")
        ? null : LiveText.Mask(redact(text.Trim()));
}
