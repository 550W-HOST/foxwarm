using System.Text.Json.Nodes;
using Foxwarm.Limits;
using Foxwarm.Models;

namespace Foxwarm.Hosted;

internal static class PlatformModelCatalog
{
    internal static PlatformModels Read(JsonNode? value)
    {
        if (value is not JsonObject root || root["providers"] is not JsonObject { Count: > 0 })
            throw new InvalidDataException("platformModels requires a nonempty providers object.");
        if (root.ContainsKey("apiKey"))
            throw new InvalidDataException("platformModels forbids inline apiKey; use apiKeyFile on providers or models.");
        var budget = TenantLimits.ReadUsd(root["defaultWeeklyBudgetUsd"], "platformModels.defaultWeeklyBudgetUsd");
        var document = root.DeepClone().AsObject();
        var maxima = new Dictionary<string, double>(StringComparer.Ordinal);
        foreach (var (name, raw) in document["providers"]!.AsObject())
        {
            if (raw is JsonValue alias && alias.TryGetValue<string>(out _))
                continue; // HostModels.Parse resolves and validates string aliases.
            if (raw is not JsonObject provider)
                throw new InvalidDataException($"Platform provider {name} must be an object or alias string.");
            LoadKey(provider, $"Platform provider {name}");
            // Deployment prices are mandatory even for known models. Never fill a missing
            // tariff from the built-in table or apply a tenant's list-price policy.
            provider["listPrices"] = false;
            var providerMax = Maximum(provider, name);
            var members = HostModels.Members(provider);
            if (members.Length == 0 && providerMax is { } max)
                maxima[name] = max;
            foreach (var item in members)
            {
                var model = item as JsonObject;
                var id = model is null ? item?.ToString() : HostModels.Text(model, "id")?.Trim();
                var key = name + "/" + id;
                if (model is not null)
                    LoadKey(model, $"Platform model {key}");
                if ((Maximum(model, key) ?? providerMax) is { } limit)
                    maxima[key] = limit;
            }
        }
        var parsed = HostModels.Parse(document, new());
        foreach (var leaf in parsed.NonAliasOptions)
        {
            if (maxima.TryGetValue(leaf.Key, out var max) && max < leaf.ContextLimit)
                throw new InvalidDataException($"Platform model {leaf.Key} contextLimit exceeds maxContextLimit ({max}).");
            // Every configured rate must be understood before charging a tenant's budget.
            if (leaf.Resolution?.IgnoredPricingFields is { Count: > 0 } fields)
                throw new InvalidDataException(
                    $"Platform model {leaf.Key} has unknown pricing fields: {string.Join(", ", fields)}."
                );
            if (leaf.ProviderType is not ("openai" or "openai-responses"))
                throw new InvalidDataException($"Platform model {leaf.Key} requires OpenAI Responses HTTP.");
            if (leaf.UsesChatGptPlan)
                throw new InvalidDataException($"Platform model {leaf.Key} can't use a ChatGPT plan.");
            if (leaf.Token.Length == 0)
                throw new InvalidDataException($"Platform model {leaf.Key} requires apiKeyFile on the model or its provider.");
            if (leaf.Configuration["pricing"] is not JsonObject prices)
                throw new InvalidDataException($"Platform model {leaf.Key} requires pricing.");
            foreach (var band in new[] { prices, prices["longContext"] as JsonObject })
                if (band is not null && (!band.ContainsKey("cacheWrite") || !band.ContainsKey("cacheWrite12h")))
                    throw new InvalidDataException($"Platform model {leaf.Key} requires cacheWrite and cacheWrite12h in each pricing band.");
            if (leaf.Configuration["webSearch"]?["enabled"]?.GetValue<bool>() == true && !prices.ContainsKey("webSearchPerCall"))
                throw new InvalidDataException($"Platform model {leaf.Key} requires pricing.webSearchPerCall for webSearch.");
            if (leaf.Configuration["imageGeneration"] is JsonObject image && image["enabled"]?.GetValue<bool>() == true)
            {
                if (ImageGenerationRequests.UsesImagesApi(image))
                    throw new InvalidDataException($"Platform model {leaf.Key} requires the Responses imageGeneration tool.");
                if (image["model"] is null || prices["imageGeneration"] is null)
                    throw new InvalidDataException($"Platform model {leaf.Key} requires imageGeneration.model and its pricing.imageGeneration tariff.");
            }
            if (leaf.Configuration["extraFields"]?["tools"] is JsonArray tools &&
                tools.Any(tool => tool is not JsonObject t || HostModels.Text(t, "type") != "function"))
                throw new InvalidDataException($"Platform model {leaf.Key} cannot price extraFields.tools with hosted tools.");
        }
        var requested = HostModels.Text(root, "default");
        if (requested is null || !parsed.Contains(requested))
        {
            var matches = parsed.NonAliasOptions.Where(m => m.ModelId == requested).ToArray();
            if (matches.Length != 1)
                throw new InvalidDataException("platformModels.default must name one platform model.");
            document["default"] = matches[0].Key;
            parsed = HostModels.Parse(document, new());
        }
        return new(parsed, budget, maxima);
    }

    private static double? Maximum(JsonObject? scope, string key) =>
        scope?.ContainsKey("maxContextLimit") == true
            ? HostModels.PositiveSetting(scope["maxContextLimit"], $"Platform {key}.maxContextLimit")
            : null;

    private static void LoadKey(JsonObject scope, string label)
    {
        if (scope.ContainsKey("apiKey"))
            throw new InvalidDataException($"{label} forbids inline apiKey; use apiKeyFile.");
        if (!scope.ContainsKey("apiKeyFile"))
            return;
        if (HostModels.Text(scope, "apiKeyFile") is not { } file || !Path.IsPathFullyQualified(file))
            throw new InvalidDataException($"{label} requires an absolute apiKeyFile.");
        try
        {
            var key = File.ReadAllText(file).Trim();
            if (key.Length == 0)
                throw new InvalidDataException($"{label} has an empty apiKeyFile: {file}.");
            scope.Remove("apiKeyFile");
            scope["apiKey"] = key;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            throw new InvalidDataException($"{label} cannot read apiKeyFile: {file}.");
        }
    }
}