using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using YamlDotNet.RepresentationModel;
using YamlDotNet.Serialization;

namespace Foxwarm.Models;

/// <summary>
/// The stores of a configuration that doesn't live in data-root files (hosted mode): the
/// tenant's configuration documents, the operator's deployment configuration (already checked
/// to hold only deployment paths), the instance secrets and the instance credentials.
/// </summary>
internal sealed record ConfigurationSources(
    IConfigDocumentStore Documents,
    JsonObject Deployment,
    Func<HostPaths, Foxwarm.Secrets.InstanceSecrets> Secrets,
    IInstanceCredentials Credentials
)
{
    /// <summary>The tenant's operator ceiling (hosted mode); null means none.</summary>
    internal Foxwarm.Tools.IOperatorCeilingSource? OperatorCeiling { get; init; }

    /// <summary>The tenant's profile, which selects the paths its <c>config</c> document may hold.</summary>
    internal TenantProfile Profile { get; init; }
    internal PlatformModels? Platform { get; init; }
    internal PlatformBudget? PlatformBudget { get; init; }
}

internal sealed partial class ModelConfiguration
{
    private readonly StoreGate gate = new();
    private readonly JsonObject? deployment;
    private readonly IInstanceCredentials? credentials;
    private readonly SemaphoreSlim mutation = new(1);
    private readonly SemaphoreSlim appPersistence = new(1);
    private readonly JsonObject app;
    internal PlatformModels? Platform { get; }
    internal PlatformBudget? PlatformBudget { get; }
    private HostModels? catalog;
    private string? cachedRaw;
    private long cachedSecretGeneration;

    // Set when the cached catalog was resolved while the store was locked; restoring the
    // key or store file then refreshes the catalog without a configuration change.
    private bool cachedWhileLocked;
    internal HostPaths Paths { get; }

    // Where the app, models and other configuration documents live.
    internal IConfigDocumentStore Documents { get; }

    // Paths of the stored tenant app document that the load left out because they aren't
    // tenant settings (hosted mode); logged once at load.
    internal IReadOnlyList<string> IgnoredAppPaths { get; private set; } = [];

    // The operator ceiling the tool authorization evaluates before the tenant policy; null in
    // file mode.
    internal Foxwarm.Tools.IOperatorCeilingSource? OperatorCeiling { get; }
    public string ActivePath { get; }
    public string TemplatePath { get; }
    internal string AppTemplatePath { get; }
    public string AppPath { get; }
    public string AppRaw { get; }
    internal AccessConfiguration Access { get; }

    internal JsonObject ConfigDiagnostics()
    {
        var raw = ReadCurrentAppRaw();
        return ConfigDiagnostics(raw, ConfigurationYaml.Parse(raw, "app config"));
    }

    private JsonObject ConfigDiagnostics(string raw, JsonObject current)
    {
        AppConfigurationRules.Validate(current);
        var configured = current["channels"] as JsonObject ?? new JsonObject();
        return new JsonObject
        {
            ["appConfigPath"] = AppPath,
            ["rawYaml"] = raw,
            ["channelsYaml"] = ChannelsYamlForResponse(current),
            ["channelCount"] = configured.Count,
        };
    }

    internal static string ChannelsYamlForResponse(JsonObject current) =>
        ChannelsYamlForObject(current["channels"] as JsonObject ?? new JsonObject());

    internal static string ChannelsYamlForObject(JsonObject channels) =>
        new SerializerBuilder()
            .WithQuotingNecessaryStrings()
            .Build()
            .Serialize(JsonNodeToObject(channels));

    internal Foxwarm.Channels.ManagedChannels? ManagedChannels { get; set; }

    internal JsonObject CurrentChannels() =>
        ConfigurationYaml.Parse(ReadCurrentAppRaw(), "app config")["channels"] as JsonObject
        ?? new JsonObject();

    internal JsonArray ChannelDiagnostics(bool webUiRunning, JsonObject? parsedApp = null)
    {
        var current = parsedApp ?? ConfigurationYaml.Parse(ReadCurrentAppRaw(), "app config");
        var channels = current["channels"] as JsonObject ?? new JsonObject();
        if (ManagedChannels is { } runtime)
            return runtime.Statuses(channels, webUiRunning);
        var result = new JsonArray();
        foreach (var (channelId, raw) in channels)
        {
            var config = raw as JsonObject ?? new JsonObject();
            var type = SessionWait.Text(config["type"])?.Trim();
            type = string.IsNullOrEmpty(type) ? channelId : type;
            var enabled =
                config["enabled"] is not JsonValue value
                || !value.TryGetValue<bool>(out var configuredEnabled)
                || configuredEnabled;
            var webUiIdConflict = channelId == "webui" && type != "webui";
            var isWebUi = channelId == "webui";
            var configured = isWebUi || IsConfigured(type, config);
            result.Add(
                new JsonObject
                {
                    ["channelId"] = channelId,
                    ["type"] = isWebUi ? "webui" : type,
                    ["managed"] = false,
                    ["running"] = isWebUi && webUiRunning,
                    ["configured"] = configured,
                    ["enabled"] = enabled,
                    ["details"] = new JsonArray(
                        webUiIdConflict ? "Main WebUI; This channel ID is already used by WebUI."
                        : isWebUi ? "Main WebUI"
                        : "External chat channels are unavailable on this server."
                    ),
                    ["lastError"] =
                        webUiIdConflict ? "This channel ID is already used by WebUI."
                        : isWebUi || !enabled ? null
                        : "External chat channels are unavailable on this server.",
                }
            );
        }
        if (webUiRunning && !channels.ContainsKey("webui"))
        {
            result.Add(
                new JsonObject
                {
                    ["channelId"] = "webui",
                    ["type"] = "webui",
                    ["managed"] = false,
                    ["running"] = true,
                    ["configured"] = true,
                    ["enabled"] = true,
                    ["details"] = new JsonArray("Main WebUI"),
                    ["lastError"] = null,
                }
            );
        }
        return result;
    }

    internal static bool IsConfigured(string type, JsonObject config) =>
        type switch
        {
            "telegram" => !string.IsNullOrWhiteSpace(SessionWait.Text(config["botToken"])),
            "matrix" => !string.IsNullOrWhiteSpace(SessionWait.Text(config["homeserver"]))
                && !string.IsNullOrWhiteSpace(SessionWait.Text(config["accessToken"]))
                && !string.IsNullOrWhiteSpace(SessionWait.Text(config["botUserId"])),
            "weixin" => !string.IsNullOrWhiteSpace(SessionWait.Text(config["token"])),
            "qqbot" => !string.IsNullOrWhiteSpace(SessionWait.Text(config["appId"]))
                && !string.IsNullOrWhiteSpace(SessionWait.Text(config["clientSecret"])),
            "wework" => !string.IsNullOrWhiteSpace(SessionWait.Text(config["webhookUrl"]))
                || (
                    SessionWait.Number(config["listenPort"]) is { } port
                    && port != 0
                    && !string.IsNullOrWhiteSpace(SessionWait.Text(config["listenPath"]))
                    && !string.IsNullOrWhiteSpace(SessionWait.Text(config["token"]))
                    && !string.IsNullOrWhiteSpace(SessionWait.Text(config["encodingAESKey"]))
                )
                || WeWorkWebSocketConfigured(config),
            _ => false,
        };

    internal static bool WeWorkWebSocketConfigured(JsonObject config) =>
        config["aibot"] is JsonObject aibot
        && aibot["websocket"] is JsonObject websocket
        && websocket["enabled"] is JsonValue enabled
        && enabled.TryGetValue<bool>(out var active)
        && active
        && !string.IsNullOrWhiteSpace(SessionWait.Text(websocket["botId"]))
        && !string.IsNullOrWhiteSpace(SessionWait.Text(websocket["secret"]));

    public HostModels Models { get; }
    internal JsonObject AppConfiguration => (JsonObject)app.DeepClone();
    internal Previews.PreviewDomain? PreviewDomain { get; }
    private volatile bool sessionAutoTitle;
    private long cachedAccountVersion;
    private volatile string? agentDefaultNode;

    // Applied live by Setup Config saves; hand edits apply at startup.
    internal bool SessionAutoTitleEnabled => sessionAutoTitle;
    internal string? AgentDefaultNode => agentDefaultNode;
    internal string ProviderImageOutputFormat { get; }
    public double MaxOutput { get; }
    public double CompactKeep { get; }
    public double CompactThreshold { get; }

    internal ModelConfiguration(string dataRoot)
        : this(HostPaths.ForDataRoot(dataRoot)) { }

    // Tests pass the addresses of their ChatGPT stand-in.
    internal ModelConfiguration(HostPaths paths, Foxwarm.ChatGpt.ChatGptEndpoints? chatGpt = null)
        : this(paths, null, chatGpt) { }

    internal ModelConfiguration(
        HostPaths paths,
        ConfigurationSources? sources,
        Foxwarm.ChatGpt.ChatGptEndpoints? chatGpt = null
    )
    {
        deployment = sources?.Deployment;
        Platform = sources?.Platform;
        PlatformBudget = sources?.PlatformBudget;
        credentials = sources?.Credentials;
        OperatorCeiling = sources?.OperatorCeiling;
        Profile = sources?.Profile;
        // The app file's location is captured before it is read; its `paths` section can move
        // only the other documents.
        var captured = sources?.Documents ?? new FileConfigDocuments(paths);
        ActivePath = captured.Locator(ConfigDocumentName.Models);
        TemplatePath = Path.Combine(paths.ResourceRoot, "templates", "models.example.yaml");
        AppTemplatePath = Path.Combine(paths.ResourceRoot, "templates", "config.example.yaml");
        AppPath = captured.Locator(ConfigDocumentName.Config);
        AppRaw = captured.Read(ConfigDocumentName.Config) is { } appBytes
            ? ConfigDocumentText.Decode(appBytes)
            : "";
        app = Effective(ConfigurationYaml.Parse(AppRaw, "app config"), load: true);
        AppConfigurationRules.Validate(app);
        PreviewDomain = Previews.PreviewDomain.Read(app);
        Paths = sources is null ? paths.WithConfiguration(app) : paths;
        Documents = sources?.Documents ?? new FileConfigDocuments(Paths);
        Access = new(app);
        Secrets = sources?.Secrets(Paths) ?? new Foxwarm.Secrets.InstanceSecrets(Paths.DataRoot);
        RegisterSecretSources();
        if (sources is null)
            ChatGpt = new(new Foxwarm.Storage.FileStateDocuments(Paths.DataRoot), Secrets, chatGpt);
        sessionAutoTitle = AppConfigurationRules.SessionAutoTitle(app);
        agentDefaultNode = AppConfigurationRules.AgentDefaultNode(app);
        var llm = app["llm"] as JsonObject;
        MaxOutput = HostModels.PositiveSetting(llm?["maxOutput"], 32768, "llm.maxOutput");
        var imageOutput = llm?["providerImageOutputFormat"];
        ProviderImageOutputFormat =
            llm?.ContainsKey("providerImageOutputFormat") != true ? "webp"
            : SessionWait.Text(imageOutput) is "webp" or "jpeg" ? SessionWait.Text(imageOutput)!
            : throw new InvalidDataException("llm.providerImageOutputFormat must be webp or jpeg.");
        double Fraction(string key, double fallback)
        {
            var raw = llm?[key];
            if (raw is null && key == "compactKeepPercent")
                raw = llm?["compactPercent"];
            if (raw is null)
                return fallback;
            var value = SessionWait.Number(raw);
            return value is > 0 and <= 1 && double.IsFinite(value.Value)
                ? value.Value
                : throw new InvalidDataException("Invalid llm." + key + ".");
        }
        CompactKeep = Fraction("compactKeepPercent", .3);
        CompactThreshold = Fraction("compactThresholdPercent", .85);
        Models = new HostModels(this);
    }

    // The transport consults the published catalog even when an in-flight request retains
    // its original leaf. A removed or retyped leaf keeps its captured connection settings.
    internal ResponsesWsSettings? PublishedWsSettings(string key)
    {
        lock (gate)
            return
                catalog?.Contains(key) == true
                && catalog.Resolve(key) is { ProviderType: "openai-ws" } leaf
                && leaf.Key == key
                ? leaf.WsSettings
                : null;
    }

    internal HostModels Capture()
    {
        using (gate.Enter())
            return Capture(ReadCurrentModelsRaw());
    }

    internal Task<HostModels> CaptureAsync(CancellationToken token = default) => gate.HoldAsync(async () =>
    {
        var bytes = await Documents.ReadAsync(ConfigDocumentName.Models, token).ConfigureAwait(false);
        var raw = bytes is null ? TemplateText() : ConfigDocumentText.Decode(bytes);
        return gate.InBody(() => Capture(raw));
    }, token);

    private HostModels Capture(string? raw)
    {
        if (raw is null)
            throw new InvalidDataException("Models configuration is missing.");
        var generation = Secrets.Store.Generation;
        var accountVersion = ChatGpt?.CatalogVersion ?? 0;
        if (
            catalog is not null
            && raw == cachedRaw
            && generation == cachedSecretGeneration
            && accountVersion == cachedAccountVersion
            && !(cachedWhileLocked && !Secrets.Locked)
        )
            return catalog;
        resolvedWhileLocked = false;
        var next = Validate(raw);
        Secrets.SetTextRedactionKnownLabels(next.KnownLabels);
        catalog = next;
        cachedRaw = raw;
        cachedSecretGeneration = generation;
        cachedAccountVersion = accountVersion;
        cachedWhileLocked = resolvedWhileLocked;
        return next;
    }

    private HostModels Validate(string raw, bool install = false, bool requireKnownDefault = false)
    {
        var document = ConfigurationYaml.Parse(raw, "models config", out var source);
        Platform?.RemoveCollisions(document, install);
        var next = HostModels.Parse(document, app, platform: Platform, lookupSecret: LookupModelSecret, install: install, chatGpt: ChatGpt);
        if (ChatGpt is null && next.All.Any(model => model.UsesChatGptPlan))
            throw new InvalidDataException("ChatGPT plans aren't available in this installation.");
        // Only a Setup save edits the user's selection. Imports and key migrations may carry
        // an existing file whose default has since retired.
        if (requireKnownDefault && next.IgnoredDefaultModel is { } missing)
        {
            var mark = DefaultField(source)!.Start;
            throw new InvalidDataException(
                $"Unknown default model or alias '{missing}' at line {mark.Line}. Choose a configured model or alias."
            ) { Data = { ["unknownDefaultModel"] = (missing, mark) } };
        }
        if (Platform?.IgnoredContextLimits(document) is { Length: > 0 } ignored)
            Console.Error.WriteLine($"Warning: ignoring platformContextLimits for unlisted models: {string.Join(", ", ignored)}.".ReplaceLineEndings(" "));
        next.LogPricingWarnings();
        next.PlatformBudget = PlatformBudget;
        return next;
    }

    // The parser has already validated merges and rejected duplicate keys. Follow only root
    // merges to find the field, never a nested default (such as an effort setting).
    private static YamlNode? DefaultField(YamlNode? source)
    {
        if (source is YamlMappingNode map)
            foreach (var (key, value) in map.Children)
            {
                if (key is YamlScalarNode { Value: "default" })
                    return key;
                if (key is YamlScalarNode { Value: "<<" } && DefaultField(value) is { } merged)
                    return merged;
            }
        if (source is YamlSequenceNode sequence)
            foreach (var item in sequence.Children)
                if (DefaultField(item) is { } field)
                    return field;
        return null;
    }

    /// <summary>
    /// Validates and resolves an unsaved models YAML draft without mutating active state,
    /// returning effective values, field provenance, built-in matches, suggestions and warnings.
    /// </summary>
    internal JsonObject PreviewEffective(string raw, bool includeRedundant = true)
    {
        var (rawRoot, catalog) = ResolveDraft(raw);
        var preview = ModelEffectivePreview.Build(
            rawRoot,
            catalog,
            app: app,
            includeRedundant: includeRedundant
        );
        if (catalog.IgnoredDefaultModel is { } ignoredDefault)
            preview["ignoredDefaultModel"] = ignoredDefault;
        if (catalog.DefaultChildModel is null && HostModels.Text(rawRoot, "defaultChildModel") is { } missing)
            preview["ignoredDefaultChildModel"] = missing;
        if (Platform?.IgnoredContextLimits(rawRoot) is { Length: > 0 } ignored)
            preview["ignoredPlatformContextLimits"] = Strings(ignored);
        return preview;
    }

    /// <summary>Resolves an unsaved models YAML draft without mutating active state.</summary>
    internal (JsonObject Root, HostModels Catalog) ResolveDraft(string raw)
    {
        var rawRoot = ConfigurationYaml.Parse(raw, "models config");
        Platform?.RemoveCollisions(rawRoot, install: true);
        using (gate.Enter())
        {
            var savedLocked = resolvedWhileLocked;
            try
            {
                return (rawRoot, HostModels.Parse(rawRoot, app, platform: Platform, lookupSecret: LookupModelSecret, install: true, chatGpt: ChatGpt));
            }
            finally
            {
                resolvedWhileLocked = savedLocked;
            }
        }
    }

    private static object? JsonNodeToObject(JsonNode? node)
    {
        if (node is null)
            return null;
        if (node is JsonObject obj)
            return obj.ToDictionary(pair => pair.Key, pair => JsonNodeToObject(pair.Value));
        if (node is JsonArray array)
            return array.Select(JsonNodeToObject).ToList();
        if (node is JsonValue value)
        {
            if (value.TryGetValue<string>(out var text))
                return text;
            if (value.TryGetValue<bool>(out var boolean))
                return boolean;
            if (SessionWait.Number(value) is { } number)
                return number;
        }
        return null;
    }

    // The operator's deployment settings in hosted mode; null in file mode.
    internal JsonObject? Deployment => (JsonObject?)deployment?.DeepClone();

    // The grant's profile determines which settings the tenant document may contain.
    internal TenantProfile? Profile { get; }

    // The profile name a hosted runtime records with its prompt snapshots; null in file mode.
    internal string? PromptProfile => Profile is { } profile ? TenantProfiles.Name(profile) : null;

    // The effective app configuration of an app document: the document itself in file mode,
    // otherwise the tenant document with the deployment settings laid over it. A tenant document
    // being installed or read at startup may hold no deployment or unavailable settings.
    // The effective app configuration over a tenant document. `tenantDocument` validates a
    // document being installed; `load` validates the stored one at startup, which leaves out
    // and logs paths that aren't tenant settings instead of refusing to start.
    private JsonObject Effective(JsonObject document, bool tenantDocument = false, bool load = false)
    {
        if (Profile is not { } profile)
            return document;
        if (load)
        {
            document = AppConfigurationSplit.LoadTenantDocument(document, profile, out var ignored);
            IgnoredAppPaths = ignored;
            if (ignored.Count > 0)
                Console.Error.WriteLine(
                    "Tenant app config: ignoring "
                        + string.Join(", ", ignored.Select(path => $"`{path}`"))
                        + (ignored.Count == 1 ? ", which isn't a tenant setting." : ", which aren't tenant settings.")
                );
        }
        else if (tenantDocument)
        {
            AppConfigurationSplit.RequireTenantDocument(document, profile);
            AppConfigurationSplit.RequireHostedChannels(document);
        }
        return AppConfigurationSplit.Merge(deployment!, document);
    }

    internal string ReadCurrentAppRaw() =>
        Documents.Read(ConfigDocumentName.Config) is { } bytes
            ? ConfigDocumentText.Decode(bytes)
            : "";

    // Whether a models configuration has been installed; before that, Setup is the first run.
    internal bool ModelsInstalled => Platform is not null || Documents.Exists(ConfigDocumentName.Models);

    // The installed models document as text, or null before the first save.
    private string? ReadInstalledModelsText() =>
        Documents.Read(ConfigDocumentName.Models) is { } bytes
            ? ConfigDocumentText.Decode(bytes)
            : null;

    // The installed models or app file as text, and whether it starts with a UTF-8 byte order
    // mark, for edits that rewrite parts of it in place.
    internal (string Text, bool Bom) ReadInstalledRaw(string target)
    {
        var bytes =
            Documents.Read(target == "models" ? ConfigDocumentName.Models : ConfigDocumentName.Config)
            ?? throw new InvalidOperationException(
                target == "models"
                    ? "No models configuration has been saved yet."
                    : "No app configuration has been saved yet."
            );
        var bom = bytes is [0xEF, 0xBB, 0xBF, ..];
        try
        {
            return (new UTF8Encoding(false, true).GetString(bom ? bytes[3..] : bytes), bom);
        }
        catch (DecoderFallbackException)
        {
            throw new InvalidDataException("The configuration file is not UTF-8 text.");
        }
    }

    // The models file the catalog reads: the installed file, or the template before the first
    // save. Null when neither exists.
    internal string? ReadCurrentModelsRaw() =>
        ReadInstalledModelsText() ?? TemplateText();

    private string? TemplateText() => Platform is not null ? "providers: {}" : File.Exists(TemplatePath) ? File.ReadAllText(TemplatePath, Encoding.UTF8) : null;

    internal JsonObject Diagnostics()
    {
        using (gate.Enter()) return Diagnostics(ReadInstalledModelsText());
    }

    internal Task<(JsonObject Models, JsonObject Config, JsonArray Channels)> SetupStatusAsync(CancellationToken token) =>
        gate.HoldAsync(async () =>
        {
            var models = await Documents.ReadAsync(ConfigDocumentName.Models, token).ConfigureAwait(false);
            var appBytes = await Documents.ReadAsync(ConfigDocumentName.Config, token).ConfigureAwait(false);
            var raw = appBytes is null ? "" : ConfigDocumentText.Decode(appBytes);
            var parsed = ConfigurationYaml.Parse(raw, "app config");
            return (Diagnostics(models is null ? null : ConfigDocumentText.Decode(models)), ConfigDiagnostics(raw, parsed), ChannelDiagnostics(true, parsed));
        }, token);

    private JsonObject Diagnostics(string? installed)
    {
        var exists = installed is not null;
        var raw = installed ?? "";
        var parsed = ConfigurationYaml.Parse(raw, "models config");
        var providers =
            (parsed["providers"] ?? parsed["models"]) as JsonObject ?? new JsonObject();
        var defaultModel = SessionWait.Text(parsed["default"]);
        var placeholder = new JsonArray();
        var drafts = new JsonArray();
        foreach (var (key, value) in providers)
        {
            var config = value is JsonObject obj
                ? obj
                : new JsonObject
                {
                    ["providerType"] = "alias",
                    ["targets"] = new JsonArray(SessionWait.Text(value)?.Trim()),
                };
            var declaredService = KnownModels.Default.FindService(
                HostModels.Text(config, "service")
            );
            var type =
                HostModels.Text(config, "providerType")
                ?? HostModels.Text(config, "provider")
                ?? declaredService?.ProviderType
                ?? "openai-completions";
            // Entries without connection settings of their own.
            var virtualModel = type is "session-hash" or "failover" or "alias";
            var secret = SessionWait.Text(config["apiKey"]) ?? "";
            var members =
                config["models"] as JsonArray
                ?? config["model"] as JsonArray
                ?? (
                    config["model"] is not null
                        ? new JsonArray(config["model"]!.DeepClone())
                        : new JsonArray()
                );
            if (!virtualModel && (members.Count == 0
                ? ModelApiKeys.IsPlaceholder(secret)
                : members.Any(member => ModelApiKeys.IsPlaceholder(
                    member is JsonObject item ? HostModels.Text(item, "apiKey") ?? secret : secret))))
                placeholder.Add((JsonNode?)key);
            var draftEntry = new JsonObject
            {
                ["id"] = key,
                ["providerType"] = type,
                ["isVirtual"] = virtualModel,
                ["baseUrl"] = config["baseUrl"]?.DeepClone() ?? JsonValue.Create(""),
                ["apiKey"] = secret,
                ["models"] = string.Join(
                    "\n",
                    members
                        .Select(member =>
                            SessionWait.Text(member) ?? SessionWait.Text(member?["id"])
                        )
                        .Where(id => !string.IsNullOrWhiteSpace(id))
                ),
                ["targets"] = config["targets"] is JsonArray targets
                    ? targets.DeepClone()
                    : new JsonArray(),
                ["failureThreshold"] =
                    config["failureThreshold"]?.DeepClone()
                    ?? (type == "failover" ? JsonValue.Create(5) : null),
                ["cooldownMs"] =
                    config["cooldownMs"]?.DeepClone()
                    ?? (type == "failover" ? JsonValue.Create(600000) : null),
                ["defaultModel"] =
                    defaultModel?.StartsWith(key + "/", StringComparison.Ordinal) == true
                        ? defaultModel[(key.Length + 1)..]
                        : "",
            };
            if (HostModels.Text(config, "service") is { } serviceName)
                draftEntry["service"] = serviceName;
            drafts.Add(draftEntry);
        }
        var diagnostics = new JsonObject
        {
            ["path"] = ActivePath,
            ["templatePath"] = TemplatePath,
            ["exists"] = exists,
            ["providerCount"] = providers.Count,
            ["defaultModel"] = defaultModel,
            ["rawYaml"] = raw,
            ["providers"] = drafts,
            ["hasPlaceholderSecrets"] = placeholder.Count > 0,
            ["placeholderProviders"] = placeholder,
            ["oobe"] = !exists && Platform is null,
        };
        if (Platform is not null)
        {
            diagnostics["platformNameCollisions"] = Strings(Platform.RemoveCollisions(parsed, install: false));
            if (Platform.IgnoredContextLimits(parsed) is { Length: > 0 } ignored)
                diagnostics["ignoredPlatformContextLimits"] = Strings(ignored);
        }
        return diagnostics;
    }

    internal string SafeAppError(Exception error) =>
        error is InvalidDataException or AuthorityCommittedException
            ? error.Message
            : "Configuration operation failed.";

    internal async Task<string> SafeStatusErrorAsync(Exception error, CancellationToken token)
    {
        if (error is InvalidDataException && error.Message.Contains("YAML at line", StringComparison.Ordinal)) return error.Message;
        try { return SafeError(error, models: await CaptureAsync(token)); }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
        catch { return "Models configuration validation failed."; }
    }

    internal JsonObject SetupErrorBody(Exception error, JsonObject? input)
    {
        var message = SafeError(error, input);
        var body = YamlSyntaxError.ErrorBody(message, error);
        if (error.Data["advisorTargetMissing"] is true)
            body["code"] = "UNKNOWN_ADVISOR_MODEL";
        if (error.Data["unknownDefaultModel"] is (string model, YamlDotNet.Core.Mark mark) && message == error.Message)
        {
            body["code"] = "UNKNOWN_DEFAULT_MODEL";
            body["model"] = model;
            body["line"] = (int)mark.Line;
            body["column"] = (int)mark.Column;
        }
        return body;
    }

    internal string SafeError(Exception error, JsonObject? incoming = null, HostModels? models = null)
    {
        var message = error is InvalidDataException or AuthorityCommittedException
            ? error.Message
            : "Configuration operation failed.";
        if (message.Contains("YAML at line", StringComparison.Ordinal))
            return message;
        try
        {
            var catalog = models ?? Capture();
            var secrets = catalog
                .All.SelectMany(model =>
                    new[] { model.Token }.Concat(
                        (
                            model.Configuration["extraHeaders"] as JsonObject ?? new JsonObject()
                        ).Select(pair => SessionWait.Text(pair.Value) ?? "")
                    )
                )
                .Concat(LiveSecrets(catalog.Live));
            var incomingSecrets = new List<string>();
            void Collect(JsonNode? node)
            {
                if (node is JsonArray list)
                {
                    foreach (var child in list)
                        Collect(child);
                    return;
                }
                if (node is not JsonObject obj)
                    return;
                foreach (var (key, value) in obj)
                {
                    if (key == "apiKey" && SessionWait.Text(value) is string token)
                        incomingSecrets.Add(token);
                    if (key == "extraHeaders" && value is JsonObject headers)
                        incomingSecrets.AddRange(
                            headers.Select(pair => SessionWait.Text(pair.Value) ?? "")
                        );
                    Collect(value);
                }
            }
            if (incoming?["yaml"] is JsonValue yaml && yaml.TryGetValue<string>(out var text))
                Collect(ConfigurationYaml.Parse(text, "models config"));
            else
                Collect(incoming);
            if (
                secrets
                    .Concat(incomingSecrets)
                    .Any(secret =>
                        secret.Length > 0 && message.Contains(secret, StringComparison.Ordinal)
                    )
            )
                return "Models configuration validation failed.";
        }
        catch
        {
            return "Models configuration validation failed.";
        }
        return message;
    }

    private static IEnumerable<string> LiveSecrets(LiveConnection? live)
    {
        if (live is null)
            yield break;
        yield return live.ApiKey;
        if (live.IceServers is null)
            yield break;
        foreach (var server in live.IceServers.OfType<JsonObject>())
            if (SessionWait.Text(server["credential"]) is { Length: > 0 } credential)
                yield return credential;
    }

    private static string JsString(JsonNode? value) =>
        value is null ? ""
        : value is JsonObject ? "[object Object]"
        : value is JsonArray array ? string.Join(",", array.Select(JsString))
        : value.ToString();
}
