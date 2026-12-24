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
    IReadOnlyList<string> Warnings,
    IReadOnlyList<string> IgnoredPricingFields
);

// Both the live chooser and unsaved Setup drafts expose the same connection-safe options.
internal static class ModelOptions
{
    internal static JsonArray Present(HostModels config) =>
        new JsonArray(
            config
                .Options.Select(model =>
                {
                    var option =
                        new JsonObject
                        {
                            ["key"] = model.Key,
                            ["label"] = model.Key,
                            ["displayName"] = model.DisplayName,
                            ["isDefault"] = model.Key == config.DefaultKey,
                            ["contextLimit"] = model.ContextLimit,
                            ["imageInput"] = model.ImageInput,
                            ["audioInput"] = model.AudioInput,
                            ["providerKey"] = model.ProviderKey,
                            ["modelId"] = model.ModelId,
                            ["providerType"] = model.ProviderType,
                            ["isVirtual"] = model.IsVirtual,
                            ["targets"] = new JsonArray(
                                model
                                    .Targets.Select(value => (JsonNode?)JsonValue.Create(value))
                                    .ToArray()
                            ),
                            ["allowedEfforts"] = new JsonArray(
                                model
                                    .AllowedEfforts.Select(v => (JsonNode?)JsonValue.Create(v))
                                    .ToArray()
                            ),
                            ["defaultEffort"] = model.DefaultEffort,
                            ["asyncCompact"] = !ModelRoutingFingerprint.False(
                                model.Configuration["asyncCompact"]
                            ),
                            ["failureThreshold"] =
                                model.IsVirtual && model.ProviderType == "failover"
                                    ? model.Configuration["failureThreshold"]?.DeepClone()
                                    : null,
                            ["cooldownMs"] =
                                model.IsVirtual && model.ProviderType == "failover"
                                    ? model.Configuration["cooldownMs"]?.DeepClone()
                                    : null,
                        };
                    // Platform connections belong to the operator. Aliases inherit their
                    // target's resolution but are not connections of their own.
                    if (!model.IsPlatform && !model.IsVirtual && model.ProviderType != "alias")
                    {
                        if (model.Resolution?.EndpointService is { } service)
                            option["service"] = service.Id;
                        if (model.UpstreamModelId != model.ModelId)
                            option["upstreamModelId"] = model.UpstreamModelId;
                    }
                    return (JsonNode?)option;
                })
                .ToArray()
        );
}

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
        "maxRequestImageBytes",
        "maxRequestImages",
        "asyncCompact",
        "compactPrewarm",
        "disallowEmptyResponse",
        "idleCompactMinutes",
        "idleCompactMinContextPercent",
        "idleCompactSessions",
    ];

    internal static JsonObject Build(
        JsonObject rawRoot,
        HostModels catalog,
        KnownModels? knownModels = null,
        JsonObject? app = null,
        bool includeRedundant = true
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
            if (!catalog.ProviderConnections.TryGetValue(providerKey, out var connection))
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
            var endpointService = connection.Service;
            providersJson[providerKey] = new JsonObject
            {
                ["kind"] = "concrete",
                ["service"] = endpointService?.Id,
                ["serviceDeclared"] = HostModels.Text(providerObj, "service")?.Trim(),
                ["providerType"] = connection.Type,
                ["baseUrl"] = SanitizeDisplayUrl(connection.BaseUrl),
                ["supports"] = new JsonArray(
                    (endpointService?.Supports ?? [])
                        .Select(s => (JsonNode?)JsonValue.Create(s))
                        .ToArray()
                ),
                ["requiresKey"] =
                    endpointService?.Id != Foxwarm.ChatGpt.ChatGptAccount.ServiceId
                    && known.RequiresKeyForBaseUrl(connection.BaseUrl),
                ["hasKey"] = connection.Token.Trim().Length > 0,
                ["keyPlaceholder"] = ModelApiKeys.IsPlaceholder(connection.Token),
                ["missingSecrets"] = new JsonArray(
                    connection.MissingSecrets.Select(m => (JsonNode?)JsonValue.Create(m)).ToArray()
                ),
            };

            var members = HostModels.Members(providerObj);
            if (members.Length == 0)
            {
                if (concreteLeaves.TryGetValue(providerKey, out var leaf))
                    modelsJson.Add(LeafJson(leaf, known));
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
                        modelsJson.Add(LeafJson(leaf, known));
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

        var (redundant, pricingNotes) = includeRedundant
            ? CollectSafeRedundant(
                rawRoot,
                app ?? new JsonObject(),
                concreteLeaves,
                known
            )
            : (new JsonArray(), new JsonArray());

        return new JsonObject
        {
            ["asOf"] = known.AsOf,
            ["defaultKey"] = catalog.DefaultKey,
            ["options"] = ModelOptions.Present(catalog),
            ["providers"] = providersJson,
            ["models"] = modelsJson,
            ["redundant"] = redundant,
            ["pricingNotes"] = pricingNotes,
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

    private static JsonObject LeafJson(ConcreteHostModel leaf, KnownModels known)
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
            ["baseUrl"] = SanitizeDisplayUrl(leaf.BaseUrl),
            ["service"] = info?.EndpointService?.Id,
            ["requiresKey"] = !leaf.UsesChatGptPlan && known.RequiresKeyForBaseUrl(leaf.BaseUrl),
            ["hasKey"] = leaf.Token.Trim().Length > 0,
            ["keyPlaceholder"] = ModelApiKeys.IsPlaceholder(leaf.Token),
            ["missingSecrets"] = new JsonArray(
                leaf.MissingSecrets.Select(m => (JsonNode?)JsonValue.Create(m)).ToArray()
            ),
            ["displayName"] = leaf.DisplayName,
            // Whether the model searches the web itself (hosted web search), which Models shows.
            ["webSearch"] = leaf.Configuration["webSearch"]?["enabled"] is JsonValue search
                && search.TryGetValue<bool>(out var searching)
                && searching,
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
    /// Re-resolves only the affected leaf (for model-level candidates) or the affected provider's
    /// leaves (for provider-level candidates) using cached KnownModels matches, and commits each
    /// accepted removal before testing subsequent candidates so batch cleanup is guaranteed safe.
    /// Pricing entries whose base rates match built-in rates while built-in adds a longContext tier
    /// are excluded from batch cleanup and returned separately in pricingNotes.
    /// </summary>
    private static (JsonArray Redundant, JsonArray PricingNotes) CollectSafeRedundant(
        JsonObject sourceRoot,
        JsonObject app,
        Dictionary<string, ConcreteHostModel> baselineLeaves,
        KnownModels known
    )
    {
        var redundant = new JsonArray();
        var pricingNotes = new JsonArray();
        var mapKey = sourceRoot["providers"] is JsonObject ? "providers" : "models";
        if (sourceRoot[mapKey] is not JsonObject providersMap)
            return (redundant, pricingNotes);
        var defaults = sourceRoot["defaults"] as JsonObject ?? new JsonObject();
        var llm = app["llm"] as JsonObject ?? new JsonObject();

        foreach (var (providerKey, rawEntry) in providersMap)
        {
            if (rawEntry is not JsonObject rawProvider)
                continue;
            var type = HostModels.ExplicitProviderType(rawProvider);
            if (type is "session-hash" or "failover")
                continue;

            var workingProvider = (JsonObject)rawProvider.DeepClone();
            var rawMembers = workingProvider["models"] ?? workingProvider["model"];
            var members = HostModels.Members(workingProvider);

            if (members.Length == 0)
            {
                if (!baselineLeaves.TryGetValue(providerKey, out var singleLeaf))
                    continue;
                var currentLeaf = singleLeaf;
                TestScopeFields(
                    workingProvider,
                    "provider",
                    providerKey,
                    null,
                    (scope, pKey, mId, field, targetObj, targetKey, subKey) =>
                        TryLeafCandidate(
                            scope,
                            pKey,
                            mId,
                            field,
                            targetObj,
                            targetKey,
                            subKey,
                            () =>
                                HostModels.RebuildLeafForPreview(
                                    currentLeaf,
                                    workingProvider,
                                    null,
                                    defaults,
                                    llm,
                                    known
                                ),
                            () => currentLeaf,
                            updated => currentLeaf = updated,
                            redundant,
                            pricingNotes
                        )
                );
                continue;
            }

            // Build per-provider leaf list paired with its mutable model JsonObject (if object form).
            var providerLeaves = new List<(string Key, JsonObject? ModelObj, ConcreteHostModel Leaf)>();
            if (rawMembers is JsonArray arr)
            {
                foreach (var entry in arr)
                {
                    var modelObj = entry as JsonObject;
                    var id = modelObj is null
                        ? SessionWait.Text(entry) ?? ""
                        : HostModels.Text(modelObj, "id")?.Trim() ?? "";
                    var key = providerKey + "/" + id;
                    if (baselineLeaves.TryGetValue(key, out var leaf))
                        providerLeaves.Add((key, modelObj, leaf));
                }
            }
            else if (members.Length == 1)
            {
                var id = SessionWait.Text(members[0]) ?? "";
                var key = providerKey + "/" + id;
                if (baselineLeaves.TryGetValue(key, out var leaf))
                    providerLeaves.Add((key, null, leaf));
            }
            if (providerLeaves.Count == 0)
                continue;

            // 1. Test model-level overrides: each candidate rebuilds only that single leaf.
            for (var i = 0; i < providerLeaves.Count; i++)
            {
                var index = i;
                var (_, modelObj, _) = providerLeaves[index];
                if (modelObj is null)
                    continue;
                var modelId = HostModels.Text(modelObj, "id")?.Trim();
                if (string.IsNullOrEmpty(modelId))
                    continue;
                TestScopeFields(
                    modelObj,
                    "model",
                    providerKey,
                    modelId,
                    (scope, pKey, mId, field, targetObj, targetKey, subKey) =>
                        TryLeafCandidate(
                            scope,
                            pKey,
                            mId,
                            field,
                            targetObj,
                            targetKey,
                            subKey,
                            () =>
                                HostModels.RebuildLeafForPreview(
                                    providerLeaves[index].Leaf,
                                    workingProvider,
                                    modelObj,
                                    defaults,
                                    llm,
                                    known
                                ),
                            () => providerLeaves[index].Leaf,
                            updated =>
                                providerLeaves[index] = (
                                    providerLeaves[index].Key,
                                    modelObj,
                                    updated
                                ),
                            redundant,
                            pricingNotes
                        )
                );
            }

            // 2. Test provider-level overrides: rebuilds only this provider's leaves.
            TestScopeFields(
                workingProvider,
                "provider",
                providerKey,
                null,
                (scope, pKey, mId, field, targetObj, targetKey, subKey) =>
                {
                    if (
                        !TryRemove(
                            targetObj,
                            targetKey,
                            subKey,
                            out var original
                        )
                    )
                        return;
                    var rebuilt = new List<ConcreteHostModel>(providerLeaves.Count);
                    var ok = true;
                    for (var i = 0; i < providerLeaves.Count; i++)
                    {
                        try
                        {
                            var nextLeaf = HostModels.RebuildLeafForPreview(
                                providerLeaves[i].Leaf,
                                workingProvider,
                                providerLeaves[i].ModelObj,
                                defaults,
                                llm,
                                known
                            );
                            if (
                                !LeavesEffectivelyEqual(
                                    providerLeaves[i].Leaf,
                                    nextLeaf,
                                    allowAddedLongContext: false
                                )
                            )
                            {
                                ok = false;
                                break;
                            }
                            rebuilt.Add(nextLeaf);
                        }
                        catch (InvalidDataException)
                        {
                            ok = false;
                            break;
                        }
                    }
                    if (!ok)
                    {
                        Restore(targetObj, targetKey, subKey, original);
                        return;
                    }
                    for (var i = 0; i < providerLeaves.Count; i++)
                        providerLeaves[i] = (
                            providerLeaves[i].Key,
                            providerLeaves[i].ModelObj,
                            rebuilt[i]
                        );
                    var (fallbackValue, fallbackSource) = DescribeLeafFallback(rebuilt[0], field);
                    redundant.Add(
                        RedundantEntry(
                            scope,
                            pKey,
                            mId,
                            field,
                            original,
                            fallbackValue,
                            fallbackSource
                        )
                    );
                },
                skipPricing: true
            );
        }

        return (redundant, pricingNotes);
    }

    private static void TryLeafCandidate(
        string scope,
        string providerKey,
        string? modelId,
        string field,
        JsonObject targetObject,
        string targetKey,
        string? subKey,
        Func<ConcreteHostModel> rebuild,
        Func<ConcreteHostModel> getCurrent,
        Action<ConcreteHostModel> setCurrent,
        JsonArray redundant,
        JsonArray pricingNotes
    )
    {
        // A newer reader may use the fields omitted from this effective tariff.
        if (field == "pricing" && getCurrent().Resolution?.IgnoredPricingFields.Any(
            path => path.StartsWith("pricing.", StringComparison.Ordinal)) == true)
            return;
        if (!TryRemove(targetObject, targetKey, subKey, out var original))
            return;

        ConcreteHostModel? nextLeaf = null;
        try
        {
            nextLeaf = rebuild();
        }
        catch (InvalidDataException)
        {
            nextLeaf = null;
        }

        var currentLeaf = getCurrent();
        var exactMatch =
            nextLeaf is not null
            && LeavesEffectivelyEqual(currentLeaf, nextLeaf, allowAddedLongContext: false);
        if (exactMatch)
        {
            var (fallbackValue, fallbackSource) = DescribeLeafFallback(nextLeaf!, field);
            redundant.Add(
                RedundantEntry(
                    scope,
                    providerKey,
                    modelId,
                    field,
                    original,
                    fallbackValue,
                    fallbackSource
                )
            );
            setCurrent(nextLeaf!);
            return;
        }

        // Base-rate pricing match where built-in adds a longContext tier: keep out of batch
        // cleanup (restore original), and record an individual note instead.
        var addedLongContextOnly =
            field == "pricing"
            && nextLeaf is not null
            && LeavesEffectivelyEqual(currentLeaf, nextLeaf, allowAddedLongContext: true);
        Restore(targetObject, targetKey, subKey, original);
        if (addedLongContextOnly)
        {
            var (fallbackValue, fallbackSource) = DescribeLeafFallback(nextLeaf!, field);
            var noteEntry = RedundantEntry(
                scope,
                providerKey,
                modelId,
                field,
                original,
                fallbackValue,
                fallbackSource
            );
            noteEntry["note"] = "Built-in pricing adds a long-context rate.";
            pricingNotes.Add(noteEntry);
        }
    }

    private static bool TryRemove(
        JsonObject targetObject,
        string targetKey,
        string? subKey,
        out JsonNode? original
    )
    {
        original = null;
        if (subKey is null)
        {
            if (!targetObject.ContainsKey(targetKey))
                return false;
            original = targetObject[targetKey]?.DeepClone();
            targetObject.Remove(targetKey);
            return true;
        }
        if (targetObject[targetKey] is not JsonObject subObj || !subObj.ContainsKey(subKey))
            return false;
        original = subObj[subKey]?.DeepClone();
        subObj.Remove(subKey);
        return true;
    }

    private static void Restore(
        JsonObject targetObject,
        string targetKey,
        string? subKey,
        JsonNode? original
    )
    {
        if (subKey is null)
            targetObject[targetKey] = original;
        else
            targetObject[targetKey]!.AsObject()[subKey] = original;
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
                tryCandidate(scopeName, providerKey, modelId, "effort", scopeObj, "effort", null);
                if (scopeObj.ContainsKey("effort") && hadAllowed && hadDefault)
                {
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

    private static (JsonNode? Value, string Source) DescribeLeafFallback(
        ConcreteHostModel leaf,
        string field
    )
    {
        if (leaf.Resolution is not { } info)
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
            .Where(model => !model.IsVirtual && !model.IsPlatform)
            .DistinctBy(model => model.Key)
            .ToDictionary(model => model.Key, StringComparer.Ordinal);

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
            || left.MaxRequestImageBytes != right.MaxRequestImageBytes
            || left.MaxRequestImages != right.MaxRequestImages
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
                "compactPrewarm",
                "disallowEmptyResponse",
                "idleCompactMinutes",
                "idleCompactMinContextPercent",
                "idleCompactSessions",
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
