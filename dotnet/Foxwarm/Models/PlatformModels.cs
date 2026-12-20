using System.Text.Json.Nodes;
using Foxwarm.Limits;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed record PlatformModels(
    HostModels Catalog,
    decimal DefaultBudget,
    IReadOnlyDictionary<string, double> MaxContextLimits
)
{
    private double Maximum(ConcreteHostModel model) => MaxContextLimits.GetValueOrDefault(model.Key, model.ContextLimit);

    internal JsonArray PublicModels(HostModels tenant) => new(Catalog.NonAliasOptions.Select(m => (JsonNode?)new JsonObject
    {
        ["key"] = m.Key, ["label"] = m.ModelId.Length == 0 ? m.Key : m.ModelId,
        ["contextLimit"] = tenant.Resolve(m.Key).ContextLimit,
        ["defaultContextLimit"] = m.ContextLimit, ["maxContextLimit"] = Maximum(m),
        ["pricing"] = m.Configuration["pricing"]!.DeepClone(),
        ["webSearch"] = m.Configuration["webSearch"]?["enabled"]?.GetValue<bool>() == true,
        ["imageGeneration"] = m.Configuration["imageGeneration"]?["enabled"]?.GetValue<bool>() == true,
    }).ToArray());

    internal string[] IgnoredContextLimits(JsonObject root) =>
        root["platformContextLimits"] is JsonObject limits
            ? limits.Select(p => p.Key).Except(Catalog.NonAliasOptions.Select(m => m.Key), StringComparer.Ordinal).ToArray()
            : [];

    // Bind each override to one canonical platform leaf before expanding tenant aliases and routes.
    internal Dictionary<string, ConcreteHostModel> TenantEntries(JsonObject root, bool install)
    {
        var leaves = Catalog.NonAliasOptions.ToDictionary(m => m.Key, m => m with { IsPlatform = true }, StringComparer.Ordinal);
        if (root.ContainsKey("platformContextLimits"))
        {
            if (root["platformContextLimits"] is not JsonObject limits)
                throw new InvalidDataException("platformContextLimits must be a mapping of platform model keys to token counts.");
            foreach (var (key, raw) in limits)
            {
                // Retiring a platform model must not prevent unrelated tenant edits.
                if (!leaves.TryGetValue(key, out var leaf))
                    continue;
                var label = $"platformContextLimits.{key}";
                var value = HostModels.PositiveSetting(raw, label);
                var maximum = Maximum(leaf);
                if (value > maximum)
                {
                    var message = $"{label} ({value}) exceeds the platform maximum ({maximum}).";
                    if (install)
                        throw new InvalidDataException(message);
                    Console.Error.WriteLine($"{message} Using {maximum}.");
                    value = maximum;
                }
                var config = leaf.Configuration.DeepClone().AsObject();
                config["contextLimit"] = value;
                leaves[key] = leaf with { ContextLimit = value, Configuration = config };
            }
        }
        return Catalog.Entries.ToDictionary(p => p.Key, p => leaves[p.Value.Key], StringComparer.Ordinal);
    }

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