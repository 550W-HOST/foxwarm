namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal Task<(bool Changed, string? Previous, string? Current)> CommitNodeAsync(
        string? value,
        bool clearCwd = true,
        bool own = false,
        Func<bool>? condition = null,
        string? initialCwd = null
    ) => CommitPlacementAsync("currentNode", value, clearCwd, skipUnchanged: false, condition, own, initialCwd);
}
