namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal Task<(bool Changed, string? Previous, string? Current)> CommitNodeAsync(
        string? value,
        bool clearCwd = true,
        bool own = false
    ) => CommitPlacementAsync("currentNode", value, clearCwd, skipUnchanged: false, own: own);
}
