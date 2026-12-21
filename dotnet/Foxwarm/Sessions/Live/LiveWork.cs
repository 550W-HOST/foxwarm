using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;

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
    private bool mixed;
    private bool hasInput;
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
        return new(request.Id, "received", "The Session received the request.");
    }

    internal (LiveReport Report, Task<ForegroundEnding>? Completion) Stop(string? id)
    {
        requireCurrent();
        if (jobs.Count == 0 || stopping is not null)
            return (new(id, "unavailable", "The Session could not stop this work from the call.", true), null);
        var inputs = jobs.Values.Select(job => job.Ticket.Input).ToHashSet();
        var completion = entry.Foreground.StopDelegatedAsync(inputs, revoked);
        stopping = (completion, id, inputs);
        progress = null;
        return (new(id, "stopping", "The Session received the stop request."), completion);
    }

    internal LiveReport? Observe(ForegroundEvent value, long now)
    {
        switch (value.Kind)
        {
            case ForegroundEventKind.Started:
                turn = value.TurnId;
                firstSelected = null;
                mixed = hasInput = false;
                selected = null;
                announced = progress = null;
                started = now;
                lastProgress = now - 10000;
                break;
            case ForegroundEventKind.Unattributed:
            case ForegroundEventKind.Committed:
                if (value.TurnId is null)
                    break;
                // A segment already in flight at attachment, or a continuation without
                // a selected first input, belongs to other work too.
                if (turn != value.TurnId || !hasInput && value.InputId != firstSelected)
                    mixed = true;
                turn = value.TurnId;
                hasInput = true;
                if (value.InputId is not { } input || !jobs.TryGetValue(input, out var job))
                {
                    mixed = true;
                    progress = null;
                    break;
                }
                committed.Add(input);
                selected = job;
                return job == latest ? new(job.Id, "running") : null;
            case ForegroundEventKind.Selected:
                if (!hasInput)
                    firstSelected ??= value.InputId;
                break;
            case ForegroundEventKind.Progress when selected is not null && selected == latest
                && value.TurnId == turn && stopping is null:
                if (value.Summary is null)
                    return new(selected.Id, "approval", "The Session needs approval in chat.", true);
                progress = mixed ? null : SafeText(value.Summary);
                progress ??= "The Session is still working.";
                break;
            case ForegroundEventKind.Ended when value.End is { } end:
                if (end.Ending == ForegroundEnding.Queued)
                    return null;
                Job? finished = null;
                if (end.InputId is { } id)
                    jobs.Remove(id, out finished);
                if (end.TurnId is not null && end.TurnId == turn)
                {
                    finished = selected ?? finished;
                    selected = null;
                    firstSelected = turn = progress = null;
                    foreach (var key in committed)
                        jobs.Remove(key);
                    committed.Clear();
                }
                if (finished is null || finished != latest
                    || stopping is { } pending && pending.Inputs.Contains(finished.Ticket.Input)
                        && end.Ending is ForegroundEnding.Cancelled or ForegroundEnding.NotStarted)
                    break;
                return End(finished.Id, end);
        }
        return null;
    }

    private string? firstSelected;
    private readonly HashSet<string> committed = [];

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
        if (selected is null || selected != latest || stopping is not null || progress is null
            || progress == announced || now - started < 5000 || now - lastProgress < 10000)
            return null;
        announced = progress;
        lastProgress = now;
        return new(selected.Id, "running", progress, true);
    }

    private LiveReport End(string id, ForegroundEnd end) => end.Ending switch
    {
        ForegroundEnding.Completed => new(id, "completed",
            (!mixed && end.FinalText is { } text ? SafeText(text) : null) ?? "The result is in chat.", true),
        ForegroundEnding.Suspended => new(id, "waiting", "The Session is waiting; details are in chat.", true),
        ForegroundEnding.Cancelled => new(id, "stopped", "The Session stopped the work.", true),
        ForegroundEnding.Refusal => new(id, "failed", "The Session declined the request.", true),
        ForegroundEnding.MaxTokens or ForegroundEnding.MaxTurnRequests =>
            new(id, "failed", "The Session reached a limit; details are in chat.", true),
        ForegroundEnding.NotStarted or ForegroundEnding.Rejected =>
            new(id, "failed", "The Session did not start the request.", true),
        _ => new(id, "failed", "The Session could not confirm the result.", true),
    };

    private string? SafeText(string text)
    {
        var clean = redact(text.Trim());
        if (clean.Length == 0 || clean != text.Trim() || clean.Contains(SecretRedactor.MarkerPrefix)
            || clean.IndexOfAny(['`', '/', '\\', '<', '>', '{', '}', '=']) >= 0
            || clean.Contains("[[PRIVATE_", StringComparison.Ordinal) || clean.Contains("NO_ACTION"))
            return null;
        if (Encoding.UTF8.GetByteCount(clean) <= 450)
            return clean;
        var end = clean.IndexOfAny(['。', '！', '？', '.', '!', '?']);
        return end > 0 && Encoding.UTF8.GetByteCount(clean[..(end + 1)]) <= 450
            ? clean[..(end + 1)] : null;
    }
}
