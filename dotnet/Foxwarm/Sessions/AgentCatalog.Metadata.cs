using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class AgentCatalog
{
    internal JsonObject MetadataSnapshot()
    {
        lock (stateGate)
            return (JsonObject)metadata.DeepClone();
    }

    internal bool FrozenForTransfer(string name)
    {
        lock (stateGate)
            return metadata[name] is JsonObject row && row.ContainsKey("transferFreeze");
    }

    internal async Task SetTransferFreezeAsync(string name, JsonObject? freeze)
    {
        ValidateName(name);
        await createGate.WaitAsync();
        try
        {
            if (!Exists(name))
                throw new InvalidDataException($"Agent '{name}' does not exist.");
            var next = MetadataSnapshot();
            var row = next[name] as JsonObject ?? new JsonObject();
            if (JsonNode.DeepEquals(row["transferFreeze"], freeze))
                return;
            next[name] = row;
            if (freeze is null)
                row.Remove("transferFreeze");
            else
                row["transferFreeze"] = freeze.DeepClone();
            try
            {
                AtomicIndexWrite(
                    indexPath,
                    Payload(List().Where(id => id != "main"), next).ToJsonText()
                );
            }
            catch (AuthorityCommittedException)
            {
                lock (stateGate)
                    metadata = next;
                throw;
            }
            lock (stateGate)
                metadata = next;
        }
        finally
        {
            createGate.Release();
        }
    }

    internal string? Inherit(string name)
    {
        lock (stateGate)
            return metadata[name] is JsonObject row ? SessionWait.Text(row["inherit"]) : null;
    }

    internal string[] InheritanceChain(string name) => Chain(name, MetadataSnapshot());

    private static string[] Chain(string name, JsonObject snapshot)
    {
        var chain = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        string? current = name;
        while (!string.IsNullOrEmpty(current))
        {
            if (!seen.Add(current))
            {
                Console.Error.WriteLine(
                    $"Circular Agent inheritance detected for '{name}'; stopping at '{current}'."
                );
                break;
            }
            chain.Insert(0, current);
            current = snapshot[current] is JsonObject row ? SessionWait.Text(row["inherit"]) : null;
        }
        return chain.ToArray();
    }

    // Read-old missing sources contribute no directory contents; public mutations still require an existing Agent.
    internal string SourceDirectory(string name)
    {
        ValidateName(name);
        // Over an Agent store there is no folder: callers address the store instead, and any
        // path built from one would name a directory of the replica.
        if (store is not null)
            throw new InvalidOperationException("Agent files are in the Agent store; there is no Agent folder.");
        return !canonicalLayout && name == "main" ? workspaceRoot : Path.Combine(agentRoot, name);
    }

    internal void ValidateInheritance(string name, string? inherit)
    {
        if (inherit is null)
            return;
        ValidateName(inherit);
        if (name == inherit)
            throw new InvalidDataException("Agent cannot inherit from itself.");
        var source = MetadataSnapshot()[inherit];
        if (!Inheritable(source))
            throw new InvalidDataException(
                $"Agent '{inherit}' is not inheritable and cannot be used as an inherit source."
            );
        if (!Exists(inherit) || !DirectoryExists(inherit))
            throw new InvalidDataException($"Inherited Agent '{inherit}' does not exist.");
        if (InheritanceChain(inherit).Contains(name, StringComparer.Ordinal))
            throw new InvalidDataException("Circular Agent inheritance is not allowed.");
        ValidateCreatorInheritance(name, inherit);
    }

    // `inheritable: false` keeps an Agent's memory out of other Agents' prompts.
    // Only an explicit false blocks inheritance.
    internal static bool Inheritable(JsonNode? row) =>
        !(
            row is JsonObject metadata
            && metadata["inheritable"] is JsonValue value
            && value.TryGetValue<bool>(out var flag)
            && !flag
        );

    internal bool Inheritable(string name) => Inheritable(MetadataSnapshot()[name]);

    /// <summary>Agents whose ongoing inheritance names this Agent as a direct source.</summary>
    internal string[] Inheritors(string name)
    {
        var snapshot = MetadataSnapshot();
        return snapshot
            .Where(pair => pair.Value is JsonObject row && SessionWait.Text(row["inherit"]) == name)
            .Select(pair => pair.Key)
            .Where(Exists)
            .Order(StringComparer.Ordinal)
            .ToArray();
    }

    internal async Task SetInheritableAsync(string name, bool inheritable)
    {
        await createGate.WaitAsync();
        try
        {
            if (!Exists(name))
                throw new InvalidDataException("Agent not found.");
            if (!inheritable && Inheritors(name) is { Length: > 0 } inheritors)
                throw new InvalidDataException(
                    $"Agent '{name}' is inherited by {string.Join(", ", inheritors)}; change their inheritance first."
                );
            var next = MetadataSnapshot();
            var row = next[name] as JsonObject ?? new JsonObject();
            next[name] = row;
            if (inheritable)
                row.Remove("inheritable");
            else
                row["inheritable"] = false;
            try
            {
                AtomicIndexWrite(Payload(List().Where(id => id != "main"), next).ToJsonText()
                );
            }
            catch (AuthorityCommittedException)
            {
                lock (stateGate)
                    metadata = next;
                throw;
            }
            lock (stateGate)
                metadata = next;
        }
        finally
        {
            createGate.Release();
        }
    }

    // The Agent an inheritance argument names: trimmed, blank meaning none. create_agent,
    // set_agent_inherit and the operation plan (`inherited:<arg>`) all use it.
    internal static string? InheritName(string? argument) =>
        string.IsNullOrWhiteSpace(argument) ? null : argument.Trim();

    internal async Task SetInheritAsync(string name, string? inherit)
    {
        ValidateName(name);
        await createGate.WaitAsync();
        try
        {
            if (!Exists(name))
                throw new InvalidDataException($"Agent '{name}' does not exist.");
            ValidateInheritance(name, inherit);
            var next = MetadataSnapshot();
            var row = next[name] as JsonObject ?? new JsonObject();
            next[name] = row;
            if (inherit is null)
                row.Remove("inherit");
            else
                row["inherit"] = inherit;
            try
            {
                AtomicIndexWrite(Payload(List().Where(id => id != "main"), next).ToJsonText()
                );
            }
            catch (AuthorityCommittedException)
            {
                lock (stateGate)
                    metadata = next;
                throw;
            }
            lock (stateGate)
                metadata = next;
        }
        finally
        {
            createGate.Release();
        }
    }

    // The Agent's `review` settings (memory and skill proposals), or an empty object. Like
    // defaultNode, they belong to the Agent itself and are not inherited.
    internal JsonObject ReviewSettings(string name)
    {
        lock (stateGate)
            return metadata[name] is JsonObject row && row["review"] is JsonObject review
                ? (JsonObject)review.DeepClone()
                : new JsonObject();
    }

    internal async Task SetReviewSettingsAsync(string name, JsonObject? review)
    {
        ValidateName(name);
        await createGate.WaitAsync();
        try
        {
            if (!Exists(name))
                throw new InvalidDataException($"Agent '{name}' does not exist.");
            var next = MetadataSnapshot();
            var row = next[name] as JsonObject ?? new JsonObject();
            next[name] = row;
            if (review is null || review.Count == 0)
                row.Remove("review");
            else
                row["review"] = review.DeepClone();
            try
            {
                AtomicIndexWrite(
                    indexPath,
                    Payload(List().Where(id => id != "main"), next).ToJsonText()
                );
            }
            catch (AuthorityCommittedException)
            {
                lock (stateGate)
                    metadata = next;
                throw;
            }
            lock (stateGate)
                metadata = next;
        }
        finally
        {
            createGate.Release();
        }
    }

    private JsonObject Payload(IEnumerable<string> names, JsonObject metadata) =>
        canonicalLayout
            ? metadata
            : new()
            {
                ["version"] = 2,
                ["agents"] = new JsonArray(
                    names.Select(name => (JsonNode?)JsonValue.Create(name)).ToArray()
                ),
                ["metadata"] = metadata,
            };
}
