using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

/// <summary>What a request has written so far: counts and times only, never its text.</summary>
internal sealed record GenerationProgress(
    string Phase,
    string? Tool,
    long Reasoning,
    long Text,
    long ToolArguments,
    long? LastOutputAt
);

/// <summary>
/// The facts about a loaded Session's current work that its published runtime state leaves out,
/// computed when a status is read. Its absence means the Session isn't loaded here.
/// </summary>
internal sealed record SessionLive(long Now, GenerationProgress? Generation, int RunningTools);

/// <summary>The unfinished model output of a request, without what history already holds.</summary>
internal sealed record SessionDraft(ResponsesStreamProgress Progress, string? RequestId, string? StreamId)
{
    /// <summary>Argument characters written per call, which masking changes in the text.</summary>
    internal IReadOnlyList<int> Written { get; private init; } = [];

    internal bool Empty =>
        string.IsNullOrWhiteSpace(Progress.Reasoning)
        && string.IsNullOrWhiteSpace(Progress.Text)
        && Progress.ToolCalls.Count == 0;

    /// <summary>
    /// Masks known secrets in the complete text, before any caller shortens it. The draft can
    /// also stop in the middle of a value, whose start is left out until the rest is written.
    /// </summary>
    internal SessionDraft Masked(InstanceSecrets? secrets, string sessionId)
    {
        string Mask(string text) => secrets?.RedactUnfinished(text, "tool-output", sessionId) ?? text;
        return this with
        {
            Written = Progress.ToolCalls.Select(call => call.Arguments?.Length ?? 0).ToArray(),
            Progress = new(
                Mask(Progress.Reasoning),
                Mask(Progress.Text),
                Progress.ToolCalls.Select(call => call with { Arguments = Mask(call.Arguments ?? "") }).ToArray()
            ),
        };
    }
}

internal sealed partial class SessionOwner
{
    // Counts of the current request's output, under draftGate. An external run is one request
    // for its whole turn: it keeps its counts and time while its text is committed piece by piece.
    private sealed class GenerationMeter(bool external)
    {
        private (long Reasoning, long Text, long Arguments) committed;
        private (long Reasoning, long Text, long Arguments, int Items) current;
        private string phase = "waiting";
        private ResponsesToolCallProgress? call;

        internal bool External { get; } = external;
        internal long? LastOutputAt { get; set; }

        // The latest kind to grow is the one being written.
        internal void Observe(ResponsesStreamProgress progress, long now)
        {
            var next = (
                Reasoning: (long)progress.Reasoning.Length,
                Text: (long)progress.Text.Length,
                Arguments: progress.ToolCalls.Sum(call => (long)(call.Arguments?.Length ?? 0)),
                Items: progress.ToolCalls.Count + (progress.Parts?.Count ?? 0)
            );
            if (next == current)
                return;
            var latest = progress.ToolCalls.MaxBy(call => call.Index);
            if (latest is not null && (next.Arguments != current.Arguments || latest.Index != call?.Index))
                phase = "tool-call";
            else if (next.Text != current.Text)
                phase = "text";
            // A provider that hides its reasoning still announces the item.
            else if (
                next.Reasoning != current.Reasoning
                || next.Items != current.Items && progress.Parts is { Count: > 0 } parts && parts[^1].Kind == "reasoning"
            )
                phase = "reasoning";
            call = latest;
            current = next;
            LastOutputAt = now;
        }

        // The text so far was committed or dropped; the run goes on.
        internal void Settle()
        {
            committed = (
                committed.Reasoning + current.Reasoning,
                committed.Text + current.Text,
                committed.Arguments + current.Arguments
            );
            current = default;
            phase = "waiting";
            call = null;
        }

        internal (GenerationProgress Progress, ResponsesToolCallProgress? Call) Read() =>
            (
                new(
                    phase,
                    null,
                    committed.Reasoning + current.Reasoning,
                    committed.Text + current.Text,
                    committed.Arguments + current.Arguments,
                    LastOutputAt
                ),
                phase == "tool-call" ? call : null
            );
    }

    private GenerationMeter? generation;

    private long GenerationNow() => draftClock.GetUtcNow().ToUnixTimeMilliseconds();

    private void StartGenerationLocked(bool external)
    {
        if (external && generation is { External: true } run)
            run.Settle();
        else
            generation = new(external);
    }

    private void SettleGenerationLocked()
    {
        if (generation is { External: true } run)
            run.Settle();
        else
            generation = null;
    }

    internal void BeginExternalGeneration()
    {
        lock (draftGate)
            generation = new(external: true);
    }

    internal void EndExternalGeneration()
    {
        lock (draftGate)
            generation = null;
    }

    /// <summary>An external run sent an update or had a record written: it is not stuck.</summary>
    internal void NoteExternalActivity()
    {
        lock (draftGate)
            if (generation is { External: true } run)
                run.LastOutputAt = GenerationNow();
    }

    internal SessionLive Live()
    {
        (GenerationProgress Progress, ResponsesToolCallProgress? Call)? read;
        lock (draftGate)
            read = generation?.Read();
        int running;
        lock (runtimeGate)
            running = RunningToolCountLocked();
        var progress = read?.Progress;
        if (progress is not null && read?.Call is { Name.Length: > 0 } call)
            progress = progress with { Tool = WrittenToolName(call.Name, call.Arguments ?? "") };
        return new(GenerationNow(), progress, running);
    }

    // ctl and call_tool are named by the command or tool they carry, once that much is written.
    private static string WrittenToolName(string name, string arguments)
    {
        if (name is not ("ctl" or "call_tool") || SessionLiveActivity.PartialObject(arguments) is not { } args)
            return name;
        var shown = ToolActivity.ProgressName(name, args);
        // A command whose @name values are still to come doesn't parse yet; its path is known.
        if (
            shown == "ctl"
            && SessionWait.Text(args["command"])?.Split(' ', StringSplitOptions.RemoveEmptyEntries) is [var noun, var verb, ..]
            && CtlRegistry.Find(noun, verb) is { } command
        )
            return command.Path;
        return shown;
    }

    private SessionDraft? CaptureDraft()
    {
        lock (draftGate)
            return draft is null || latestDraftProgress is null
                ? null
                : new(
                    latestDraftProgress,
                    SessionWait.Text(draft["llmRequestId"]),
                    SessionWait.Text(draft["streamId"])
                );
    }

    // A draft captured before `history` was read, without what was committed in between.
    private static SessionDraft? Uncommitted(SessionDraft? draft, IReadOnlyList<HistoryMessage> history)
    {
        for (var index = history.Count - 1; draft is not null && index >= Math.Max(0, history.Count - 4); index--)
        {
            if (history[index].Role != "model" || history[index].ToJson()["__meta"] is not { } meta)
                continue;
            if (
                draft.RequestId is not null && SessionWait.Text(meta["llmRequestId"]) == draft.RequestId
                || draft.StreamId is not null && SessionWait.Text(meta["runtimeStreamId"]) == draft.StreamId
            )
            {
                var segment = meta["llmSegment"];
                if (draft.Progress.Parts is null || segment?["complete"]?.GetValue<bool>() != false)
                    return null;
                return draft with
                {
                    Progress = ProjectDraft(draft.Progress, segment["outputEndExclusive"]!.GetValue<int>()),
                };
            }
        }
        return draft;
    }
}
