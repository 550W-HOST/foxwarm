using System.Text.Json.Nodes;

namespace Foxwarm.Nodes;

/// <summary>
/// The Provider Node descriptors one tool call has resolved. A call discovers each Provider Node
/// it touches once, at its start, and reuses that descriptor for tool resolution, authorization
/// and its file or exec target. The next call discovers again; nothing here outlives its call.
/// </summary>
internal sealed class ToolCallResolution
{
    private readonly Lock gate = new();
    private readonly Dictionary<
        (NodeProviderRegistry Owner, string Node),
        JsonObject?
    > descriptors = [];

    /// <summary>Set once the call has waited: it must not decide from a cached inventory.</summary>
    internal bool Fresh { get; private set; }

    internal ToolCallResolution(bool fresh = false) => Fresh = fresh;

    internal bool TryGet(NodeProviderRegistry owner, string node, out JsonObject? descriptor)
    {
        lock (gate)
            return descriptors.TryGetValue((owner, node), out descriptor);
    }

    internal void Record(NodeProviderRegistry owner, string node, JsonObject? descriptor)
    {
        lock (gate)
            descriptors[(owner, node)] = descriptor;
    }

    internal void Forget(NodeProviderRegistry owner, string node)
    {
        lock (gate)
            descriptors.Remove((owner, node));
    }

    /// <summary>Drops every descriptor, so the call's later steps list again.</summary>
    internal void Clear()
    {
        lock (gate)
        {
            descriptors.Clear();
            Fresh = true;
        }
    }
}

internal sealed partial class NodeProviderRegistry
{
    private static readonly AsyncLocal<ToolCallResolution?> toolCall = new();

    /// <summary>Makes <paramref name="resolution"/> the current tool call's until disposed.</summary>
    internal static IDisposable EnterToolCall(ToolCallResolution resolution)
    {
        var previous = toolCall.Value;
        toolCall.Value = resolution;
        return new ToolCallScope(previous);
    }

    /// <summary>
    /// A call that waited (for an approval, for example) discovers its Nodes again before its effect.
    /// </summary>
    internal static void ForgetToolCallResolution() => toolCall.Value?.Clear();

    private sealed class ToolCallScope(ToolCallResolution? previous) : IDisposable
    {
        public void Dispose() => toolCall.Value = previous;
    }

    // Every fresh exact discovery inside a tool call becomes that call's descriptor; a failed one
    // leaves the call without one, so its next step discovers again.
    private void RecordToolCall(string id, JsonObject? descriptor) =>
        toolCall.Value?.Record(this, id, descriptor);

    private void ForgetToolCall(string id) => toolCall.Value?.Forget(this, id);

    /// <summary>
    /// The descriptor the current tool call already resolved for this Provider Node, or a fresh
    /// discovery. Outside a tool call this is <see cref="ResolveAsync"/>.
    /// </summary>
    private async Task<JsonObject?> ResolveForToolCallAsync(string id, CancellationToken token)
    {
        if (
            IsProviderNode(id)
            && toolCall.Value is { } call
            && call.TryGet(this, id, out var descriptor)
        )
            return descriptor;
        return await ResolveAsync(id, token, fresh: toolCall.Value?.Fresh == true);
    }

    /// <summary>Tool resolution's refresh of a Node capability target, once per tool call.</summary>
    internal async Task RefreshForToolCallAsync(string id, CancellationToken token)
    {
        if (IsProviderNode(id))
            _ = await ResolveForToolCallAsync(id, token);
    }
}
