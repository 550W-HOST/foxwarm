using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.ToolScript;

internal sealed record ToolScriptContext(
    SessionOwner Owner,
    string LiteralOwner,
    Func<JsonObject, ToolScriptDataBudget, CancellationToken, Task<JsonNode?>> CallTool,
    Func<
        ToolScriptModelCall,
        ToolScriptDataBudget,
        CancellationToken,
        Task<JsonObject>
    > RequestModel,
    Func<
        string,
        ToolScriptDataBudget,
        CancellationToken,
        Task<(string Path, string Code)>
    > ReadSource,
    Action<JsonArray>? Progress = null,
    string? SourceNode = null
)
{
    internal GrantedToolScript? Grant { get; init; }
    internal bool CanReadPreviousCalls { get; init; }
    internal SessionManager? Sessions { get; init; }
    internal ScriptResume? Automatic { get; init; }
    // The unattended delivery owns this cancellation through nested VMs and host effects.
    internal CancellationToken Shutdown { get; init; }
    internal string? ToolScriptRunId { get; set; }
    internal ToolScriptWaitScope WaitScope { get; init; } = new();

    // Present only for an attended top-level run_script/continue_script call, whose background
    // run may outlast the call's wait and continue on its own.
    internal ToolScriptDetach? Detach { get; init; }

    // Started by a call of a running script: it runs within its root run's ToolScript slot,
    // which that run holds while it waits for this call.
    internal bool Nested { get; init; }

    // The runnable skill whose entry this run starts (`ctl skill run`); its record keeps the
    // provenance. Continuations resume the snapshot and never reread the entry.
    internal SkillEntry? SourceSkill { get; init; }
    internal Action<JsonObject>? SessionMessageDelivered { get; set; }
    internal Action<JsonObject>? ExecPlacementObserved { get; set; }

    // The caption of a delivered file with its receipt's delivery ID, for the timeline's card.
    internal Action<JsonObject>? FileCaptioned { get; set; }
    internal Action<JsonObject>? TargetObserved { get; set; }

    // The file paths a nested call resolved (display and activity evidence, like a tool row's).
    internal Action<JsonArray>? PathsObserved { get; set; }

    // Receives the stored blob of each image result a nested call produced that the run may
    // return (see MainToolScript.Images).
    internal Action<string>? ImageProduced { get; set; }

    // 1-based position of the current call_tool host call within this run slice.
    internal int? SubCallOrdinal { get; set; }

    // 1-based position of the current call_tool host call across all slices of this run.
    internal int? RunSubCallOrdinal { get; set; }
}

// One model request of a script: `request_model_without_context` supplies Prompt,
// `request_model` a Conversation. Model is the script's selector, resolved by the host.
internal sealed record ToolScriptModelCall(
    string? Model,
    string? Prompt = null,
    ToolScriptConversation? Conversation = null,
    bool WebSearch = false
);

// The caller-supplied request of `request_model`: canonical messages, the system prompt, the
// normalized function declarations and an optional effort.
internal sealed record ToolScriptConversation(
    IReadOnlyList<JsonObject> Messages,
    string System,
    JsonArray Tools,
    string? Effort
);

internal sealed class ToolScriptWaitScope
{
    internal JsonObject? Pending { get; set; }
    internal string? Listener { get; set; }
    internal bool NestedInterrupted { get; set; }
}

/// <summary>
/// The hand-off state of one background run segment. The calling tool waits for the segment
/// up to its time limit; after that the run continues detached and reports its outcome through
/// <see cref="Finished"/> instead of the tool result.
/// </summary>
internal sealed class ToolScriptDetach
{
    // Guards the detach decision against concurrent presentation and stdout updates.
    internal readonly object Gate = new();
    private bool detached;
    private readonly TaskCompletionSource<bool> decision = new(
        TaskCreationOptions.RunContinuationsAsynchronously
    );

    // Receives the lean outcome of a segment that ended after detaching: completed, failed,
    // cancelled, or waiting for agent input.
    // Also receives the deliveries made after the hand-off.
    internal Func<JsonObject, IReadOnlyList<JsonObject>, Task>? Finished { get; init; }

    // Deliveries made after the hand-off, which the tool row does not show; written under Gate
    // and read once the segment has settled.
    internal List<JsonObject> Deliveries { get; } = [];

    // Printed output of the current segment so far; read under Gate.
    internal Func<string>? Output { get; set; }

    internal bool Detached
    {
        get
        {
            lock (Gate)
                return detached;
        }
    }

    internal Task<bool> Decision => decision.Task;

    // Called under Gate.
    internal void Decide(bool value)
    {
        detached = value;
        decision.TrySetResult(value);
    }
}
