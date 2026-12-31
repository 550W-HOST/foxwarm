using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// The ordinary loop owns the current run. A new plan becomes runnable only when the
// containing ordinary tool response (including its task and restrictions) is durable.
internal sealed class FastThreadTurn(
    SessionEntry entry,
    SessionChatService chat,
    Func<FastThreadRun, CancellationToken, Task> execute,
    CancellationToken turn,
    CancellationToken shutdown
)
{
    private volatile FastThreadRun? current;
    private CancellationTokenSource? stop;
    private Task? worker;
    private long inputVersion;
    private int revision;

    internal bool Parallel => current is not null;

    internal bool Running => current is { Finished: false, Paused: false };

    // A maintenance fence stops the other writer before the plan can start. Retain
    // that fact only for the compaction initiated by this ordinary response.
    private bool drainedForCompaction;

    internal Task DrainForCompactionAsync(SessionCompactor compactor)
    {
        drainedForCompaction = Running && !compactor.MarkActiveFastDrain();
        return StopAsync();
    }

    internal bool TakeFastDrain()
    {
        var drained = drainedForCompaction;
        drainedForCompaction = false;
        return drained;
    }

    internal void BeginRequest(SessionState state)
    {
        drainedForCompaction = false;
        inputVersion = state.Queue.Any(FastThreadRun.ImmediateInput) ? -1 : state.HumanInputVersion;
    }

    internal async Task<JsonObject> CommandAsync(JsonObject args)
    {
        var action = SessionWait.Text(args["action"]);
        if (action == "stop")
        {
            await StopAsync();
            return new JsonObject { ["stopped"] = true };
        }
        var task = SessionWait.Text(args["task"]);
        if ((action == "start" || args.ContainsKey("task")) && string.IsNullOrWhiteSpace(task))
            throw new ArgumentException("Provide a nonempty fast thread task.");
        if (args.ContainsKey("observe") && args["noObserve"]?.GetValue<bool>() == true)
            throw new ArgumentException("Choose either --observe or --no-observe.");
        var observation = args["observe"] as JsonObject;
        if (args.ContainsKey("observe") && (string.IsNullOrWhiteSpace(SessionWait.Text(observation?["name"]))
            || observation?["args"] is not JsonObject))
            throw new ArgumentException("An observation requires a tool name and an args object.");
        IFastThreadExecutor executor;
        IReadOnlySet<string>? allowed;
        if (action == "start")
        {
            if (current is not null && worker?.IsCompleted != true)
                throw new InvalidOperationException("A fast thread is already running. Update or stop it first.");
            executor = chat.FastThread(SessionWait.Text(args["model"]), SessionWait.Text(args["effort"]));
            allowed = SessionWait.Text(args["tools"])
                ?.Split(',', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
                .ToHashSet(StringComparer.Ordinal);
        }
        else if (action == "update")
        {
            if (current is null || current.Finished)
                throw new InvalidOperationException("There is no fast thread to update.");
            executor = current.Executor;
            allowed = current.Allowed;
            if (!args.ContainsKey("observe") && args["noObserve"]?.GetValue<bool>() != true)
                observation = current.Observation;
        }
        else
            throw new ArgumentException("Unknown fast thread action.");
        var previous = action == "update" ? current : null;
        await StopAsync();
        var placement = previous?.Placement ?? entry.WithState(state => (
            SessionManager.ResolveExecutionNode(state.AuthorityEnvelope),
            SessionWait.Text(state.AuthorityEnvelope["cwd"])
        ));
        current = new(entry, executor, allowed, observation, ++revision, inputVersion, placement);
        return new JsonObject
        {
            ["thread"] = "fast",
            ["revision"] = revision,
            ["paused"] = current.Paused,
            ["task"] = task,
        };
    }

    internal async Task AfterCommitAsync()
    {
        if (worker?.IsCompleted == true)
        {
            await worker;
            if (current!.Finished)
                await StopAsync();
        }
        if (current is null || worker is not null || current.Paused)
            return;
        stop = CancellationTokenSource.CreateLinkedTokenSource(turn);
        worker = execute(current, stop.Token);
    }

    internal async Task StopAsync()
    {
        if (current is not null)
            current.Finished = true;
        // Closing provider admission cancels requests immediately. Already dispatched
        // tools use the same grace period and lifecycle cancellation as the ordinary batch.
        if (!shutdown.IsCancellationRequested)
            stop?.Cancel();
        try
        {
            if (worker is not null)
                await worker;
        }
        finally
        {
            stop?.Dispose();
            stop = null;
            worker = null;
            current = null;
        }
    }
}

internal sealed class FastThreadRun(
    SessionEntry entry,
    IFastThreadExecutor executor,
    IReadOnlySet<string>? allowed,
    JsonObject? observation,
    int revision,
    long inputVersion,
    (string Node, string? Cwd) placement
)
{
    internal IFastThreadExecutor Executor => executor;
    internal IReadOnlySet<string>? Allowed => allowed;
    internal JsonObject? Observation => observation;
    internal int Revision => revision;
    internal volatile bool Finished;

    // Use the owner gate to read the Node and its directory together. A Node switch
    // by the ordinary thread resets the local default, never forwarding another Node's path.
    internal (string Node, string? Cwd) Placement => entry.WithState(state =>
    {
        var node = SessionManager.ResolveExecutionNode(state.AuthorityEnvelope);
        if (placement.Node != node)
            placement = (node, SessionWait.Text(state.AuthorityEnvelope["cwd"]));
        return placement;
    });

    internal string? ChangeDirectory(string node, string cwd) => entry.WithState(state =>
    {
        if (node != placement.Node || node != SessionManager.ResolveExecutionNode(state.AuthorityEnvelope))
            return cwd;
        var previous = placement.Cwd;
        placement = (node, cwd);
        return previous;
    });

    internal bool Paused => entry.WithState(state => state.HumanInputVersion != inputVersion
        || state.Queue.Any(ImmediateInput));

    internal static bool ImmediateInput(QueueItem item) =>
        item is { Type: QueueItemType.User, Delivery: QueueDelivery.Now, Trigger: true };

    internal void RequireAllowed(ResolvedTool call)
    {
        if (Finished || Paused)
            throw new InvalidOperationException("The fast thread has stopped or paused. This call was not started.");
        var args = call.Args;
        var name = call.Name;
        if (call.Source == "builtin" && name == "fast_thread" && SessionWait.Text(args["action"]) == "stop")
            return;
        if (allowed is not null && !allowed.Contains(name)
            || call.Source == "builtin" && (
                name is "wait" or "ask_user" or "desktop_request_access" or "submit_compact_plan" or "fast_thread" or "stop_session"
                    or "compact_session" or "move_session" or "delete_session" or "refresh_session_snapshot"
                    or "set_session_model" or "set_session_runtime" or "set_session_child_model" or "set_session_brief"
                    or "set_session_compact_threshold"
                || name == "session" && SessionWait.Text(args["action"]) is not ("list" or "status")
                || name == "node" && SessionWait.Text(args["action"])?.Trim().Equals("select", StringComparison.OrdinalIgnoreCase) == true
                || name == "create_child_session" && args["fork"]?.ToString() == "true"
                || SessionWait.Text(args["currentSessionTurnAction"]) is "end_turn" or "wait"
            ))
            throw new InvalidOperationException($"The fast thread can't run {name}; ask the ordinary thread.");
    }
}
