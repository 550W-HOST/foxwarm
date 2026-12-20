using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Storage;

namespace Foxwarm.Terminal;

// The browser pool is shared by administrators for existing PTYs. Members get a private
// index, checked against both the public terminal ID and the initiating Session's Node.
internal sealed record TerminalOwner(string Principal, string NodeId);

internal sealed class TerminalOwners(IStateDocument document)
{
    // Resident Nodes retain detached PTYs across a Main restart. Keep their owner where
    // Main can recover it without requiring a new service protocol on those Nodes.
    private readonly Dictionary<string, TerminalOwner> members = document.ReadText() is { } text
        ? JsonSerializer.Deserialize(text, MainJsonContext.Text.DictionaryStringTerminalOwner)!
        : new(StringComparer.Ordinal);
    private readonly SemaphoreSlim publishing = new(1, 1);

    internal async Task<JsonObject> CreateAsync(TerminalOwner? owner, Func<Task<JsonObject>> create, CancellationToken token)
    {
        if (owner is null)
            return await create();
        // A concurrent list can see the Node descriptor before create has returned its ID.
        // Publish ownership before a list may classify that ID into the administrator pool.
        await publishing.WaitAsync(token);
        try
        {
            var record = await create();
            lock (members)
            {
                members[record["id"]!.GetValue<string>()] = owner;
                if (owner.NodeId != "master") Save();
            }
            return record;
        }
        finally
        {
            publishing.Release();
        }
    }

    internal async Task<JsonObject[]> FilterAsync(TerminalOwner? owner, IReadOnlyList<JsonObject> terminals, CancellationToken token)
    {
        await publishing.WaitAsync(token);
        try
        {
            lock (members)
                return terminals.Where(row => (owner is null || owner.NodeId == row["nodeId"]!.GetValue<string>())
                    && members.GetValueOrDefault(row["id"]!.GetValue<string>()) == owner).ToArray();
        }
        finally
        {
            publishing.Release();
        }
    }

    internal bool Matches(string id, TerminalOwner? owner)
    {
        lock (members)
            return members.GetValueOrDefault(id) == owner;
    }

    internal void Forget(string id)
    {
        lock (members)
            if (members.Remove(id, out var owner) && owner.NodeId != "master")
                Save();
    }

    private void Save() => document.ReplaceText(JsonSerializer.Serialize(
        members.Where(pair => pair.Value.NodeId != "master").ToDictionary(),
        MainJsonContext.Text.DictionaryStringTerminalOwner));
}
