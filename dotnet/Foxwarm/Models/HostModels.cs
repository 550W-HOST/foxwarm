using System.Text.Json.Nodes;
using Foxwarm.ChatGpt;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed record ConcreteHostModel(
    string Key,
    string ProviderKey,
    string ModelId,
    string ProviderType,
    string? BaseUrl,
    string Token,
    double ContextLimit,
    string[] AllowedEfforts,
    string? DefaultEffort,
    JsonObject Configuration,
    string[] Targets
)
{
    internal ModelHistoryCompatibility HistoryCompatibility { get; init; } =
        ModelHistoryCompatibility.Exact;
    internal string UpstreamModelId => HostModels.Text(Configuration, "upstreamModelId") ?? ModelId;
    internal double MaxOutput =>
        HostModels.PositiveSetting(Configuration["maxOutput"], 32768, "maxOutput");
    internal string ProviderImageOutputFormat =>
        HostModels.Text(Configuration, "providerImageOutputFormat") ?? "webp";
    internal int MaxRequestImageBytes =>
        HostModels.Positive(Configuration["maxRequestImageBytes"], 24 * 1024 * 1024, "maxRequestImageBytes");
    internal int MaxRequestImages =>
        HostModels.Positive(Configuration["maxRequestImages"], 600, "maxRequestImages");
    internal bool ImageInput => !ModelRoutingFingerprint.False(Configuration["imageInput"]);

    // Unlike images, audio is opt-in: a wrong true is a hard provider rejection.
    internal bool AudioInput =>
        Configuration["audioInput"] is JsonValue audio
        && audio.TryGetValue<bool>(out var accepted)
        && accepted;
    internal IReadOnlyList<int> RetryIntervalsMs { get; init; } =
        HostModels.DefaultRetryIntervalsMs;
    internal ResponsesWsSettings WsSettings { get; init; } = ResponsesWsSettings.Default;
    internal string? DisplayName { get; init; }
    internal ModelResolutionInfo? Resolution { get; init; }
    internal string CompactPrewarm =>
        HostModels.Text(Configuration, "compactPrewarm") ?? "off";
    internal bool IsVirtual => ProviderType is "session-hash" or "failover";
    internal bool IsPlatform { get; init; }

    /// <summary>Requests use the installation's ChatGPT plan, with a token from its account.</summary>
    internal bool UsesChatGptPlan => Resolution?.DeclaredServiceId == ChatGptAccount.ServiceId;

    // The account's own facts about this model, when it was listed.
    internal ChatGptModel? AccountModel { get; init; }

    // Anthropic requests ask the API to drop thinking whose prefix changed instead of failing.
    internal bool DropsMismatchedThinking { get; init; }
    internal IReadOnlyList<string> MissingSecrets { get; init; } = [];

    internal void RequireSecrets()
    {
        if (MissingSecrets.Count > 0)
            throw new ModelPreparationException(
                Foxwarm.Secrets.SecretUnavailableException.For("Model " + Key, MissingSecrets).Message
            );
    }

    internal bool AllowsIdleCompaction(string sessionId)
    {
        if (Configuration["idleCompactSessions"] is not JsonArray selectors)
            return true;
        var agent = SessionIdentity.Agent(sessionId);
        var agentSelector = agent + "/*";
        foreach (var item in selectors)
        {
            var selector = SessionWait.Text(item);
            if (
                selector == "*"
                || selector == sessionId
                || selector == agentSelector
                || selector == "*/main" && sessionId == SessionIdentity.Build(agent, "main")
            )
                return true;
        }
        return false;
    }

    internal Uri BaseUri =>
        new(
            BaseUrl ?? throw new InvalidDataException("Selected model has no base URL."),
            UriKind.Absolute
        );
}

internal sealed partial class HostModels
{
    internal static readonly string[] Efforts = ["none", "low", "medium", "high", "xhigh", "max"];
    private readonly Dictionary<string, ConcreteHostModel> entries = new(StringComparer.Ordinal);
    private readonly string[] displayKeys = [];
    // Keys of string-shorthand aliases. Each maps to its target leaf in `entries` but stays the
    // key that is listed, stored and reported.
    // Setup drops these concrete-only fields when a provider is converted to a virtual route.
    internal static readonly IEnumerable<string> VirtualProviderConcreteFields = new[]
    {
        "models",
        "model",
        "service",
        "listPrices",
        "knownAs",
        "baseUrl",
        "apiKey",
        "requestCompression",
        "extraFields",
        "extraHeaders",
        "pricing",
        "contextLimit",
        "maxOutput",
        "providerImageOutputFormat",
        "maxRequestImageBytes",
        "maxRequestImages",
        "imageInput",
        "audioInput",
        "textRedaction",
        "streamContentInactivityTimeoutMs",
        "effort",
        "historyReasoningField",
        "asyncCompact",
        "compactPrewarm",
        "idleCompactMinutes",
        "idleCompactMinContextPercent",
        "idleCompactSessions",
        "disallowEmptyResponse",
        "keepReasoningOnError",
        MessageEffort.Option,
        "messageThreads",
        "webSearch",
        "imageGeneration",
        "sameProviderAs",
    }.Concat(ResponsesWsSettings.Fields);

    private readonly HashSet<string> namedAliases = new(StringComparer.Ordinal);
    private readonly string defaultKey = "";
    private readonly ModelConfiguration? owner;
    internal ModelConfiguration? ConfigurationOwner => owner;
    internal PlatformBudget? PlatformBudget { get; set; }
    internal ChatGptAccount? ChatGpt { get; private init; }
    internal TextRedactionKnownLabels KnownLabels { get; private init; } =
        TextRedactionKnownLabels.Default;
    private IReadOnlyList<int> defaultRetryIntervals = DefaultRetryIntervalsMs;
    internal double PresentationContextLimit { get; private init; } = 200000;
    internal double CompactKeepFraction { get; private init; } = .3;
    internal double CompactThresholdFraction { get; private init; } = .85;
    internal double MemoryWarningThresholdFraction { get; private init; } = .15;

    // Setup probes the provider default separately from its models. Platform connections
    // are never copied into this tenant-facing lookup.
    internal IReadOnlyDictionary<string, Connection> ProviderConnections { get; private init; } =
        new Dictionary<string, Connection>(StringComparer.Ordinal);

    // Optional independent GPT-Live connection from models.yaml; null when absent or lacking a
    // usable credential.
    internal LiveConnection? Live { get; private init; }

    internal HostModels(ModelConfiguration owner)
    {
        this.owner = owner;
    }

    private HostModels(
        string key,
        Dictionary<string, ConcreteHostModel> entries,
        string[] display,
        HashSet<string> aliases
    )
    {
        defaultKey = key;
        this.entries = entries;
        displayKeys = display;
        namedAliases = aliases;
    }

    internal HostModels Capture() => owner?.Capture() ?? this;

    internal Task<HostModels> CaptureAsync() => owner?.CaptureAsync() ?? Task.FromResult(this);

    internal IReadOnlyList<int> GetRetryIntervals(string key)
    {
        if (owner is not null)
            return Capture().GetRetryIntervals(key);
        return entries.TryGetValue(key, out var model)
            ? model.RetryIntervalsMs
            : defaultRetryIntervals;
    }

    public string DefaultKey => owner is null ? defaultKey : Capture().DefaultKey;

    // Session preferences belong to a captured catalog, never to a provider or route.
    internal string? IgnoredDefaultModel { get; private init; }
    internal string? DefaultEffort { get; private init; }
    internal string? DefaultChildModel { get; private init; }
    internal string? DefaultChildEffort { get; private init; }

    internal string? EffectiveEffort(ConcreteHostModel model, string? raw) =>
        (raw ?? DefaultEffort) is { } requested && model.AllowedEfforts.Contains(requested)
            ? requested
            : model.DefaultEffort;

    public ConcreteHostModel Resolve(string? rawKey)
    {
        if (owner is not null)
            return Capture().Resolve(rawKey);
        return rawKey is not null && entries.TryGetValue(rawKey, out var selected) ? selected
            : entries.TryGetValue(defaultKey, out var fallback) ? fallback
            : throw new InvalidDataException("No model is configured.")
            {
                Data = { ["modelFailureCause"] = "no-model" },
            };
    }

    public bool Contains(string key) =>
        owner is null ? entries.ContainsKey(key) : Capture().Contains(key);

    // The other catalog keys of a key's leaf: the bare provider key of a single-model provider,
    // the provider-qualified key and every string alias of that leaf.
    public IReadOnlyList<string> Aliases(string key)
    {
        if (owner is not null)
            return Capture().Aliases(key);
        if (!entries.TryGetValue(key, out var model))
            return [];
        return entries
            .Where(entry => entry.Key != key && entry.Value.Key == model.Key)
            .Select(entry => entry.Key)
            .Order(StringComparer.Ordinal)
            .ToArray();
    }

    // The key a configured selection is listed and reported under: a lookup alias, such as the
    // bare provider key of a single-model provider, becomes its provider-qualified key. A string
    // alias stays itself. Unknown keys are returned unchanged.
    [return: System.Diagnostics.CodeAnalysis.NotNullIfNotNull(nameof(key))]
    public string? Canonical(string? key)
    {
        if (owner is not null)
            return Capture().Canonical(key);
        return key is not null && !namedAliases.Contains(key) && entries.TryGetValue(key, out var model)
            ? model.Key
            : key;
    }

    // Listed entries. A string alias is presented under its own key as providerType `alias`
    // with its target, and with the target's capabilities.
    public IReadOnlyList<ConcreteHostModel> Options =>
        owner is null
            ? displayKeys
                .Select(key =>
                    namedAliases.Contains(key)
                        ? entries[key] with
                        {
                            Key = key,
                            ProviderKey = key,
                            ModelId = "",
                            ProviderType = "alias",
                            Targets = [entries[key].Key],
                        }
                        : entries[key] with { Key = key }
                )
                .ToArray()
            : Capture().Options;
    internal IEnumerable<ConcreteHostModel> NonAliasOptions =>
        Options.Where(model => model.ProviderType != "alias");

    internal IReadOnlyCollection<ConcreteHostModel> All =>
        owner is null ? entries.Values : Capture().All;

    public (
        ConcreteHostModel Model,
        string? RawModel,
        string? RequestedEffort,
        string? EffectiveEffort
    ) Select(SessionSnapshot snapshot) => Select(snapshot.AuthorityEnvelope);

    public (
        ConcreteHostModel Model,
        string? RawModel,
        string? RequestedEffort,
        string? EffectiveEffort
    ) Select(JsonObject envelope)
    {
        if (owner is not null)
            return Capture().Select(envelope);
        var rawModel = SessionWait.Text(envelope["model"]);
        var rawEffort = SessionWait.Text(envelope["effort"]);
        var model = Resolve(rawModel);
        return (model, rawModel, rawEffort ?? DefaultEffort, EffectiveEffort(model, rawEffort));
    }

    // Explicit dependency injection for low-level host tests, not a runtime file format.
    internal static HostModels ForTest(ResponsesClientOptions options)
    {
        var model = new ConcreteHostModel(
            options.ConcreteModelId,
            options.ConcreteModelId,
            options.RequestModel,
            "openai-responses",
            options.BaseUri.ToString(),
            options.Token,
            200000,
            Efforts,
            "high",
            new JsonObject
            {
                ["maxOutput"] = options.MaxOutputTokens,
                ["providerImageOutputFormat"] = "webp",
            },
            []
        );
        return new HostModels(
            model.Key,
            new Dictionary<string, ConcreteHostModel> { [model.Key] = model },
            [model.Key],
            []
        );
    }

    private sealed record RawLeafSpec(
        string ProviderKey,
        string Id,
        string Key,
        string Type,
        KnownServiceRow? DeclaredService,
        ListPricesOptions ListPrices,
        JsonObject Provider,
        JsonObject? Model,
        ResponsesWsSettings WsSettings,
        string? UpstreamModelId,
        string? KnownAs,
        string? SameModelAs,
        bool SingleModelAlias
    )
    {
        internal ChatGptModel? AccountModel { get; init; }
    }

    internal static ConcreteHostModel RebuildLeafForPreview(
        ConcreteHostModel existingLeaf,
        JsonObject provider,
        JsonObject? model,
        JsonObject defaults,
        JsonObject llm,
        KnownModels known
    )
    {
        var declaredService = known.FindService(existingLeaf.Resolution?.DeclaredServiceId);
        var listPrices = provider.ContainsKey("listPrices")
            ? ModelUsageCost.ValidateListPrices(provider["listPrices"])
            : ListPricesOptions.Default;
        var spec = new RawLeafSpec(
            existingLeaf.ProviderKey,
            existingLeaf.ModelId,
            existingLeaf.Key,
            existingLeaf.ProviderType,
            declaredService,
            listPrices,
            provider,
            model,
            existingLeaf.WsSettings,
            Text(existingLeaf.Configuration, "upstreamModelId"),
            Text(existingLeaf.Configuration, "knownAs"),
            Text(existingLeaf.Configuration, "sameModelAs"),
            SingleModelAlias: false
        )
        {
            AccountModel = existingLeaf.AccountModel,
        };
        return Build(
            spec,
            existingLeaf.Resolution?.Match ?? KnownModelMatch.None,
            known,
            defaults,
            llm
        );
    }

    internal static HostModels Parse(
        JsonObject root,
        JsonObject app,
        KnownModels? knownModels = null,
        PlatformModels? platform = null,
        Func<string, string?>? lookupSecret = null,
        bool install = false,
        ChatGptAccount? chatGpt = null
    )
    {
        var known = knownModels ?? KnownModels.Default;
        // Resolve a shared provider credential once for the whole captured catalog.
        if (lookupSecret is { } lookup)
        {
            var values = new Dictionary<string, string?>(StringComparer.Ordinal);
            lookupSecret = name => values.TryGetValue(name, out var value)
                ? value
                : values[name] = lookup(name);
        }
        Foxwarm.Secrets.SecretReferences.Validate(
            root,
            Foxwarm.Secrets.SecretSinks.Models,
            "Models configuration"
        );
        var providers = root["providers"] ?? root["models"];
        if (providers is not JsonObject source)
            throw new InvalidDataException(
                "Expected root providers (preferred) or legacy models object in models config."
            );
        // Platform leaves were resolved at deployment startup with no tenant app, defaults or secrets.
        var models = platform?.TenantEntries(root, install) ?? new Dictionary<string, ConcreteHostModel>(StringComparer.Ordinal);
        var display = new List<string>();
        var platformProviders = platform?.Catalog.Options.Select(leaf => leaf.ProviderKey).ToHashSet(StringComparer.Ordinal);
        var virtuals = new List<(string Key, JsonObject Config)>();
        var aliases = new List<(string Key, string Target)>();
        var connections = new Dictionary<string, Connection>(StringComparer.Ordinal);
        var rawLeaves = new List<RawLeafSpec>();
        var rawLeavesByKey = new Dictionary<string, RawLeafSpec>(StringComparer.Ordinal);
        var llm = app["llm"] as JsonObject ?? new JsonObject();
        var defaults = root.ContainsKey("defaults")
            ? root["defaults"] as JsonObject
                ?? throw new InvalidDataException("Models defaults must be an object.")
            : new JsonObject();
        ValidateDefaults(defaults, "defaults", rejectUnknown: true);
        var wsDefaults = ResponsesWsSettings.Default.Overlay(defaults, "openai-ws");
        ValidateDefaults(llm, "llm", modelsScope: false);
        foreach (var (providerKey, raw) in source)
        {
            if (raw is JsonValue alias && alias.TryGetValue<string>(out var target))
            {
                if (target.Trim().Length == 0)
                    throw new InvalidDataException("Provider alias requires a nonempty target.");
                aliases.Add((providerKey, target.Trim()));
                continue;
            }
            var provider =
                raw as JsonObject
                ?? throw new InvalidDataException("Provider must be an object or alias string.");
            foreach (var field in new[] { "upstreamModelId", "sameModelAs", "knownAs" })
                if (provider.ContainsKey(field))
                    throw new InvalidDataException(field + " belongs on model objects.");
            var explicitType = ExplicitProviderType(provider);
            if (explicitType is "session-hash" or "failover")
            {
                virtuals.Add((providerKey, provider));
                continue;
            }
            KnownServiceRow? declaredService = null;
            if (provider.ContainsKey("service"))
            {
                var serviceId = Text(provider, "service")?.Trim();
                if (string.IsNullOrEmpty(serviceId))
                    throw new InvalidDataException("service must be a nonempty string.");
                declaredService =
                    known.FindService(serviceId)
                    ?? throw new InvalidDataException("Unknown service: " + serviceId + ".");
                if (provider.ContainsKey("baseUrl"))
                    throw new InvalidDataException("service cannot be combined with baseUrl.");
            }
            var plan = declaredService?.Id == ChatGptAccount.ServiceId;
            if (plan)
                RequireChatGptProvider(source, providerKey, provider);
            var type = explicitType ?? declaredService?.ProviderType ?? "openai";
            if (!SetupProviderRequests.IsSupportedProviderType(type))
                throw new InvalidDataException("Unsupported providerType: " + type + ".");
            if (declaredService is not null && !declaredService.SupportsProtocol(type))
                throw new InvalidDataException(
                    $"Service {declaredService.Id} does not support providerType {type}."
                );
            var listPrices = provider.ContainsKey("listPrices")
                ? ModelUsageCost.ValidateListPrices(provider["listPrices"])
                : ListPricesOptions.Default;
            ValidateDefaults(provider, "Provider " + providerKey);
            foreach (var key in new[] { "targets", "failureThreshold", "cooldownMs" })
                if (provider.ContainsKey(key))
                    throw new InvalidDataException(
                        "Concrete provider forbids routing field " + key + "."
                    );
            var wsSettings = (
                type == "openai-ws" ? wsDefaults : ResponsesWsSettings.Default
            ).Overlay(provider, type);
            connections[providerKey] = ResolveConnection(
                provider, null, type, declaredService, llm, known, lookupSecret
            );
            var members = Members(provider);
            if (members.Length > 0 && provider.ContainsKey("pricing"))
                throw new InvalidDataException(
                    "pricing belongs on individual model objects, or a concrete provider without models."
                );
            if (members.Length == 0)
            {
                var spec = new RawLeafSpec(
                    providerKey,
                    "",
                    providerKey,
                    type,
                    declaredService,
                    listPrices,
                    provider,
                    null,
                    wsSettings,
                    null,
                    null,
                    null,
                    SingleModelAlias: false
                );
                rawLeaves.Add(spec);
                rawLeavesByKey[spec.Key] = spec;
                display.Add(providerKey);
            }
            foreach (var member in members)
            {
                var item = member as JsonObject;
                var id = item is null
                    ? SessionWait.Text(member)
                        ?? throw new InvalidDataException(
                            "Model list entries require string IDs or objects."
                        )
                    : Text(item, "id")?.Trim() ?? "";
                if (item is not null && id.Length == 0)
                    throw new InvalidDataException("Model object requires a nonempty id.");
                string? upstream = null;
                string? knownAs = null;
                string? sameModelAs = null;
                if (item is not null)
                {
                    if (item.ContainsKey("upstreamModelId"))
                    {
                        upstream = Text(item, "upstreamModelId")?.Trim();
                        if (string.IsNullOrEmpty(upstream))
                            throw new InvalidDataException(
                                "upstreamModelId must be a nonempty string."
                            );
                    }
                    if (item.ContainsKey("knownAs"))
                    {
                        knownAs = Text(item, "knownAs")?.Trim();
                        if (string.IsNullOrEmpty(knownAs))
                            throw new InvalidDataException("knownAs must be a nonempty string.");
                    }
                    foreach (var forbidden in new[] { "sameProviderAs", "service", "listPrices" })
                        if (item.ContainsKey(forbidden))
                            throw new InvalidDataException(
                                forbidden + " belongs on provider objects."
                            );
                    sameModelAs = ModelHistoryCompatibility.Reference(item, "sameModelAs");
                }
                var key = providerKey + "/" + id;
                var spec = new RawLeafSpec(
                    providerKey,
                    id,
                    key,
                    type,
                    declaredService,
                    listPrices,
                    provider,
                    item,
                    wsSettings,
                    upstream,
                    knownAs,
                    sameModelAs,
                    SingleModelAlias: members.Length == 1
                )
                {
                    AccountModel = plan ? chatGpt?.FindModel(upstream ?? id) : null,
                };
                rawLeaves.Add(spec);
                rawLeavesByKey[key] = spec;
                display.Add(key);
            }
        }

        // Resolve built-in matches across concrete leaves (including sameModelAs chains).
        var matchCache = new Dictionary<string, KnownModelMatch>(StringComparer.Ordinal);
        KnownModelMatch ResolveKnownMatch(RawLeafSpec spec, HashSet<string> visiting)
        {
            if (matchCache.TryGetValue(spec.Key, out var cached))
                return cached;
            var match = known.Match(
                spec.Id,
                spec.UpstreamModelId,
                spec.KnownAs,
                sameModelMatch: () =>
                {
                    if (spec.SameModelAs is null)
                        return null;
                    if (
                        !rawLeavesByKey.TryGetValue(
                            spec.ProviderKey + "/" + spec.SameModelAs,
                            out var target
                        ) && !rawLeavesByKey.TryGetValue(spec.SameModelAs, out target)
                    )
                        return null;
                    if (!visiting.Add(target.Key))
                        return null;
                    try
                    {
                        return ResolveKnownMatch(target, visiting);
                    }
                    finally
                    {
                        visiting.Remove(target.Key);
                    }
                }
            );
            matchCache[spec.Key] = match;
            return match;
        }

        foreach (var spec in rawLeaves)
        {
            var visiting = new HashSet<string>(StringComparer.Ordinal) { spec.Key };
            var match = ResolveKnownMatch(spec, visiting);
            var leaf = Build(spec, match, known, defaults, llm, lookupSecret);
            if (leaf.UsesChatGptPlan && chatGpt is not null)
                leaf = leaf with { BaseUrl = chatGpt.Endpoints.Api };
            models[spec.Key] = leaf;
            // The bare provider key of a single-model provider stays a lookup alias; the
            // provider-qualified key is the one listed and reported.
            if (spec.SingleModelAlias && platform?.Catalog.Contains(spec.ProviderKey) != true && platformProviders?.Contains(spec.ProviderKey) != true)
                models[spec.ProviderKey] = leaf;
        }
        // A string alias selects its target leaf: the same entry, without routing or settings of
        // its own. Virtual targets below may name it and resolve to that leaf.
        var aliasKeys = aliases.Select(alias => alias.Key).ToHashSet(StringComparer.Ordinal);
        if (platform is not null)
            aliasKeys.UnionWith(platform.Catalog.namedAliases);
        foreach (var (key, target) in aliases)
        {
            if (
                aliasKeys.Contains(target)
                || virtuals.Any(entry => entry.Key == target)
                || !models.TryGetValue(target, out var leaf)
            )
            {
                if (key == "advisor")
                    throw new InvalidDataException(
                        "Advisor still refers to an unavailable model. Choose another model for Advisor or set it to Unset."
                    ) { Data = { ["advisorTargetMissing"] = true } };
                throw new InvalidDataException(
                    "Provider alias " + key + " requires a known concrete model target."
                );
            }
            models[key] = leaf;
            display.Add(key);
        }
        foreach (var (key, config) in virtuals)
        {
            var type = ProviderType(config);
            foreach (var forbidden in VirtualProviderConcreteFields)
                if (config.ContainsKey(forbidden))
                    throw new InvalidDataException("Virtual provider forbids " + forbidden + ".");
            if (
                type == "session-hash"
                && (config.ContainsKey("failureThreshold") || config.ContainsKey("cooldownMs"))
            )
                throw new InvalidDataException("Session-hash provider forbids failover fields.");
            var targets =
                config["targets"] as JsonArray
                ?? throw new InvalidDataException("Virtual provider requires targets array.");
            if (targets.Count < (type == "failover" ? 2 : 1))
                throw new InvalidDataException("Virtual provider has too few targets.");
            var leaves = targets
                .Select(target =>
                {
                    var name = SessionWait.Text(target)?.Trim();
                    if (
                        string.IsNullOrEmpty(name)
                        || name == key
                        || virtuals.Any(entry => entry.Key == name)
                        || !models.TryGetValue(name, out var leaf)
                    )
                        throw new InvalidDataException(
                            "Virtual provider requires known concrete targets."
                        );
                    return leaf;
                })
                .ToArray();
            // Another target would change who pays without the user choosing it.
            if (leaves.Any(leaf => leaf.UsesChatGptPlan))
                throw new InvalidDataException("ChatGPT models can't be targets of a virtual model.");
            if (leaves.Select(leaf => leaf.Key).Distinct().Count() != leaves.Length)
                throw new InvalidDataException("Virtual provider has duplicate canonical targets.");
            var resolved = (JsonObject)config.DeepClone();
            resolved["failureThreshold"] = Positive(
                config["failureThreshold"],
                5,
                "failureThreshold"
            );
            resolved["cooldownMs"] = Positive(config["cooldownMs"], 600000, "cooldownMs");
            var canonicalTargets = leaves.Select(leaf => leaf.Key).ToArray();
            resolved["targets"] = new JsonArray(
                canonicalTargets.Select(target => (JsonNode?)JsonValue.Create(target)).ToArray()
            );
            resolved["asyncCompact"] = leaves.All(leaf =>
                !ModelRoutingFingerprint.False(leaf.Configuration["asyncCompact"])
            );
            // Presentation only; each request still decides from its concrete target.
            resolved["imageInput"] = leaves.All(leaf => leaf.ImageInput);
            resolved["audioInput"] = leaves.All(leaf => leaf.AudioInput);
            resolved["fingerprint"] = ModelRoutingFingerprint.Build(
                type,
                canonicalTargets,
                leaves,
                Positive(resolved["failureThreshold"], 5, "failureThreshold"),
                Positive(resolved["cooldownMs"], 600000, "cooldownMs")
            );
            models[key] = new ConcreteHostModel(
                key,
                key,
                "",
                type,
                null,
                "",
                leaves.Min(leaf => leaf.ContextLimit),
                Efforts
                    .Where(effort => leaves.Any(leaf => leaf.AllowedEfforts.Contains(effort)))
                    .ToArray(),
                null,
                resolved,
                leaves.Select(leaf => leaf.Key).ToArray()
            )
            {
                RetryIntervalsMs = ReadRetryIntervals(config, ReadRetryIntervals(defaults)),
            };
            display.Add(key);
        }
        var compatibility = ModelHistoryCompatibility.Build(models);
        foreach (var key in models.Keys.ToArray())
            models[key] = models[key] with { HistoryCompatibility = compatibility };
        var ordered = (platform?.Catalog.displayKeys ?? []).Concat(source
            .SelectMany(provider =>
                display.Where(key =>
                    (aliasKeys.Contains(key) ? key : models[key].ProviderKey) == provider.Key
                )
            ))
            .ToArray();
        var configured = SessionWait.Text(root["default"]);
        var requested = platform is null ? configured : Text(root, "default") ?? platform.Catalog.DefaultKey;
        var selected =
            requested is not null && aliasKeys.Contains(requested) ? requested
            : requested is not null && models.TryGetValue(requested, out var named) ? named.Key
            : ordered.FirstOrDefault() ?? requested ?? "";
        string? EffortPreference(string field)
        {
            if (!root.ContainsKey(field))
                return null;
            if (Text(root, field) is { } value && Efforts.Contains(value))
                return value;
            throw new InvalidDataException(field + " must be a canonical effort string.");
        }
        // A retired platform or local model must not prevent loading the remaining catalog.
        var child = Text(root, "defaultChildModel")?.Trim();
        if (child is null || !models.TryGetValue(child, out var childEntry))
            child = null;
        else if (!aliasKeys.Contains(child))
            child = childEntry.Key;
        return new HostModels(selected, models, ordered, aliasKeys)
        {
            IgnoredDefaultModel = root.ContainsKey("default") && (configured is null || !models.ContainsKey(configured))
                ? configured ?? (root["default"] is JsonValue scalar ? scalar.ToString() : "<invalid>")
                : null,
            DefaultEffort = EffortPreference("defaultEffort"),
            DefaultChildModel = child,
            DefaultChildEffort = EffortPreference("defaultChildEffort"),
            ProviderConnections = connections,
            ChatGpt = chatGpt,
            Live = ParseLive(root, lookupSecret),
            KnownLabels = TextRedactionKnownLabels.FromDefaults(defaults),
            defaultRetryIntervals = ReadRetryIntervals(defaults),
            PresentationContextLimit = PositiveSetting(
                llm["contextLimit"],
                200000,
                "llm.contextLimit"
            ),
            CompactKeepFraction =
                SessionWait.Number(llm["compactKeepPercent"] ?? llm["compactPercent"]) ?? .3,
            CompactThresholdFraction = SessionWait.Number(llm["compactThresholdPercent"]) ?? .85,
            MemoryWarningThresholdFraction =
                SessionWait.Number(llm["memoryWarningThresholdPercent"]) ?? .15,
        };
    }

    // The plan's token may go only to OpenAI, and one installation has one account.
    private static void RequireChatGptProvider(JsonObject providers, string key, JsonObject provider)
    {
        foreach (var scope in Members(provider).OfType<JsonObject>().Prepend(provider))
            foreach (var field in new[] { "apiKey", "apiKeyFile", "baseUrl", "extraHeaders" })
                if (scope.ContainsKey(field))
                    throw new InvalidDataException("The ChatGPT provider doesn't accept " + field + ".");
        if (Members(provider).Length == 0)
            throw new InvalidDataException("The ChatGPT provider requires models.");
        if (
            providers.Any(other =>
                other.Key != key
                && other.Value is JsonObject value
                && Text(value, "service")?.Trim() == ChatGptAccount.ServiceId
            )
        )
            throw new InvalidDataException("Only one ChatGPT provider can be configured.");
    }

    // Report only when loading a catalog, never while previewing drafts or rebuilding leaves.
    internal void LogPricingWarnings()
    {
        foreach (var (key, model) in Entries)
            if (key == model.Key && !model.IsPlatform && model.Resolution?.IgnoredPricingFields is { Count: > 0 } fields)
                Console.Error.WriteLine(
                    $"Warning: model {key} ignores unknown pricing fields: {string.Join(", ", fields)}.".ReplaceLineEndings(" ")
                );
    }

    // Model entries of a concrete provider: `models`, or the singular `model` alias.
    internal static JsonNode?[] Members(JsonObject provider)
    {
        var rawMembers = provider["models"] ?? provider["model"];
        return rawMembers is JsonArray list ? list.ToArray()
            : rawMembers is null || SessionWait.Text(rawMembers) == "" ? []
            : rawMembers is JsonValue value && value.TryGetValue<string>(out _) ? [rawMembers]
            : throw new InvalidDataException(
                "Provider models must be a string or array of IDs/model objects."
            );
    }

    // Catalog keys with their models, including the provider alias of a single-model provider.
    internal IEnumerable<KeyValuePair<string, ConcreteHostModel>> Entries =>
        owner is null ? entries : Capture().Entries;

    internal static string? ExplicitProviderType(JsonObject provider)
    {
        foreach (var field in new[] { "providerType", "provider" })
        {
            var raw = provider[field];
            if (
                raw is null
                || SessionWait.Text(raw) == ""
                || SessionWait.Number(raw) == 0
                || raw is JsonValue flag && flag.TryGetValue<bool>(out var enabled) && !enabled
            )
                continue;
            return SessionWait.Text(raw)
                ?? throw new InvalidDataException("Unsupported providerType.");
        }
        return null;
    }

    internal static string ProviderType(JsonObject provider, KnownModels? knownModels = null)
    {
        if (ExplicitProviderType(provider) is { } explicitType)
            return explicitType;
        if (
            Text(provider, "service") is { } serviceId
            && (knownModels ?? KnownModels.Default).FindService(serviceId) is { } service
        )
            return service.ProviderType;
        return "openai";
    }

    internal static string? Text(JsonObject data, string key) =>
        SessionWait.Text(data[key]) is { Length: > 0 } value ? value : null;

    internal static double PositiveSetting(JsonNode? data, double fallback, string label) =>
        data is null ? fallback : PositiveSetting(data, label);

    internal static double PositiveSetting(JsonNode? data, string label)
    {
        var number = SessionWait.Number(data);
        return
            number is > 0
            && double.IsFinite(number.Value)
            && Math.Floor(number.Value) == number.Value
            ? number.Value
            : throw new InvalidDataException(label + " must be a positive integer.");
    }

    internal static int Positive(JsonNode? data, int fallback, string label) =>
        data is null ? fallback : Integer(data, label, 1);

    internal static int Integer(JsonNode? data, string label, int minimum)
    {
        var number = SessionWait.Number(data);
        return
            number >= minimum
            && number <= int.MaxValue
            && double.IsFinite(number.Value)
            && Math.Floor(number.Value) == number.Value
            ? (int)number.Value
            : throw new InvalidDataException(
                label
                    + (
                        minimum == 1
                            ? " must be a positive integer."
                            : " must be a nonnegative integer."
                    )
            );
    }
}
