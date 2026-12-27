using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Tools;

// A parallel script can select a Node and use it in its next subcall before its
// siblings finish. Only the changes it made participate in model-order replay.
internal sealed class ParallelScriptPlacement(SessionOwner owner, string node, string? cwd)
{
    internal ToolScriptDetach? Detach { get; set; }
    private bool selected;
    private string? selection;
    private bool changedCwd;
    private readonly TaskCompletionSource published = new(TaskCreationOptions.RunContinuationsAsynchronously);

    internal static ParallelScriptPlacement? For(SessionOwner owner) =>
        ToolApprovalScope.Current is { ScriptPlacement: { } script } scope && ReferenceEquals(scope.Owner, owner)
            ? script : null;

    // Decide() holds this same gate at the hand-off. A subcall already running then
    // either contributes to the snapshot or updates live state after publication.
    internal (string Node, string? Cwd)? Current
    {
        get
        {
            lock (Detach!.Gate)
                return Detach.Detached ? null : (node, cwd);
        }
    }

    internal Task Published => published.Task;
    internal void AbandonPublication() => published.TrySetResult();

    internal async Task<bool> SelectAsync(string? value)
    {
        lock (Detach!.Gate)
            if (!Detach.Detached)
            {
                selected = true;
                selection = value;
                node = value ?? "master";
                cwd = null;
                return true;
            }
        await Published;
        return false;
    }

    internal async Task<(bool Local, string? Previous)> ChangeDirectoryAsync(string target, string value)
    {
        lock (Detach!.Gate)
            if (!Detach.Detached)
            {
                var previous = cwd;
                if (target != node || previous == value)
                    return (true, value);
                changedCwd = true;
                cwd = value;
                return (true, previous);
            }
        await Published;
        return (false, null);
    }

    internal async Task PublishAsync(SessionManager sessions, FastThreadRun? fast)
    {
        try
        {
            if (fast is not null)
            {
                // Fast threads cannot select a Node, and own their cwd independently.
                if (changedCwd)
                    fast.ChangeDirectory(node, cwd!);
            }
            else if (selected)
                await owner.Entry.SaveLane.CommitNodeAsync(selection, own: true, initialCwd: cwd);
            else if (changedCwd)
                await sessions.UpdateProviderExecCwdAsync(owner, node, cwd!, own: true);
        }
        finally
        {
            published.TrySetResult();
        }
    }
}
