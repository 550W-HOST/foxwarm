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
        var budget = TenantLimits.ReadUsd(root["defaultWeeklyBudgetUsd"], "platformModels.defaultWeeklyBudgetUsd");
        var document = root.DeepClone().AsObject();
        foreach (var (name, raw) in document["providers"]!.AsObject())
        {
            if (raw is not JsonObject provider || provider.ContainsKey("apiKey") ||
                HostModels.Text(provider, "apiKeyFile") is not { } file || !Path.IsPathFullyQualified(file))
                throw new InvalidDataException($"Platform provider {name} requires an absolute apiKeyFile and no inline apiKey.");
            try
            {
                var key = File.ReadAllText(file).Trim();
                if (key.Length == 0) throw new InvalidDataException($"Empty platform key file: {file}.");
                provider.Remove("apiKeyFile");
                provider["apiKey"] = key;
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                throw new InvalidDataException($"Cannot read platform key file: {file}.");
            }
            // Deployment prices are mandatory even for known models. Never fill a missing
            // tariff from the built-in table or apply a tenant's list-price policy.
            provider["listPrices"] = false;
            foreach (var model in HostModels.Members(provider).OfType<JsonObject>())
                if (model.ContainsKey("apiKey") || model.ContainsKey("apiKeyFile"))
                    throw new InvalidDataException($"Platform keys belong in {name}.apiKeyFile.");
        }
        var parsed = HostModels.Parse(document, new());
        foreach (var leaf in parsed.Options)
        {
            // Every configured rate must be understood before charging a tenant's budget.
            if (leaf.Resolution?.IgnoredPricingFields is { Count: > 0 } fields)
                throw new InvalidDataException(
                    $"Platform model {leaf.Key} has unknown pricing fields: {string.Join(", ", fields)}."
                );
            if (leaf.ProviderType is not ("openai" or "openai-responses"))
                throw new InvalidDataException($"Platform model {leaf.Key} requires OpenAI Responses HTTP.");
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
            var matches = parsed.Options.Where(m => m.ModelId == requested).ToArray();
            if (matches.Length != 1)
                throw new InvalidDataException("platformModels.default must name one platform model.");
            document["default"] = matches[0].Key;
            parsed = HostModels.Parse(document, new());
        }
        return new(parsed, budget);
    }
}