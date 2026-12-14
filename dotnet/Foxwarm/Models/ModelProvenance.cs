using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed record ResolvedFieldProvenance(
    JsonNode? Value,
    string Source,
    JsonNode? BuiltinValue = null,
    string? BuiltinSource = null,
    JsonNode? FallbackValue = null,
    string? FallbackSource = null
)
{
    internal JsonObject ToJson()
    {
        var result = new JsonObject
        {
            ["value"] = Value?.DeepClone(),
            ["source"] = Source,
        };
        if (BuiltinValue is not null)
        {
            result["builtin"] = BuiltinValue.DeepClone();
            if (BuiltinSource is not null)
                result["builtinSource"] = BuiltinSource;
        }
        return result;
    }
}

internal sealed record ModelSuggestion(string Field, JsonNode Value, string Source)
{
    internal JsonObject ToJson() =>
        new()
        {
            ["field"] = Field,
            ["value"] = Value.DeepClone(),
            ["source"] = Source,
        };
}

internal sealed record ModelResolutionInfo(
    KnownModelMatch Match,
    KnownServiceRow? EndpointService,
    string? DeclaredServiceId,
    IReadOnlyDictionary<string, ResolvedFieldProvenance> Fields,
    IReadOnlyList<ModelSuggestion> Suggestions,
    IReadOnlyList<string> Warnings
);

internal static class ModelEffectivePreview
{
    private static readonly string[] BuiltinFactFields =
    [
        "contextLimit",
        "maxOutput",
        "imageInput",
        "audioInput",
        "effort",
        "pricing",
        MessageEffort.Option,
        "historyReasoningField",
    ];

    private static readonly string[] RedundantCheckFields =
    [
        "contextLimit",
        "maxOutput",
        "imageInput",
        "audioInput",
        "effort",
        "pricing",
        MessageEffort.Option,
        "historyReasoningField",
        "providerImageOutputFormat",
        "asyncCompact",
        "disallowEmptyResponse",
        "idleCompactMinutes",
        "idleCompactMinContextPercent",
    ];

    internal static JsonObject Build(
        JsonObject rawRoot,
        HostModels catalog,
        KnownModels? knownModels = null
    )
    {
        var known = knownModels ?? KnownModels.Default;
        var providersMap = (rawRoot["providers"] ?? rawRoot["models"]) as JsonObject ?? new JsonObject();
        var defaults = rawRoot["defaults"] as JsonObject ?? new JsonObject();
        var concreteLeaves = catalog
            .Entries.Select(pair => pair.Value)
            .Where(model => !model.IsVirtual)
            .DistinctBy(model => model.Key)
            .ToDictionary(model => model.Key, StringComparer.Ordinal);

        var providersJson = new JsonObject();
        var modelsJson = new JsonArray();
        var redundant = new JsonArray();

        foreach (var (providerKey, rawEntry) in providersMap)
        {
            if (rawEntry is JsonValue aliasValue && aliasValue.TryGetValue<string>(out var target))
            {
                var resolvedTarget = catalog.Contains(providerKey)
                    ? catalog.Resolve(providerKey).Key
                    : target.Trim();
                providersJson[providerKey] = new JsonObject
                {
                    ["kind"] = "alias",
                    ["target"] = resolvedTarget,
                };
                continue;
            }
            if (rawEntry is not JsonObject providerObj)
                continue;
            var resolvedProviderLeaves = concreteLeaves
                .Values.Where(leaf => leaf.ProviderKey == providerKey)
                .ToArray();
            if (resolvedProviderLeaves.Length == 0 && catalog.Contains(providerKey))
            {
                var virt = catalog.Resolve(providerKey);
                providersJson[providerKey] = new JsonObject
                {
                    ["kind"] = "virtual",
                    ["providerType"] = virt.ProviderType,
                    ["targets"] = new JsonArray(
                        virt.Targets.Select(t => (JsonNode?)JsonValue.Create(t)).ToArray()
                    ),
                };
                continue;
            }
            var sample = resolvedProviderLeaves.FirstOrDefault();
            if (sample is null)
                continue;
            var info = sample.Resolution;
            var missing = catalog.MissingSecrets.TryGetValue(providerKey, out var missingList)
                ? missingList
                : [];
            var endpointService = info?.EndpointService;
            providersJson[providerKey] = new JsonObject
            {
                ["kind"] = "concrete",
                ["service"] = endpointService?.Id,
                ["serviceDeclared"] = info?.DeclaredServiceId,
                ["providerType"] = sample.ProviderType,
                ["baseUrl"] = sample.BaseUrl,
                ["supports"] = new JsonArray(
                    (endpointService?.Supports ?? [])
                        .Select(s => (JsonNode?)JsonValue.Create(s))
                        .ToArray()
                ),
                ["requiresKey"] = endpointService?.RequiresKey == true,
                ["hasKey"] = sample.Token.Trim().Length > 0,
                ["keyPlaceholder"] = ModelApiKeys.IsPlaceholder(sample.Token),
                ["missingSecrets"] = new JsonArray(
                    missing.Select(m => (JsonNode?)JsonValue.Create(m)).ToArray()
                ),
            };

            // Emit leaf entries in configured order.
            var members = HostModels.Members(providerObj);
            if (members.Length == 0)
            {
                if (concreteLeaves.TryGetValue(providerKey, out var leaf))
                {
                    modelsJson.Add(LeafJson(leaf));
                    CollectModelRedundant(redundant, providerKey, "", providerObj, null, leaf);
                }
            }
            else
            {
                var leafPairs = new List<(JsonObject? RawModel, ConcreteHostModel Leaf)>();
                foreach (var member in members)
                {
                    var item = member as JsonObject;
                    var id = item is null
                        ? SessionWait.Text(member) ?? ""
                        : HostModels.Text(item, "id")?.Trim() ?? "";
                    var key = providerKey + "/" + id;
                    if (!concreteLeaves.TryGetValue(key, out var leaf))
                        continue;
                    modelsJson.Add(LeafJson(leaf));
                    leafPairs.Add((item, leaf));
                    if (item is not null)
                        CollectModelRedundant(redundant, providerKey, id, providerObj, item, leaf);
                }
                CollectProviderRedundant(redundant, providerKey, providerObj, leafPairs);
            }
        }

        var hasMatchedModel = concreteLeaves.Values.Any(leaf =>
            leaf.Resolution?.Match.Model is not null || leaf.Resolution?.Match.Family is not null
        );
        var defaultsShadowing = new JsonArray();
        if (hasMatchedModel)
        {
            foreach (var field in BuiltinFactFields)
                if (defaults.ContainsKey(field))
                    defaultsShadowing.Add((JsonNode?)JsonValue.Create(field));
        }

        return new JsonObject
        {
            ["asOf"] = known.AsOf,
            ["defaultKey"] = catalog.DefaultKey,
            ["providers"] = providersJson,
            ["models"] = modelsJson,
            ["redundant"] = redundant,
            ["defaultsShadowing"] = defaultsShadowing,
        };
    }

    private static JsonObject LeafJson(ConcreteHostModel leaf)
    {
        var info = leaf.Resolution;
        var fieldsJson = new JsonObject();
        if (info is not null)
            foreach (var (fieldName, provenance) in info.Fields)
                fieldsJson[fieldName] = provenance.ToJson();
        var result = new JsonObject
        {
            ["key"] = leaf.Key,
            ["providerKey"] = leaf.ProviderKey,
            ["modelId"] = leaf.ModelId,
            ["upstreamModelId"] = leaf.UpstreamModelId,
            ["displayName"] = leaf.DisplayName,
            ["match"] = (info?.Match ?? KnownModelMatch.None).ToJson(),
            ["fields"] = fieldsJson,
            ["suggestions"] = new JsonArray(
                (info?.Suggestions ?? []).Select(s => (JsonNode?)s.ToJson()).ToArray()
            ),
            ["warnings"] = new JsonArray(
                (info?.Warnings ?? []).Select(w => (JsonNode?)JsonValue.Create(w)).ToArray()
            ),
        };
        return result;
    }

    private static void CollectModelRedundant(
        JsonArray redundant,
        string providerKey,
        string modelId,
        JsonObject providerObj,
        JsonObject? modelObj,
        ConcreteHostModel leaf
    )
    {
        var scope = modelObj ?? providerObj;
        var scopeName = modelObj is not null ? "model" : "provider";
        var info = leaf.Resolution;
        if (info is null)
            return;

        foreach (var field in RedundantCheckFields)
        {
            if (!scope.ContainsKey(field))
                continue;
            if (field == "effort")
            {
                if (scope["effort"] is not JsonObject rawEffort)
                    continue;
                if (
                    TryGetFallback(info, "effort.allowed", scopeName, out var fallbackAllowed, out var allowedSrc)
                    && TryGetFallback(info, "effort.default", scopeName, out var fallbackDefault, out var defaultSrc)
                )
                {
                    var allowedMatch =
                        !rawEffort.ContainsKey("allowed")
                        || JsonEqual(
                            CanonicalEffortArray(rawEffort["allowed"]),
                            fallbackAllowed
                        );
                    var defaultMatch =
                        !rawEffort.ContainsKey("default")
                        || JsonEqual(rawEffort["default"], fallbackDefault);
                    if (allowedMatch && defaultMatch)
                        redundant.Add(
                            RedundantEntry(
                                scopeName,
                                providerKey,
                                modelId,
                                field,
                                rawEffort,
                                new JsonObject
                                {
                                    ["allowed"] = fallbackAllowed?.DeepClone(),
                                    ["default"] = fallbackDefault?.DeepClone(),
                                },
                                rawEffort.ContainsKey("allowed") ? allowedSrc : defaultSrc
                            )
                        );
                }
                continue;
            }
            if (field == "pricing")
            {
                if (
                    scope["pricing"] is JsonObject rawPricing
                    && info.Fields.TryGetValue("pricing", out var priceProv)
                    && priceProv.Source == scopeName
                    && priceProv.FallbackValue is JsonObject fallbackPrice
                    && BasePricesMatch(rawPricing, fallbackPrice)
                )
                {
                    var entry = RedundantEntry(
                        scopeName,
                        providerKey,
                        modelId,
                        field,
                        rawPricing,
                        fallbackPrice,
                        priceProv.FallbackSource ?? "builtin"
                    );
                    if (
                        fallbackPrice.ContainsKey("longContext")
                        && !rawPricing.ContainsKey("longContext")
                    )
                        entry["note"] = "Built-in pricing adds a long-context rate.";
                    redundant.Add(entry);
                }
                continue;
            }
            if (!TryGetFallback(info, field, scopeName, out var fallbackValue, out var fallbackSource))
                continue;
            if (JsonEqual(scope[field], fallbackValue))
                redundant.Add(
                    RedundantEntry(
                        scopeName,
                        providerKey,
                        modelId,
                        field,
                        scope[field],
                        fallbackValue,
                        fallbackSource
                    )
                );
        }
    }

    private static void CollectProviderRedundant(
        JsonArray redundant,
        string providerKey,
        JsonObject providerObj,
        IReadOnlyList<(JsonObject? RawModel, ConcreteHostModel Leaf)> leaves
    )
    {
        if (leaves.Count == 0)
            return;
        foreach (var field in RedundantCheckFields)
        {
            if (field == "pricing" || !providerObj.ContainsKey(field))
                continue;
            if (field == "effort")
            {
                if (providerObj["effort"] is not JsonObject rawEffort)
                    continue;
                var allMatch = true;
                string? source = null;
                foreach (var (rawModel, leaf) in leaves)
                {
                    if (rawModel?.ContainsKey("effort") == true)
                        continue;
                    if (
                        leaf.Resolution is not { } info
                        || !TryGetFallback(info, "effort.allowed", "provider", out var fbAllowed, out var fbAllowedSrc)
                        || !TryGetFallback(info, "effort.default", "provider", out var fbDefault, out var fbDefaultSrc)
                    )
                    {
                        allMatch = false;
                        break;
                    }
                    if (
                        (rawEffort.ContainsKey("allowed") && !JsonEqual(CanonicalEffortArray(rawEffort["allowed"]), fbAllowed))
                        || (rawEffort.ContainsKey("default") && !JsonEqual(rawEffort["default"], fbDefault))
                    )
                    {
                        allMatch = false;
                        break;
                    }
                    source ??= rawEffort.ContainsKey("allowed") ? fbAllowedSrc : fbDefaultSrc;
                }
                if (allMatch && source is not null)
                    redundant.Add(
                        RedundantEntry("provider", providerKey, null, field, rawEffort, null, source)
                    );
                continue;
            }
            var everyLeafMatches = true;
            string? matchedSource = null;
            JsonNode? matchedFallback = null;
            foreach (var (rawModel, leaf) in leaves)
            {
                if (rawModel?.ContainsKey(field) == true)
                    continue;
                if (
                    leaf.Resolution is not { } info
                    || !TryGetFallback(info, field, "provider", out var fallbackValue, out var fallbackSource)
                    || !JsonEqual(providerObj[field], fallbackValue)
                )
                {
                    everyLeafMatches = false;
                    break;
                }
                matchedSource ??= fallbackSource;
                matchedFallback ??= fallbackValue;
            }
            if (everyLeafMatches && matchedSource is not null)
                redundant.Add(
                    RedundantEntry(
                        "provider",
                        providerKey,
                        null,
                        field,
                        providerObj[field],
                        matchedFallback,
                        matchedSource
                    )
                );
        }
    }

    private static bool TryGetFallback(
        ModelResolutionInfo info,
        string field,
        string scopeBeingRemoved,
        out JsonNode? fallbackValue,
        out string fallbackSource
    )
    {
        fallbackValue = null;
        fallbackSource = "standard";
        if (!info.Fields.TryGetValue(field, out var prov))
            return false;
        // Only check settings that are actually supplied by this scope.
        if (prov.Source != scopeBeingRemoved)
            return false;
        if (prov.FallbackSource is null)
            return false;
        fallbackValue = prov.FallbackValue;
        fallbackSource = prov.FallbackSource;
        return true;
    }

    private static JsonNode? StandardDefaultValue(string field) =>
        field switch
        {
            "contextLimit" => JsonValue.Create(200000d),
            "maxOutput" => JsonValue.Create(32768d),
            "imageInput" => JsonValue.Create(true),
            "audioInput" => JsonValue.Create(false),
            MessageEffort.Option => JsonValue.Create(false),
            "historyReasoningField" => JsonValue.Create("reasoning_content"),
            "providerImageOutputFormat" => JsonValue.Create("webp"),
            "asyncCompact" => JsonValue.Create(true),
            "disallowEmptyResponse" => JsonValue.Create(false),
            "idleCompactMinutes" => JsonValue.Create(0d),
            "idleCompactMinContextPercent" => JsonValue.Create(0.5d),
            "effort.allowed" => new JsonArray(
                HostModels.Efforts.Select(e => (JsonNode?)JsonValue.Create(e)).ToArray()
            ),
            "effort.default" => JsonValue.Create("high"),
            _ => null,
        };

    private static JsonArray? CanonicalEffortArray(JsonNode? node)
    {
        if (node is not JsonArray arr)
            return null;
        var set = arr.Select(SessionWait.Text).Where(v => v is not null).ToHashSet(StringComparer.Ordinal);
        return new JsonArray(
            HostModels.Efforts.Where(set.Contains).Select(v => (JsonNode?)JsonValue.Create(v)).ToArray()
        );
    }

    private static bool BasePricesMatch(JsonObject user, JsonObject builtin)
    {
        foreach (var key in new[] { "input", "cached", "output" })
            if (!JsonEqual(user[key], builtin[key]))
                return false;
        if (user.ContainsKey("longContext"))
        {
            if (
                user["longContext"] is not JsonObject uLc
                || builtin["longContext"] is not JsonObject bLc
            )
                return false;
            foreach (var key in new[] { "above", "input", "cached", "output" })
                if (!JsonEqual(uLc[key], bLc[key]))
                    return false;
        }
        return true;
    }

    private static bool JsonEqual(JsonNode? left, JsonNode? right)
    {
        if (left is null && right is null)
            return true;
        if (left is null || right is null)
            return false;
        if (SessionWait.Number(left) is double ln && SessionWait.Number(right) is double rn)
            return Math.Abs(ln - rn) < 1e-12;
        if (left is JsonArray la && right is JsonArray ra)
            return la.Count == ra.Count && la.Zip(ra).All(pair => JsonEqual(pair.First, pair.Second));
        if (left is JsonObject lo && right is JsonObject ro)
            return lo.Count == ro.Count
                && lo.All(pair => ro.ContainsKey(pair.Key) && JsonEqual(pair.Value, ro[pair.Key]));
        return JsonNode.DeepEquals(left, right);
    }

    private static JsonObject RedundantEntry(
        string scope,
        string providerKey,
        string? modelId,
        string field,
        JsonNode? value,
        JsonNode? fallback,
        string fallbackSource
    )
    {
        var result = new JsonObject
        {
            ["scope"] = scope,
            ["providerKey"] = providerKey,
            ["field"] = field,
            ["value"] = value?.DeepClone(),
            ["fallbackSource"] = fallbackSource,
        };
        if (!string.IsNullOrEmpty(modelId))
            result["modelId"] = modelId;
        if (fallback is not null)
            result["fallback"] = fallback.DeepClone();
        return result;
    }
}
