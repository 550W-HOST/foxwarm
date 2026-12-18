using System.Text.Json.Nodes;
using Foxwarm.Limits;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed record PlatformModels(HostModels Catalog, decimal DefaultBudget)
{
    internal JsonArray PublicModels() => new(Catalog.Options.Select(m => (JsonNode?)new JsonObject
    {
        ["key"] = m.Key, ["label"] = m.ModelId.Length == 0 ? m.Key : m.ModelId,
        ["contextLimit"] = m.ContextLimit, ["pricing"] = m.Configuration["pricing"]!.DeepClone(),
        ["webSearch"] = m.Configuration["webSearch"]?["enabled"]?.GetValue<bool>() == true,
        ["imageGeneration"] = m.Configuration["imageGeneration"]?["enabled"]?.GetValue<bool>() == true,
    }).ToArray());

    // Inspect the tenant document before secret resolution. During rolling deployment keep its
    // noncolliding leaves and route references, but never let it replace an operator's entry.
    internal IReadOnlyList<string> RemoveCollisions(JsonObject root, bool install)
    {
        if ((root["providers"] ?? root["models"]) is not JsonObject providers) return [];
        var reserved = Catalog.Options.Select(m => m.ProviderKey).Concat(Catalog.Entries.Select(p => p.Key))
            .ToHashSet(StringComparer.Ordinal);
        var collisions = new SortedSet<string>(StringComparer.Ordinal);
        foreach (var (key, raw) in providers.ToArray())
        {
            var providerCollision = reserved.Contains(key);
            if (providerCollision) collisions.Add(key);
            if (raw is not JsonObject provider || HostModels.Members(provider) is not { Length: > 0 } members)
            {
                if (providerCollision) providers.Remove(key);
                continue;
            }
            var retained = new JsonArray();
            foreach (var item in members)
            {
                var id = item is JsonObject obj ? HostModels.Text(obj, "id")?.Trim() : SessionWait.Text(item);
                var name = key + "/" + id;
                if (reserved.Contains(name)) collisions.Add(name);
                else retained.Add(item?.DeepClone());
            }
            if (retained.Count == 0) providers.Remove(key);
            else if (retained.Count != members.Length) provider["models"] = retained;
        }
        if (install && collisions.Count != 0)
            throw new InvalidDataException("Reserved platform model or provider name: " + string.Join(", ", collisions) + ".");
        return collisions.ToArray();
    }
}