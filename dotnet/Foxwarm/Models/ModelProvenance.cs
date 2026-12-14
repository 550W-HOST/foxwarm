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
        KnownModels? knownModels = null,
        JsonObject? resolvedRoot = null,
        JsonObject? resolvedApp = null
    )
    {
        var known = knownModels ?? KnownModels.Default;
        var providersMap =
            (rawRoot["providers"] ?? rawRoot["models"]) as JsonObject ?? new JsonObject();
        var defaults = rawRoot["defaults"] as JsonObject ?? new JsonObject();
        var concreteLeaves = ConcreteLeafMap(catalog);

        var providersJson = new JsonObject();
        var modelsJson = new JsonArray();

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
                ["baseUrl"] = SanitizeDisplayUrl(sample.BaseUrl),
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

            var members = HostModels.Members(providerObj);
            if (members.Length == 0)
            {
                if (concreteLeaves.TryGetValue(providerKey, out var leaf))
                    modelsJson.Add(LeafJson(leaf));
            }
            else
            {
                foreach (var member in members)
                {
                    var item = member as JsonObject;
                    var id = item is null
                        ? SessionWait.Text(member) ?? ""
                        : HostModels.Text(item, "id")?.Trim() ?? "";
                    var key = providerKey + "/" + id;
                    if (concreteLeaves.TryGetValue(key, out var leaf))
                        modelsJson.Add(LeafJson(leaf));
                }
            }
        }

        // Report only root `defaults` fields that actually hide a built-in/family value on at least
        // one concrete leaf (respecting endpoint gating and protocol support via FallbackSource).
        var defaultsShadowing = new JsonArray();
        foreach (var field in BuiltinFactFields)
        {
            if (!defaults.ContainsKey(field))
                continue;
            var shadowsBuiltin = concreteLeaves.Values.Any(leaf =>
                leaf.Resolution is { } res
                && res.Fields.TryGetValue(field, out var prov)
                && prov.Source == "defaults"
                && prov.FallbackSource is "builtin" or "family"
            );
            if (shadowsBuiltin)
                defaultsShadowing.Add((JsonNode?)JsonValue.Create(field));
        }

        var redundant = CollectSafeRedundant(
            resolvedRoot ?? rawRoot,
            resolvedApp ?? new JsonObject(),
            catalog,
            known
        );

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

    /// <summary>
    /// Returns a display-safe endpoint URL containing only scheme, host, non-default port and path.
    /// Userinfo (username/password), query parameters and fragments are stripped.
    /// </summary>
    internal static string? SanitizeDisplayUrl(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw))
            return null;
        if (Uri.TryCreate(raw.Trim(), UriKind.Absolute, out var uri))
            return uri.GetComponents(
                UriComponents.SchemeAndServer | UriComponents.Path,
                UriFormat.Unescaped
            );
        return null;
    }

    private static JsonObject LeafJson(ConcreteHostModel leaf)
    {
        var info = leaf.Resolution;
        var fieldsJson = new JsonObject();
        if (info is not null)
            foreach (var (fieldName, provenance) in info.Fields)
                fieldsJson[fieldName] = provenance.ToJson();
        return new JsonObject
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
    }

    /// <summary>
    /// Finds settings whose removal preserves every effective value of every concrete leaf.
    /// Each accepted removal is applied to a working copy before testing subsequent candidates,
    /// so applying the returned list as a batch is guaranteed to leave effective values unchanged.
    /// </summary>
    private static JsonArray CollectSafeRedundant(
        JsonObject sourceRoot,
        JsonObject app,
        HostModels baselineCatalog,
        KnownModels known
    )
    {
        var redundant = new JsonArray();
        var workingRoot = (JsonObject)sourceRoot.DeepClone();
        var currentCatalog = baselineCatalog;
        var mapKey = workingRoot["providers"] is JsonObject ? "providers" : "models";
        if (workingRoot[mapKey] is not JsonObject providersMap)
            return redundant;

        void TryCandidate(
            string scope,
            string providerKey,
            string? modelId,
            string field,
            JsonObject targetObject,
            string targetKey,
            string? subKey = null
        )
        {
            if (subKey is null && !targetObject.ContainsKey(targetKey))
                return;
            if (
                subKey is not null
                && (targetObject[targetKey] is not JsonObject subObj || !subObj.ContainsKey(subKey))
            )
                return;

            var original =
                subKey is null
                    ? targetObject[targetKey]?.DeepClone()
                    : targetObject[targetKey]![subKey]?.DeepClone();

            // Mutate workingRoot temporarily, then re-resolve through HostModels.Parse.
            if (subKey is null)
                targetObject.Remove(targetKey);
            else
                targetObject[targetKey]!.AsObject().Remove(subKey);

            HostModels? nextCatalog = null;
            try
            {
                nextCatalog = HostModels.Parse(workingRoot, app, known);
            }
            catch (InvalidDataException)
            {
                nextCatalog = null;
            }

            var exactMatch =
                nextCatalog is not null && EffectiveEqual(currentCatalog, nextCatalog, allowAddedLongContext: false);
            var addedLongContextOnly =
                !exactMatch
                && field == "pricing"
                && nextCatalog is not null
                && EffectiveEqual(currentCatalog, nextCatalog, allowAddedLongContext: true);

            if (!exactMatch && !addedLongContextOnly)
            {
                // Restore original value on workingRoot.
                if (subKey is null)
                    targetObject[targetKey] = original;
                else
                    targetObject[targetKey]!.AsObject()[subKey] = original;
                return;
            }

            // Commit the verified removal to workingRoot and advance currentCatalog so batch
            // cleanup never proposes two mutually exclusive removals.
            var (fallbackValue, fallbackSource) = DescribeFallback(
                nextCatalog!,
                providerKey,
                modelId,
                field
            );
            var entry = RedundantEntry(
                scope,
                providerKey,
                modelId,
                field,
                original,
                fallbackValue,
                fallbackSource
            );
            if (addedLongContextOnly)
                entry["note"] = "Built-in pricing adds a long-context rate.";
            redundant.Add(entry);
            currentCatalog = nextCatalog!;
        }

        // First test model-level overrides, then provider-level overrides.
        foreach (var (providerKey, rawEntry) in providersMap.ToArray())
        {
            if (rawEntry is not JsonObject providerObj)
                continue;
            var type = HostModels.ExplicitProviderType(providerObj);
            if (type is "session-hash" or "failover")
                continue;

            var rawMembers = providerObj["models"] ?? providerObj["model"];
            var memberObjects = rawMembers is JsonArray arr
                ? arr.OfType<JsonObject>().ToArray()
                : [];

            if (memberObjects.Length == 0 && HostModels.Members(providerObj).Length == 0)
            {
                // Concrete provider without models: test provider fields directly.
                TestScopeFields(providerObj, "provider", providerKey, null, TryCandidate);
                continue;
            }

            foreach (var modelObj in memberObjects)
            {
                var modelId = HostModels.Text(modelObj, "id")?.Trim();
                if (string.IsNullOrEmpty(modelId))
                    continue;
                TestScopeFields(modelObj, "model", providerKey, modelId, TryCandidate);
            }

            TestScopeFields(providerObj, "provider", providerKey, null, TryCandidate, skipPricing: true);
        }

        return redundant;
    }

    private static void TestScopeFields(
        JsonObject scopeObj,
        string scopeName,
        string providerKey,
        string? modelId,
        Action<string, string, string?, string, JsonObject, string, string?> tryCandidate,
        bool skipPricing = false
    )
    {
        foreach (var field in RedundantCheckFields)
        {
            if (skipPricing && field == "pricing")
                continue;
            if (!scopeObj.ContainsKey(field))
                continue;
            if (field == "effort" && scopeObj["effort"] is JsonObject effortObj)
            {
                var hadAllowed = effortObj.ContainsKey("allowed");
                var hadDefault = effortObj.ContainsKey("default");
                // Try removing the entire effort object first (covers lone `allowed`, lone
                // `default`, or both matching the fallback).
                tryCandidate(scopeName, providerKey, modelId, "effort", scopeObj, "effort", null);
                if (scopeObj.ContainsKey("effort") && hadAllowed && hadDefault)
                {
                    // Whole effort wasn't redundant; test each subfield independently.
                    tryCandidate(
                        scopeName,
                        providerKey,
                        modelId,
                        "effort.allowed",
                        scopeObj,
                        "effort",
                        "allowed"
                    );
                    tryCandidate(
                        scopeName,
                        providerKey,
                        modelId,
                        "effort.default",
                        scopeObj,
                        "effort",
                        "default"
                    );
                }
                continue;
            }
            tryCandidate(scopeName, providerKey, modelId, field, scopeObj, field, null);
        }
    }

    private static (JsonNode? Value, string Source) DescribeFallback(
        HostModels nextCatalog,
        string providerKey,
        string? modelId,
        string field
    )
    {
        var key = string.IsNullOrEmpty(modelId) ? providerKey : providerKey + "/" + modelId;
        ConcreteHostModel? leaf = nextCatalog.Contains(key) ? nextCatalog.Resolve(key) : null;
        if (leaf is null)
            leaf = ConcreteLeafMap(nextCatalog)
                .Values.FirstOrDefault(item => item.ProviderKey == providerKey);
        if (leaf?.Resolution is not { } info)
            return (null, "standard");
        if (field == "effort")
        {
            var allowed = info.Fields.GetValueOrDefault("effort.allowed");
            var def = info.Fields.GetValueOrDefault("effort.default");
            var src = allowed?.Source ?? def?.Source ?? "standard";
            return (
                new JsonObject
                {
                    ["allowed"] = allowed?.Value?.DeepClone(),
                    ["default"] = def?.Value?.DeepClone(),
                },
                src
            );
        }
        return info.Fields.TryGetValue(field, out var prov)
            ? (prov.Value?.DeepClone(), prov.Source)
            : (null, "standard");
    }

    private static Dictionary<string, ConcreteHostModel> ConcreteLeafMap(HostModels catalog) =>
        catalog
            .Entries.Select(pair => pair.Value)
            .Where(model => !model.IsVirtual)
            .DistinctBy(model => model.Key)
            .ToDictionary(model => model.Key, StringComparer.Ordinal);

    private static bool EffectiveEqual(
        HostModels before,
        HostModels after,
        bool allowAddedLongContext
    )
    {
        var beforeLeaves = ConcreteLeafMap(before);
        var afterLeaves = ConcreteLeafMap(after);
        if (beforeLeaves.Count != afterLeaves.Count)
            return false;
        foreach (var (key, left) in beforeLeaves)
        {
            if (!afterLeaves.TryGetValue(key, out var right))
                return false;
            if (!LeavesEffectivelyEqual(left, right, allowAddedLongContext))
                return false;
        }
        return true;
    }

    private static bool LeavesEffectivelyEqual(
        ConcreteHostModel left,
        ConcreteHostModel right,
        bool allowAddedLongContext
    )
    {
        if (
            Math.Abs(left.ContextLimit - right.ContextLimit) > 1e-12
            || Math.Abs(left.MaxOutput - right.MaxOutput) > 1e-12
            || left.ProviderImageOutputFormat != right.ProviderImageOutputFormat
            || left.ImageInput != right.ImageInput
            || left.AudioInput != right.AudioInput
            || left.DefaultEffort != right.DefaultEffort
            || !left.AllowedEfforts.SequenceEqual(right.AllowedEfforts, StringComparer.Ordinal)
        )
            return false;
        foreach (
            var field in new[]
            {
                MessageEffort.Option,
                "historyReasoningField",
                "asyncCompact",
                "disallowEmptyResponse",
                "idleCompactMinutes",
                "idleCompactMinContextPercent",
            }
        )
            if (!JsonEqual(left.Configuration[field], right.Configuration[field]))
                return false;

        var leftPrice = left.Configuration["pricing"] as JsonObject;
        var rightPrice = right.Configuration["pricing"] as JsonObject;
        if (JsonEqual(leftPrice, rightPrice))
            return true;
        if (
            allowAddedLongContext
            && leftPrice is not null
            && rightPrice is not null
            && !leftPrice.ContainsKey("longContext")
            && rightPrice.ContainsKey("longContext")
        )
            return BasePricesMatch(leftPrice, rightPrice);
        return false;
    }

    private static bool BasePricesMatch(JsonObject user, JsonObject builtin)
    {
        foreach (var key in new[] { "input", "cached", "output" })
            if (!JsonEqual(user[key], builtin[key]))
                return false;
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
            return la.Count == ra.Count
                && la.Zip(ra).All(pair => JsonEqual(pair.First, pair.Second));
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
