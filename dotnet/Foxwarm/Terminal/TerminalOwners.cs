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

    internal void Record(string id, TerminalOwner? owner)
    {
        if (owner is null) return;
        lock (members)
        {
            members[id] = owner;
            if (owner.NodeId != "master") Save();
        }
    }

    internal JsonObject[] Filter(TerminalOwner? owner, IReadOnlyList<JsonObject> terminals)
    {
        lock (members)
            return terminals.Where(row => (owner is null || owner.NodeId == row["nodeId"]!.GetValue<string>())
                && members.GetValueOrDefault(row["id"]!.GetValue<string>()) == owner).ToArray();
    }

    // Only a successful list is authoritative, and only for IDs known before the call.
    internal HashSet<string> KnownIds(string nodeId)
    {
        lock (members)
            return members.Where(pair => pair.Value.NodeId == nodeId).Select(pair => pair.Key).ToHashSet();
    }

    internal void ForgetMissing(HashSet<string> missing)
    {
        if (missing.Count == 0) return;
        lock (members)
        {
            foreach (var id in missing) members.Remove(id);
            Save();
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
