using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed record KnownEffortSettings(string[] Allowed, string Default)
{
    internal JsonObject ToJson() =>
        new()
        {
            ["allowed"] = new JsonArray(
                Allowed.Select(level => (JsonNode?)JsonValue.Create(level)).ToArray()
            ),
            ["default"] = Default,
        };
}

internal sealed record KnownModelSettings(
    double? ContextLimit = null,
    double? MaxOutput = null,
    bool? ImageInput = null,
    bool? AudioInput = null,
    KnownEffortSettings? Effort = null,
    JsonObject? Pricing = null,
    bool? PerMessageEffort = null,
    string? HistoryReasoningField = null,
    // Request behaviour of documented Anthropic models, not a models.yaml option.
    bool? DropMismatchedThinking = null
)
{
    internal JsonObject ToJson()
    {
        var result = new JsonObject();
        if (ContextLimit is double context)
            result["contextLimit"] = context;
        if (MaxOutput is double output)
            result["maxOutput"] = output;
        if (ImageInput is bool image)
            result["imageInput"] = image;
        if (AudioInput is bool audio)
            result["audioInput"] = audio;
        if (Effort is not null)
            result["effort"] = Effort.ToJson();
        if (Pricing is not null)
            result["pricing"] = Pricing.DeepClone();
        if (PerMessageEffort is bool perMessage)
            result["perMessageEffort"] = perMessage;
        if (HistoryReasoningField is not null)
            result["historyReasoningField"] = HistoryReasoningField;
        return result;
    }

    internal KnownModelSettings MergeOver(KnownModelSettings? baseSettings)
    {
        if (baseSettings is null)
            return this;
        return new KnownModelSettings(
            ContextLimit: ContextLimit ?? baseSettings.ContextLimit,
            MaxOutput: MaxOutput ?? baseSettings.MaxOutput,
            ImageInput: ImageInput ?? baseSettings.ImageInput,
            AudioInput: AudioInput ?? baseSettings.AudioInput,
            Effort: Effort ?? baseSettings.Effort,
            Pricing: Pricing ?? baseSettings.Pricing,
            PerMessageEffort: PerMessageEffort ?? baseSettings.PerMessageEffort,
            HistoryReasoningField: HistoryReasoningField ?? baseSettings.HistoryReasoningField,
            DropMismatchedThinking: DropMismatchedThinking ?? baseSettings.DropMismatchedThinking
        );
    }
}

internal sealed record KnownServiceRow(
    string Id,
    string Name,
    string Group,
    string BaseUrl,
    string[] ExtraHosts,
    string ProviderType,
    string[] Protocols,
    IReadOnlyDictionary<string, string> ProtocolBaseUrls,
    bool RequiresKey,
    string[] KeyPrefix,
    string? KeyUrl,
    bool ListModels,
    string[] Supports,
    string[] RecommendedModels,
    // The same service at another site, with its own accounts and keys: `regionOf` names the
    // row that owns the shared models, recommendations and key prefixes.
    string? Region = null,
    string? RegionOf = null,
    // An endpoint that answers 401 to a wrong key, for services whose model list is public.
    string? KeyCheckPath = null
)
{
    internal string? PrimaryHost => KnownModels.ExtractHost(BaseUrl);

    internal string ResolveBaseUrl(string providerType) =>
        ProtocolBaseUrls.TryGetValue(providerType, out var url) ? url : BaseUrl;

    internal IEnumerable<string> AllHosts
    {
        get
        {
            if (PrimaryHost is { } primary)
                yield return primary;
            foreach (var url in ProtocolBaseUrls.Values)
                if (KnownModels.ExtractHost(url) is { } protoHost)
                    yield return protoHost;
            foreach (var extra in ExtraHosts)
                if (!string.IsNullOrWhiteSpace(extra))
                    yield return extra.Trim().TrimEnd('.').ToLowerInvariant();
        }
    }

    internal bool MatchesHost(string host)
    {
        foreach (var known in AllHosts)
            if (host == known || host.EndsWith("." + known, StringComparison.Ordinal))
                return true;
        return false;
    }

    internal bool MatchesEndpoint(Uri candidate, out bool exactPortMatch)
    {
        exactPortMatch = false;
        var candidateHost = candidate.IdnHost.TrimEnd('.').ToLowerInvariant();
        if (candidateHost.Length == 0)
            return false;
        if (Uri.TryCreate(BaseUrl, UriKind.Absolute, out var serviceUri))
        {
            var serviceHost = serviceUri.IdnHost.TrimEnd('.').ToLowerInvariant();
            if (!serviceUri.IsDefaultPort)
            {
                if (candidateHost == serviceHost && candidate.Port == serviceUri.Port)
                {
                    exactPortMatch = true;
                    return true;
                }
                return false;
            }
            if (
                candidateHost == serviceHost
                || candidateHost.EndsWith("." + serviceHost, StringComparison.Ordinal)
            )
            {
                exactPortMatch = candidate.Port == serviceUri.Port;
                return candidate.IsDefaultPort || candidate.Port == serviceUri.Port;
            }
        }
        foreach (var url in ProtocolBaseUrls.Values)
            if (Uri.TryCreate(url, UriKind.Absolute, out var protoUri))
            {
                var protoHost = protoUri.IdnHost.TrimEnd('.').ToLowerInvariant();
                if (
                    (
                        candidateHost == protoHost
                        || candidateHost.EndsWith("." + protoHost, StringComparison.Ordinal)
                    ) && (protoUri.IsDefaultPort ? candidate.IsDefaultPort : candidate.Port == protoUri.Port)
                )
                {
                    exactPortMatch = candidate.Port == protoUri.Port;
                    return true;
                }
            }
        foreach (var extra in ExtraHosts)
        {
            var host = extra.Trim().TrimEnd('.').ToLowerInvariant();
            if (
                host.Length > 0
                && (candidateHost == host || candidateHost.EndsWith("." + host, StringComparison.Ordinal))
                && candidate.IsDefaultPort
            )
                return true;
        }
        return false;
    }

    internal bool SupportsProtocol(string providerType) =>
        Protocols.Contains(providerType, StringComparer.Ordinal)
        || (
            providerType == "openai"
            && Protocols.Contains("openai-responses", StringComparer.Ordinal)
        );

    internal bool SupportsFeature(string feature) =>
        Supports.Contains(feature, StringComparer.Ordinal);

    internal JsonObject ToJson()
    {
        var result = new JsonObject
        {
            ["id"] = Id,
            ["name"] = Name,
            ["group"] = Group,
            ["baseUrl"] = BaseUrl,
            ["providerType"] = ProviderType,
            ["protocols"] = new JsonArray(
                Protocols.Select(p => (JsonNode?)JsonValue.Create(p)).ToArray()
            ),
            ["requiresKey"] = RequiresKey,
            ["keyPrefix"] = new JsonArray(
                KeyPrefix.Select(p => (JsonNode?)JsonValue.Create(p)).ToArray()
            ),
            ["listModels"] = ListModels,
            ["supports"] = new JsonArray(
                Supports.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray()
            ),
            ["recommendedModels"] = new JsonArray(
                RecommendedModels.Select(m => (JsonNode?)JsonValue.Create(m)).ToArray()
            ),
        };
        if (ProtocolBaseUrls.Count > 0)
        {
            var urls = new JsonObject();
            foreach (var (protocol, url) in ProtocolBaseUrls)
                urls[protocol] = url;
            result["protocolBaseUrls"] = urls;
        }
        if (KeyUrl is not null)
            result["keyUrl"] = KeyUrl;
        if (Region is not null)
            result["region"] = Region;
        if (RegionOf is not null)
            result["regionOf"] = RegionOf;
        if (ExtraHosts.Length > 0)
            result["extraHosts"] = new JsonArray(
                ExtraHosts.Select(h => (JsonNode?)JsonValue.Create(h)).ToArray()
            );
        return result;
    }
}

internal sealed record KnownFamilyRow(
    string Id,
    string Name,
    string Pattern,
    Regex Matcher,
    string? RecommendedProtocol,
    KnownModelSettings Settings
);

internal sealed record KnownModelRow(
    string Id,
    string Service,
    string Name,
    string? Family,
    string? Released,
    double? Window,
    double? OutputLimit,
    bool Recommended,
    bool Deprecated,
    string[] Aliases,
    KnownModelSettings Settings
)
{
    internal JsonObject ToJson()
    {
        var result = new JsonObject
        {
            ["id"] = Id,
            ["service"] = Service,
            ["name"] = Name,
            ["recommended"] = Recommended,
            ["deprecated"] = Deprecated,
            ["settings"] = Settings.ToJson(),
        };
        if (Family is not null)
            result["family"] = Family;
        if (Released is not null)
            result["released"] = Released;
        if (Window is double window)
            result["window"] = window;
        if (OutputLimit is double outputLimit)
            result["outputLimit"] = outputLimit;
        if (Aliases.Length > 0)
            result["aliases"] = new JsonArray(
                Aliases.Select(a => (JsonNode?)JsonValue.Create(a)).ToArray()
            );
        return result;
    }
}

internal sealed record KnownModelMatch(
    string Step,
    KnownModelRow? Model,
    KnownFamilyRow? Family,
    bool UnknownKnownAs = false
)
{
    internal static KnownModelMatch None { get; } = new("none", null, null, false);
    internal KnownModelSettings? Settings => Model?.Settings ?? Family?.Settings;
    internal string? SettingsSource =>
        Model is not null ? "builtin"
        : Family is not null ? "family"
        : null;

    internal JsonObject ToJson()
    {
        var result = new JsonObject { ["step"] = Step };
        if (Model is not null)
        {
            result["id"] = Model.Id;
            result["name"] = Model.Name;
            result["service"] = Model.Service;
            result["recommended"] = Model.Recommended;
            result["deprecated"] = Model.Deprecated;
            if (Model.Family is not null)
                result["family"] = Model.Family;
            if (Model.Released is not null)
                result["released"] = Model.Released;
            if (Model.Window is double window)
                result["window"] = window;
            if (Model.OutputLimit is double outputLimit)
                result["outputLimit"] = outputLimit;
        }
        else if (Family is not null)
        {
            result["name"] = Family.Name;
            result["family"] = Family.Id;
        }
        if (UnknownKnownAs)
            result["unknownKnownAs"] = true;
        return result;
    }
}

/// <summary>
/// Built-in model, service and family knowledge embedded in Main. Policy-free loader and
/// deterministic matcher over the generated table plus the maintainer overlay.
/// </summary>
internal sealed partial class KnownModels
{
    private static readonly Lazy<KnownModels> DefaultInstance = new(LoadEmbedded);
    internal static KnownModels Default => DefaultInstance.Value;
    internal static KnownModels Empty { get; } =
        new(1, "", [], [], [], new Dictionary<string, KnownServiceRow>(), new Dictionary<string, KnownFamilyRow>(), new Dictionary<string, KnownModelRow>());

    internal int Version { get; }
    internal string AsOf { get; }
    internal IReadOnlyList<KnownServiceRow> Services { get; }
    internal IReadOnlyList<KnownFamilyRow> Families { get; }
    internal IReadOnlyList<KnownModelRow> Models { get; }

    private readonly Dictionary<string, KnownServiceRow> servicesById;
    private readonly Dictionary<string, KnownFamilyRow> familiesById;
    private readonly Dictionary<string, KnownModelRow> modelsByKey;

    private KnownModels(
        int version,
        string asOf,
        IReadOnlyList<KnownServiceRow> services,
        IReadOnlyList<KnownFamilyRow> families,
        IReadOnlyList<KnownModelRow> models,
        Dictionary<string, KnownServiceRow> servicesById,
        Dictionary<string, KnownFamilyRow> familiesById,
        Dictionary<string, KnownModelRow> modelsByKey
    )
    {
        Version = version;
        AsOf = asOf;
        Services = services;
        Families = families;
        Models = models;
        this.servicesById = servicesById;
        this.familiesById = familiesById;
        this.modelsByKey = modelsByKey;
    }

    private static KnownModels LoadEmbedded()
    {
        var assembly = typeof(KnownModels).Assembly;
        static JsonObject ReadResource(System.Reflection.Assembly asm, string name)
        {
            using var stream =
                asm.GetManifestResourceStream(name)
                ?? throw new InvalidOperationException("Missing embedded resource: " + name);
            return JsonNode.Parse(stream) as JsonObject
                ?? throw new InvalidDataException("Invalid JSON object in resource: " + name);
        }
        var generated = ReadResource(assembly, "Foxwarm.Models.KnownModels.known-models.json");
        var overlay = ReadResource(assembly, "Foxwarm.Models.KnownModels.known-models.overlay.json");
        return Load(generated, overlay);
    }

    internal static KnownModels Load(JsonObject generated, JsonObject overlay)
    {
        var version = (int)(SessionWait.Number(generated["version"]) ?? 1);
        var asOf = SessionWait.Text(generated["asOf"])?.Trim() ?? "";

        var recommendedByService = new Dictionary<string, string[]>(StringComparer.Ordinal);
        var recommendedAll = new HashSet<string>(StringComparer.Ordinal);
        if (overlay["recommended"] is JsonObject recObj)
            foreach (var (svcId, node) in recObj)
            {
                var ids = StringArray(node);
                recommendedByService[svcId] = ids;
                foreach (var id in ids)
                    recommendedAll.Add(id);
            }

        var aliasesById = new Dictionary<string, string[]>(StringComparer.Ordinal);
        if (overlay["aliases"] is JsonObject aliasObj)
            foreach (var (modelId, node) in aliasObj)
                aliasesById[modelId] = StringArray(node);

        var overridesById = new Dictionary<string, JsonObject>(StringComparer.Ordinal);
        if (overlay["modelOverrides"] is JsonObject overrideObj)
            foreach (var (modelId, node) in overrideObj)
                if (node is JsonObject obj)
                    overridesById[modelId] = obj;

        var services = new List<KnownServiceRow>();
        var servicesById = new Dictionary<string, KnownServiceRow>(StringComparer.Ordinal);
        if (overlay["services"] is JsonObject servicesObj)
            foreach (var (id, raw) in servicesObj)
            {
                if (raw is not JsonObject svc)
                    throw new InvalidDataException($"Known service {id} must be an object.");
                var providerType = RequiredText(svc, "providerType", $"service.{id}.providerType");
                if (!SetupProviderRequests.IsSupportedProviderType(providerType))
                    throw new InvalidDataException(
                        $"Known service {id} has unsupported providerType: {providerType}."
                    );
                var protocols = StringArray(svc["protocols"]);
                if (protocols.Length == 0)
                    protocols = [providerType];
                foreach (var protocol in protocols)
                    if (!SetupProviderRequests.IsSupportedProviderType(protocol))
                        throw new InvalidDataException(
                            $"Known service {id} has unsupported protocol: {protocol}."
                        );
                var protocolBaseUrls = new Dictionary<string, string>(StringComparer.Ordinal);
                if (svc["protocolBaseUrls"] is JsonObject protoUrls)
                    foreach (var (proto, urlNode) in protoUrls)
                    {
                        if (!SetupProviderRequests.IsSupportedProviderType(proto))
                            throw new InvalidDataException(
                                $"Known service {id} has unsupported protocolBaseUrls key: {proto}."
                            );
                        var protoUrl =
                            SessionWait.Text(urlNode)?.Trim()
                            ?? throw new InvalidDataException(
                                $"Known service {id}.protocolBaseUrls.{proto} must be a nonempty string."
                            );
                        if (protoUrl.Length == 0)
                            throw new InvalidDataException(
                                $"Known service {id}.protocolBaseUrls.{proto} must be a nonempty string."
                            );
                        protocolBaseUrls[proto] = protoUrl;
                    }
                var regionOf = HostModels.Text(svc, "regionOf");
                if (regionOf is not null && !servicesObj.ContainsKey(regionOf))
                    throw new InvalidDataException(
                        $"Known service {id}.regionOf references unknown service: {regionOf}."
                    );
                var row = new KnownServiceRow(
                    Id: id,
                    Name: RequiredText(svc, "name", $"service.{id}.name"),
                    Group: SessionWait.Text(svc["group"])?.Trim() ?? "more",
                    BaseUrl: RequiredText(svc, "baseUrl", $"service.{id}.baseUrl"),
                    ExtraHosts: StringArray(svc["extraHosts"]),
                    ProviderType: providerType,
                    Protocols: protocols,
                    ProtocolBaseUrls: protocolBaseUrls,
                    RequiresKey: BoolValue(svc["requiresKey"]) ?? true,
                    KeyPrefix: StringArray(svc["keyPrefix"]),
                    KeyUrl: HostModels.Text(svc, "keyUrl"),
                    ListModels: BoolValue(svc["listModels"]) ?? true,
                    Supports: StringArray(svc["supports"]),
                    RecommendedModels: recommendedByService.TryGetValue(regionOf ?? id, out var rec)
                        ? rec
                        : [],
                    Region: HostModels.Text(svc, "region"),
                    RegionOf: regionOf,
                    KeyCheckPath: HostModels.Text(svc, "keyCheckPath")
                );
                services.Add(row);
                servicesById[id] = row;
            }

        var families = new List<KnownFamilyRow>();
        var familiesById = new Dictionary<string, KnownFamilyRow>(StringComparer.Ordinal);
        if (overlay["families"] is JsonArray familiesArr)
            foreach (var raw in familiesArr)
            {
                if (raw is not JsonObject fam)
                    throw new InvalidDataException("Known family entry must be an object.");
                var id = RequiredText(fam, "id", "family.id");
                var name = HostModels.Text(fam, "name") ?? id;
                var pattern = RequiredText(fam, "match", $"family.{id}.match");
                var regex = new Regex(
                    pattern,
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant,
                    TimeSpan.FromSeconds(1)
                );
                var settingsObj = fam["settings"] as JsonObject ?? new JsonObject();
                if (settingsObj.ContainsKey("pricing"))
                    throw new InvalidDataException(
                        $"Known family {id} must not define pricing."
                    );
                var settings = ParseSettings(settingsObj, $"family.{id}.settings");
                var row = new KnownFamilyRow(
                    Id: id,
                    Name: name,
                    Pattern: pattern,
                    Matcher: regex,
                    RecommendedProtocol: HostModels.Text(fam, "recommendedProtocol"),
                    Settings: settings
                );
                families.Add(row);
                familiesById[id] = row;
            }

        var models = new List<KnownModelRow>();
        var modelsByKey = new Dictionary<string, KnownModelRow>(StringComparer.OrdinalIgnoreCase);
        var exactModelIds = new HashSet<string>(StringComparer.Ordinal);
        if (generated["models"] is JsonArray modelsArr)
            foreach (var raw in modelsArr)
            {
                if (raw is not JsonObject item)
                    throw new InvalidDataException("Known model entry must be an object.");
                var id = RequiredText(item, "id", "model.id");
                var service = RequiredText(item, "service", $"model.{id}.service");
                if (servicesById.Count > 0 && !servicesById.ContainsKey(service))
                    throw new InvalidDataException(
                        $"Known model {id} references unknown service: {service}."
                    );
                var name = HostModels.Text(item, "name") ?? id;
                var familyId = HostModels.Text(item, "family");
                // Match overlay families strictly by version-bounded regex on the model ID,
                // never by the raw family metadata string from models.dev, so older models do
                // not inherit capabilities (like perMessageEffort) they do not support.
                var matchedFamily = families.FirstOrDefault(f => f.Matcher.IsMatch(id));

                var effectiveSettings = ParseSettings(
                    item["settings"] as JsonObject ?? new JsonObject(),
                    $"model.{id}.settings"
                );
                if (
                    effectiveSettings.PerMessageEffort is null
                    && matchedFamily?.Settings.PerMessageEffort is bool familyPerMessage
                )
                    effectiveSettings = effectiveSettings with
                    {
                        PerMessageEffort = familyPerMessage,
                    };
                if (overridesById.TryGetValue(id, out var modelOverride))
                {
                    if (modelOverride["settings"] is JsonObject overrideSettings)
                        effectiveSettings = ParseSettings(
                            overrideSettings,
                            $"overlay.modelOverrides.{id}.settings"
                        ).MergeOver(effectiveSettings);
                    if (HostModels.Text(modelOverride, "name") is { } overrideName)
                        name = overrideName;
                }

                var modelAliases = StringArray(item["aliases"]);
                if (aliasesById.TryGetValue(id, out var overlayAliases) && overlayAliases.Length > 0)
                    modelAliases = modelAliases
                        .Concat(overlayAliases)
                        .Distinct(StringComparer.OrdinalIgnoreCase)
                        .ToArray();

                var deprecated =
                    BoolValue(item["deprecated"])
                    ?? (
                        overridesById.TryGetValue(id, out var depOverride)
                            ? BoolValue(depOverride["deprecated"])
                            : null
                    )
                    ?? false;

                var row = new KnownModelRow(
                    Id: id,
                    Service: service,
                    Name: name,
                    Family: matchedFamily?.Id ?? familyId,
                    Released: HostModels.Text(item, "released"),
                    Window: OptionalPositiveInteger(item["window"], $"model.{id}.window"),
                    OutputLimit: OptionalPositiveInteger(
                        item["outputLimit"],
                        $"model.{id}.outputLimit"
                    ),
                    Recommended: (BoolValue(item["recommended"]) ?? false)
                        || recommendedAll.Contains(id),
                    Deprecated: deprecated,
                    Aliases: modelAliases,
                    Settings: effectiveSettings
                );
                models.Add(row);
                exactModelIds.Add(id);
                modelsByKey[id] = row;
                foreach (var alias in modelAliases)
                    modelsByKey.TryAdd(alias, row);
            }

        foreach (var (svcId, ids) in recommendedByService)
            foreach (var id in ids)
                if (!exactModelIds.Contains(id))
                    throw new InvalidDataException(
                        $"Overlay recommended.{svcId} references unknown model: {id}."
                    );
        foreach (var id in aliasesById.Keys)
            if (!exactModelIds.Contains(id))
                throw new InvalidDataException($"Overlay aliases references unknown model: {id}.");
        foreach (var id in overridesById.Keys)
            if (!exactModelIds.Contains(id))
                throw new InvalidDataException(
                    $"Overlay modelOverrides references unknown model: {id}."
                );

        return new KnownModels(
            version,
            asOf,
            services,
            families,
            models,
            servicesById,
            familiesById,
            modelsByKey
        );
    }

    internal KnownServiceRow? FindService(string? serviceId) =>
        !string.IsNullOrWhiteSpace(serviceId)
        && servicesById.TryGetValue(serviceId.Trim(), out var service)
            ? service
            : null;

    internal KnownServiceRow? MatchServiceByBaseUrl(string? baseUrl)
    {
        if (!Uri.TryCreate(baseUrl ?? "", UriKind.Absolute, out var candidate))
            return null;
        KnownServiceRow? fallback = null;
        foreach (var service in Services)
        {
            // ChatGPT shares OpenAI's address: only `service: chatgpt` selects it.
            if (service.Id == Foxwarm.ChatGpt.ChatGptAccount.ServiceId)
                continue;
            if (!service.MatchesEndpoint(candidate, out var exactPort))
                continue;
            if (exactPort)
                return service;
            fallback ??= service;
        }
        return fallback;
    }

    internal bool RequiresKeyForBaseUrl(string? baseUrl)
    {
        var host = ExtractHost(baseUrl);
        if (host is null)
            return false;
        return Services.Any(service => service.RequiresKey && service.MatchesHost(host));
    }

    internal KnownModelRow? FindExact(string? modelId) =>
        !string.IsNullOrWhiteSpace(modelId)
        && modelsByKey.TryGetValue(modelId.Trim(), out var row)
            ? row
            : null;

    internal KnownFamilyRow? FindFamily(string? familyId) =>
        !string.IsNullOrWhiteSpace(familyId)
        && familiesById.TryGetValue(familyId.Trim(), out var family)
            ? family
            : null;

    /// <summary>
    /// Matches a concrete leaf's model ID in the designed order:
    /// 1. knownAs (explicit)  2. exact (ID or alias)  3. normalized  4. sameModelAs  5. family  6. none.
    /// </summary>
    internal KnownModelMatch Match(
        string id,
        string? upstreamModelId = null,
        string? knownAs = null,
        Func<KnownModelMatch?>? sameModelMatch = null
    )
    {
        var unknownKnownAs = false;
        if (!string.IsNullOrWhiteSpace(knownAs))
        {
            if (FindExact(knownAs) is { } explicitRow)
                return new KnownModelMatch("knownAs", explicitRow, FindFamily(explicitRow.Family));
            unknownKnownAs = true;
        }

        var lookup = !string.IsNullOrWhiteSpace(upstreamModelId)
            ? upstreamModelId.Trim()
            : id.Trim();
        if (lookup.Length > 0)
        {
            if (FindExact(lookup) is { } exactRow)
                return new KnownModelMatch(
                    "exact",
                    exactRow,
                    FindFamily(exactRow.Family),
                    unknownKnownAs
                );

            foreach (var candidate in NormalizeCandidates(lookup))
                if (FindExact(candidate) is { } normalizedRow)
                    return new KnownModelMatch(
                        "normalized",
                        normalizedRow,
                        FindFamily(normalizedRow.Family),
                        unknownKnownAs
                    );
        }

        KnownFamilyRow? sameFamily = null;
        if (sameModelMatch is not null && sameModelMatch() is { } same)
        {
            if (same.Model is { } sameRow)
                return new KnownModelMatch(
                    "sameModelAs",
                    sameRow,
                    FindFamily(sameRow.Family),
                    unknownKnownAs
                );
            sameFamily = same.Family;
        }

        if (lookup.Length > 0)
        {
            if (MatchFamily(lookup) is { } directFamily)
                return new KnownModelMatch("family", null, directFamily, unknownKnownAs);
            foreach (var candidate in NormalizeCandidates(lookup))
                if (MatchFamily(candidate) is { } normalizedFamily)
                    return new KnownModelMatch("family", null, normalizedFamily, unknownKnownAs);
        }

        if (sameFamily is not null)
            return new KnownModelMatch("family", null, sameFamily, unknownKnownAs);

        return new KnownModelMatch("none", null, null, unknownKnownAs);
    }

    internal KnownFamilyRow? MatchFamily(string value) =>
        Families.FirstOrDefault(family => family.Matcher.IsMatch(value));

    internal static IReadOnlyList<string> NormalizeCandidates(string raw)
    {
        var text = StripTags(raw.Trim());
        var slash = text.LastIndexOf('/');
        if (slash >= 0 && slash < text.Length - 1)
            text = StripTags(text[(slash + 1)..].Trim());
        text = StripCloudAndVendorPrefix(text);
        if (text.Length == 0)
            return [];
        var candidates = new List<string> { text };
        var withoutFullDate = TrailingFullDateRegex().Replace(text, "");
        if (withoutFullDate.Length > 0 && withoutFullDate != text)
            candidates.Add(withoutFullDate);
        var withoutShortDate = TrailingShortDateRegex().Replace(text, "");
        if (
            withoutShortDate.Length > 0
            && withoutShortDate != text
            && !candidates.Contains(withoutShortDate, StringComparer.OrdinalIgnoreCase)
        )
            candidates.Add(withoutShortDate);
        return candidates;
    }

    private static string StripTags(string value)
    {
        var current = value;
        while (true)
        {
            var next = LeadingTagRegex().Replace(current, "");
            next = TrailingTagRegex().Replace(next, "").Trim();
            if (next == current)
                return current;
            current = next;
        }
    }

    private static string StripCloudAndVendorPrefix(string value)
    {
        var current = value;
        while (true)
        {
            var next = CloudOrVendorPrefixRegex().Replace(current, "");
            if (next == current)
                return current;
            current = next;
        }
    }

    internal static string? ExtractHost(string? baseUrl)
    {
        if (!Uri.TryCreate(baseUrl ?? "", UriKind.Absolute, out var uri))
            return null;
        var host = uri.IdnHost.TrimEnd('.').ToLowerInvariant();
        return host.Length == 0 ? null : host;
    }

    internal JsonObject ServicesPayload(bool chatGpt = true) =>
        new()
        {
            ["version"] = Version,
            ["asOf"] = AsOf,
            ["services"] = new JsonArray(
                Services
                    .Where(s => chatGpt || s.Id != Foxwarm.ChatGpt.ChatGptAccount.ServiceId)
                    .Select(s => (JsonNode?)s.ToJson())
                    .ToArray()
            ),
            ["models"] = new JsonArray(Models.Select(m => (JsonNode?)m.ToJson()).ToArray()),
        };

    private static KnownModelSettings ParseSettings(JsonObject settings, string label)
    {
        var contextLimit = OptionalPositiveInteger(settings["contextLimit"], label + ".contextLimit");
        var maxOutput = OptionalPositiveInteger(settings["maxOutput"], label + ".maxOutput");
        var imageInput = OptionalBool(settings, "imageInput", label + ".imageInput");
        var audioInput = OptionalBool(settings, "audioInput", label + ".audioInput");
        var perMessageEffort = OptionalBool(
            settings,
            "perMessageEffort",
            label + ".perMessageEffort"
        );
        var dropMismatchedThinking = OptionalBool(
            settings,
            "dropMismatchedThinking",
            label + ".dropMismatchedThinking"
        );
        KnownEffortSettings? effort = null;
        if (settings.ContainsKey("effort"))
        {
            var raw =
                settings["effort"] as JsonObject
                ?? throw new InvalidDataException(label + ".effort must be an object.");
            var list =
                raw["allowed"] as JsonArray
                ?? throw new InvalidDataException(label + ".effort.allowed must be an array.");
            var values = list.Select(SessionWait.Text).ToArray();
            if (
                values.Length == 0
                || values.Distinct().Count() != values.Length
                || values.Any(v => v is null || !HostModels.Efforts.Contains(v))
            )
                throw new InvalidDataException(label + ".effort.allowed has invalid values.");
            var allowed = HostModels.Efforts.Where(values.Contains).ToArray();
            var selected = SessionWait.Text(raw["default"]);
            if (selected is null || !allowed.Contains(selected))
                throw new InvalidDataException(label + ".effort.default must be in allowed.");
            effort = new KnownEffortSettings(allowed, selected);
        }
        JsonObject? pricing = null;
        if (settings.ContainsKey("pricing"))
            pricing = ModelUsageCost.ValidatePrices(settings["pricing"]);
        string? reasoningField = null;
        if (settings.ContainsKey("historyReasoningField"))
        {
            reasoningField = SessionWait.Text(settings["historyReasoningField"]);
            if (reasoningField is not ("reasoning_content" or "reasoning"))
                throw new InvalidDataException(label + ".historyReasoningField is invalid.");
        }
        return new KnownModelSettings(
            ContextLimit: contextLimit,
            MaxOutput: maxOutput,
            ImageInput: imageInput,
            AudioInput: audioInput,
            Effort: effort,
            Pricing: pricing,
            PerMessageEffort: perMessageEffort,
            HistoryReasoningField: reasoningField,
            DropMismatchedThinking: dropMismatchedThinking
        );
    }

    private static string RequiredText(JsonObject obj, string key, string label) =>
        HostModels.Text(obj, key)?.Trim()
        ?? throw new InvalidDataException(label + " must be a nonempty string.");

    private static string[] StringArray(JsonNode? node) =>
        node is JsonArray array
            ? array
                .Select(item => SessionWait.Text(item)?.Trim())
                .Where(text => !string.IsNullOrEmpty(text))
                .Cast<string>()
                .ToArray()
            : [];

    private static bool? BoolValue(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : null;

    private static bool? OptionalBool(JsonObject obj, string key, string label)
    {
        if (!obj.ContainsKey(key))
            return null;
        return BoolValue(obj[key])
            ?? throw new InvalidDataException(label + " must be boolean.");
    }

    private static double? OptionalPositiveInteger(JsonNode? node, string label) =>
        node is null ? null : HostModels.PositiveSetting(node, 1, label);

    [GeneratedRegex(@"^(?:\[[^\]]*\]|\([^)]*\))\s*", RegexOptions.CultureInvariant)]
    private static partial Regex LeadingTagRegex();

    [GeneratedRegex(@"\s*(?:\[[^\]]*\]|\([^)]*\))$", RegexOptions.CultureInvariant)]
    private static partial Regex TrailingTagRegex();

    [GeneratedRegex(
        @"^(?:(?:us|eu|ap|global|apac|na|sa|me|af|ca|uk|au|jp|kr|in|cn)|(?:anthropic|openai|google|deepseek|xai|meta|mistral|cohere|amazon|moonshotai|zhipuai|minimax|qwen|alibaba))\.",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
    )]
    private static partial Regex CloudOrVendorPrefixRegex();

    [GeneratedRegex(
        @"-(?:20\d{2}-\d{2}-\d{2}|20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01]))$",
        RegexOptions.CultureInvariant
    )]
    private static partial Regex TrailingFullDateRegex();

    [GeneratedRegex(
        @"-(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$",
        RegexOptions.CultureInvariant
    )]
    private static partial Regex TrailingShortDateRegex();
}
