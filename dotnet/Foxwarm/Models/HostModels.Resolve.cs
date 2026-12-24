using System.Text.Json.Nodes;
using Foxwarm.ChatGpt;
using Foxwarm.Secrets;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed partial class HostModels
{
    internal sealed record Connection(
        string Type,
        string BaseUrl,
        string Token,
        KnownServiceRow? Service,
        JsonObject Headers,
        List<string> MissingSecrets
    );

    // Select each field before looking up secrets. A missing overridden credential must
    // neither disable a sibling nor fall through to a different key.
    private static Connection ResolveConnection(
        JsonObject provider,
        JsonObject? model,
        string type,
        KnownServiceRow? declaredService,
        JsonObject llm,
        KnownModels known,
        Func<string, string?>? lookupSecret
    )
    {
        var family = type == "anthropic" ? "anthropic" : "openai";
        var url = model is null ? null : Text(model, "baseUrl")?.Trim();
        var service = url is null ? declaredService : null;
        url ??= service?.ResolveBaseUrl(type)
            ?? Text(provider, "baseUrl")
            ?? Text(llm, family + "BaseUrl")
            ?? (family == "anthropic" ? "https://api.anthropic.com" : "https://api.openai.com/v1");
        // A ChatGPT leaf has no configured key; each request gets the account's current token.
        var token = service?.Id == ChatGptAccount.ServiceId
            ? ""
            : (model is null ? null : Text(model, "apiKey"))
                ?? Text(provider, "apiKey")
                ?? Text(llm, family + "ApiKey")
                ?? "";
        var headers = Map(provider["extraHeaders"], "extraHeaders");
        foreach (var pair in Map(model?["extraHeaders"], "extraHeaders"))
            headers[pair.Key] = pair.Value?.DeepClone();
        var missing = new List<string>();
        if (lookupSecret is not null)
        {
            if (SecretReferences.Contains(token))
                token = SecretReferences.Resolve(token, lookupSecret, missing);
            foreach (var (name, value) in headers.ToArray())
                if (SessionWait.Text(value) is { } text && SecretReferences.Contains(text))
                    headers[name] = SecretReferences.Resolve(text, lookupSecret, missing);
        }
        return new(type, url, token, service ?? known.MatchServiceByBaseUrl(url), headers, missing);
    }

    private static ConcreteHostModel Build(
        RawLeafSpec spec,
        KnownModelMatch match,
        KnownModels known,
        JsonObject defaults,
        JsonObject llm,
        Func<string, string?>? lookupSecret = null
    )
    {
        var providerKey = spec.ProviderKey;
        var id = spec.Id;
        var type = spec.Type;
        var provider = spec.Provider;
        var model = spec.Model;
        var wsSettings = spec.WsSettings;
        var key = spec.Key;

        var config = (JsonObject)provider.DeepClone();
        config.Remove("models");
        config["providerType"] = type;
        config["model"] = id;
        if (spec.UpstreamModelId is not null)
            config["upstreamModelId"] = spec.UpstreamModelId;
        if (spec.KnownAs is not null)
            config["knownAs"] = spec.KnownAs;
        if (spec.SameModelAs is not null)
            config["sameModelAs"] = spec.SameModelAs;

        if (model is not null)
        {
            ValidateDefaults(model, "Model " + key);
            if (model.ContainsKey("baseUrl"))
            {
                AppConfigurationRules.HttpUrl(model["baseUrl"], $"Model {key}.baseUrl");
                config.Remove("service");
            }
            if (model.ContainsKey("apiKeyFile"))
                throw new InvalidDataException($"Model {key} requires apiKey instead of deployment-only apiKeyFile.");
            if (model.ContainsKey("apiKey") && string.IsNullOrWhiteSpace(Text(model, "apiKey")))
                throw new InvalidDataException($"Model {key}.apiKey must be a nonempty string.");
        }
        var connection = ResolveConnection(
            provider, model, type, spec.DeclaredService, llm, known, lookupSecret
        );
        config["baseUrl"] = connection.BaseUrl;
        config["apiKey"] = connection.Token;
        config["extraHeaders"] = connection.Headers;
        var endpointService = connection.Service;
        var builtin = match.Settings;
        var builtinSource = match.SettingsSource;
        // What the account reports about its model replaces the built-in facts of the same field.
        var factSource = spec.AccountModel is null ? builtinSource : "account";
        var plan = spec.DeclaredService?.Id == ChatGptAccount.ServiceId;
        if (plan)
            builtin = PlanSettings(builtin, spec.AccountModel);
        var fields = new Dictionary<string, ResolvedFieldProvenance>(StringComparer.Ordinal);
        var suggestions = new List<ModelSuggestion>();
        var warnings = new List<string>();

        if (match.UnknownKnownAs && spec.KnownAs is not null)
            warnings.Add(
                $"knownAs value \"{spec.KnownAs}\" was not found in the built-in model table."
            );

        // Helper for ordered candidate chains: first non-null wins, second non-null is exact fallback.
        static (JsonNode Value, string Source, JsonNode? FallbackValue, string? FallbackSource) Pick(
            params (JsonNode? Value, string Source)[] candidates
        )
        {
            JsonNode? value = null;
            string? source = null;
            JsonNode? fallbackValue = null;
            string? fallbackSource = null;
            foreach (var (candidate, candidateSource) in candidates)
            {
                if (candidate is null)
                    continue;
                if (value is null)
                {
                    value = candidate;
                    source = candidateSource;
                }
                else
                {
                    fallbackValue = candidate;
                    fallbackSource = candidateSource;
                    break;
                }
            }
            return (value!, source!, fallbackValue, fallbackSource);
        }

        // contextLimit
        var builtinContextNode =
            builtin?.ContextLimit is double bCtx ? JsonValue.Create(bCtx) : null;
        var ctxPick = Pick(
            (model?["contextLimit"] is not null ? JsonValue.Create(PositiveSetting(model["contextLimit"], 1, "contextLimit")) : null, "model"),
            (provider["contextLimit"] is not null ? JsonValue.Create(PositiveSetting(provider["contextLimit"], 1, "contextLimit")) : null, "provider"),
            (defaults["contextLimit"] is not null ? JsonValue.Create(PositiveSetting(defaults["contextLimit"], 1, "contextLimit")) : null, "defaults"),
            (llm["contextLimit"] is not null ? JsonValue.Create(PositiveSetting(llm["contextLimit"], 1, "contextLimit")) : null, "app"),
            (builtinContextNode, factSource ?? "builtin"),
            (JsonValue.Create(200000d), "standard")
        );
        var context = SessionWait.Number(ctxPick.Value)!.Value;
        config["contextLimit"] = context;
        fields["contextLimit"] = new ResolvedFieldProvenance(
            ctxPick.Value,
            ctxPick.Source,
            builtinContextNode,
            builtinContextNode is not null ? factSource : null,
            ctxPick.FallbackValue,
            ctxPick.FallbackSource
        );
        if (match.Model?.Window is double realWindow && context > realWindow)
            warnings.Add(
                $"contextLimit ({FormatTokens(context)}) exceeds the model's context window ({FormatTokens(realWindow)})."
            );

        // maxOutput
        var builtinMaxOutNode =
            builtin?.MaxOutput is double bOut ? JsonValue.Create(bOut) : null;
        var maxOutPick = Pick(
            (model?["maxOutput"] is not null ? JsonValue.Create(PositiveSetting(model["maxOutput"], 1, "maxOutput")) : null, "model"),
            (provider["maxOutput"] is not null ? JsonValue.Create(PositiveSetting(provider["maxOutput"], 1, "maxOutput")) : null, "provider"),
            (defaults["maxOutput"] is not null ? JsonValue.Create(PositiveSetting(defaults["maxOutput"], 1, "maxOutput")) : null, "defaults"),
            (llm["maxOutput"] is not null ? JsonValue.Create(PositiveSetting(llm["maxOutput"], 1, "maxOutput")) : null, "app"),
            (builtinMaxOutNode, builtinSource ?? "builtin"),
            (JsonValue.Create(32768d), "standard")
        );
        var maxOutput = SessionWait.Number(maxOutPick.Value)!.Value;
        config["maxOutput"] = maxOutput;
        fields["maxOutput"] = new ResolvedFieldProvenance(
            maxOutPick.Value,
            maxOutPick.Source,
            builtinMaxOutNode,
            builtinMaxOutNode is not null ? builtinSource : null,
            maxOutPick.FallbackValue,
            maxOutPick.FallbackSource
        );
        if (match.Model?.OutputLimit is double realOutput && maxOutput > realOutput)
            warnings.Add(
                $"maxOutput ({FormatTokens(maxOutput)}) exceeds the model's output limit ({FormatTokens(realOutput)})."
            );

        // providerImageOutputFormat
        var imgFmtPick = Pick(
            (SessionWait.Text(model?["providerImageOutputFormat"]) is { } mf ? JsonValue.Create(mf) : null, "model"),
            (Text(provider, "providerImageOutputFormat") is { } pf ? JsonValue.Create(pf) : null, "provider"),
            (Text(defaults, "providerImageOutputFormat") is { } df ? JsonValue.Create(df) : null, "defaults"),
            (Text(llm, "providerImageOutputFormat") is { } lf ? JsonValue.Create(lf) : null, "app"),
            (JsonValue.Create("webp"), "standard")
        );
        config["providerImageOutputFormat"] = imgFmtPick.Value.DeepClone();
        fields["providerImageOutputFormat"] = new ResolvedFieldProvenance(
            imgFmtPick.Value,
            imgFmtPick.Source,
            FallbackValue: imgFmtPick.FallbackValue,
            FallbackSource: imgFmtPick.FallbackSource
        );

        // Request limits belong to the endpoint. A relay serving a known model can have
        // a much smaller envelope than the model's first-party service.
        if (type != "anthropic")
        {
            var (mib, count) = endpointService?.Id switch
            {
                "openai" or ChatGptAccount.ServiceId => (128, 1500),
                "google" => (12, 3600),
                _ => (24, 600),
            };
            ResolveSetting("maxRequestImageBytes", mib * 1024 * 1024);
            ResolveSetting("maxRequestImages", count);
        }

        var detector = TextRedactionOptions.Resolve(defaults, provider, model);
        if (
            lookupSecret is not null
            && detector["enabled"]?.GetValue<bool>() == true
            && Text(detector, "apiKey") is { } detectorKey
            && SecretReferences.Contains(detectorKey)
        )
            detector["apiKey"] = SecretReferences.Resolve(
                detectorKey,
                lookupSecret,
                connection.MissingSecrets
            );
        config["textRedaction"] = detector;

        // imageInput
        var builtinImageNode =
            builtin?.ImageInput is bool bImg ? JsonValue.Create(bImg) : null;
        var imagePick = Pick(
            (model?["imageInput"]?.DeepClone(), "model"),
            (provider["imageInput"]?.DeepClone(), "provider"),
            (defaults["imageInput"]?.DeepClone(), "defaults"),
            (builtinImageNode, factSource ?? "builtin"),
            (JsonValue.Create(true), "standard")
        );
        config["imageInput"] = imagePick.Value.DeepClone();
        fields["imageInput"] = new ResolvedFieldProvenance(
            imagePick.Value,
            imagePick.Source,
            builtinImageNode,
            builtinImageNode is not null ? factSource : null,
            imagePick.FallbackValue,
            imagePick.FallbackSource
        );

        // audioInput (Q5 endpoint guard)
        var protocolSupportsAudio = type is "openai" or "openai-responses" or "openai-ws";
        var endpointSupportsAudio =
            protocolSupportsAudio && endpointService?.SupportsFeature("audioInput") == true;
        var builtinAudioRaw = builtin?.AudioInput is bool bAud ? JsonValue.Create(bAud) : null;
        var builtinAudioApplied =
            builtin?.AudioInput == true && endpointSupportsAudio
                ? JsonValue.Create(true)
                : null;
        var audioPick = Pick(
            (model?["audioInput"]?.DeepClone(), "model"),
            (provider["audioInput"]?.DeepClone(), "provider"),
            (defaults["audioInput"]?.DeepClone(), "defaults"),
            (builtinAudioApplied, builtinSource ?? "builtin"),
            (JsonValue.Create(false), "standard")
        );
        config["audioInput"] = audioPick.Value.DeepClone();
        fields["audioInput"] = new ResolvedFieldProvenance(
            audioPick.Value,
            audioPick.Source,
            builtinAudioRaw,
            builtinAudioRaw is not null ? builtinSource : null,
            audioPick.FallbackValue,
            audioPick.FallbackSource
        );
        if (
            builtin?.AudioInput == true
            && !endpointSupportsAudio
            && protocolSupportsAudio
            && audioPick.Source == "standard"
        )
            suggestions.Add(
                new ModelSuggestion("audioInput", JsonValue.Create(true), builtinSource ?? "builtin")
            );

        foreach (var scope in new[] { provider, model })
            if (
                scope?.ContainsKey("keepReasoningOnError") == true
                && (
                    scope["keepReasoningOnError"] is not JsonValue flag
                    || !flag.TryGetValue<bool>(out _)
                )
            )
                throw new InvalidDataException("keepReasoningOnError must be boolean.");

        var asyncCompactPick = Pick(
            (model?["asyncCompact"]?.DeepClone(), "model"),
            (provider["asyncCompact"]?.DeepClone(), "provider"),
            (JsonValue.Create(true), "standard")
        );
        config["asyncCompact"] = asyncCompactPick.Value.DeepClone();
        fields["asyncCompact"] = new ResolvedFieldProvenance(
            asyncCompactPick.Value,
            asyncCompactPick.Source,
            FallbackValue: asyncCompactPick.FallbackValue,
            FallbackSource: asyncCompactPick.FallbackSource
        );

        void ResolveSetting(string field, JsonNode standard)
        {
            var pick = Pick(
                (model?[field], "model"),
                (provider[field], "provider"),
                (defaults[field], "defaults"),
                (standard, "standard")
            );
            config[field] = pick.Value.DeepClone();
            fields[field] = new ResolvedFieldProvenance(
                pick.Value.DeepClone(),
                pick.Source,
                FallbackValue: pick.FallbackValue?.DeepClone(),
                FallbackSource: pick.FallbackSource
            );
        }
        // The defaults allowlist excludes this field.
        ResolveSetting("compactPrewarm", "off");
        ResolveSetting("idleCompactMinutes", 0);
        ResolveSetting("idleCompactMinContextPercent", .5);
        ResolveSetting("idleCompactSessions", new JsonArray("*"));

        var disallowEmptyPick = Pick(
            (model?["disallowEmptyResponse"]?.DeepClone(), "model"),
            (provider["disallowEmptyResponse"]?.DeepClone(), "provider"),
            (JsonValue.Create(false), "standard")
        );
        config["disallowEmptyResponse"] = disallowEmptyPick.Value.DeepClone();
        fields["disallowEmptyResponse"] = new ResolvedFieldProvenance(
            disallowEmptyPick.Value,
            disallowEmptyPick.Source,
            FallbackValue: disallowEmptyPick.FallbackValue,
            FallbackSource: disallowEmptyPick.FallbackSource
        );

        config["keepReasoningOnError"] =
            model?["keepReasoningOnError"]?.DeepClone()
            ?? provider["keepReasoningOnError"]?.DeepClone()
            ?? JsonValue.Create(false);
        foreach (var scope in new[] { provider, model })
            if (scope?.ContainsKey("messageThreads") == true)
            {
                if (type != "anthropic")
                    throw new InvalidDataException("messageThreads is only supported on anthropic.");
                if (scope["messageThreads"] is not JsonValue flag || !flag.TryGetValue<bool>(out _))
                    throw new InvalidDataException("messageThreads must be boolean.");
            }
        config["messageThreads"] =
            model?["messageThreads"]?.DeepClone()
            ?? provider["messageThreads"]?.DeepClone()
            ?? JsonValue.Create(false);

        // perMessageEffort (Q5 endpoint guard)
        foreach (var scope in new[] { provider, model })
            if (scope?.ContainsKey(MessageEffort.Option) == true)
            {
                if (
                    scope[MessageEffort.Option] is not JsonValue flag
                    || !flag.TryGetValue<bool>(out _)
                )
                    throw new InvalidDataException(MessageEffort.Option + " must be boolean.");
                if (!MessageEffort.Supports(type))
                    throw new InvalidDataException(
                        MessageEffort.Option
                            + " is only supported on anthropic, openai, openai-responses and openai-ws."
                    );
            }
        var protocolSupportsPerMessage = MessageEffort.Supports(type);
        var endpointSupportsPerMessage =
            protocolSupportsPerMessage
            && endpointService?.SupportsFeature(MessageEffort.Option) == true;
        var builtinPerMsgRaw =
            builtin?.PerMessageEffort is bool bPme ? JsonValue.Create(bPme) : null;
        var builtinPerMsgApplied =
            builtin?.PerMessageEffort == true && endpointSupportsPerMessage
                ? JsonValue.Create(true)
                : null;
        var perMsgPick = Pick(
            (model?[MessageEffort.Option]?.DeepClone(), "model"),
            (provider[MessageEffort.Option]?.DeepClone(), "provider"),
            (builtinPerMsgApplied, builtinSource ?? "builtin"),
            (JsonValue.Create(false), "standard")
        );
        config[MessageEffort.Option] = perMsgPick.Value.DeepClone();
        fields[MessageEffort.Option] = new ResolvedFieldProvenance(
            perMsgPick.Value,
            perMsgPick.Source,
            builtinPerMsgRaw,
            builtinPerMsgRaw is not null ? builtinSource : null,
            perMsgPick.FallbackValue,
            perMsgPick.FallbackSource
        );
        if (
            builtin?.PerMessageEffort == true
            && !endpointSupportsPerMessage
            && protocolSupportsPerMessage
            && perMsgPick.Source == "standard"
        )
            suggestions.Add(
                new ModelSuggestion(
                    MessageEffort.Option,
                    JsonValue.Create(true),
                    builtinSource ?? "builtin"
                )
            );

        foreach (var scope in new[] { provider, model })
            if (scope?.ContainsKey("streamContentInactivityTimeoutMs") == true)
            {
                if (scope["streamContentInactivityTimeoutMs"] is null)
                    throw new InvalidDataException(
                        "streamContentInactivityTimeoutMs must be an integer between 1 and 2147483647 milliseconds."
                    );
                _ = Positive(
                    scope["streamContentInactivityTimeoutMs"],
                    60000,
                    "streamContentInactivityTimeoutMs"
                );
            }
        config["streamContentInactivityTimeoutMs"] = Positive(
            model?["streamContentInactivityTimeoutMs"]
                ?? provider["streamContentInactivityTimeoutMs"],
            60000,
            "streamContentInactivityTimeoutMs"
        );
        if (type == "openai-ws" && provider["requestCompression"] is not null)
            throw new InvalidDataException("requestCompression is unsupported on openai-ws.");
        if (
            type != "openai-completions"
            && (
                provider.ContainsKey("historyReasoningField")
                || model?.ContainsKey("historyReasoningField") == true
            )
        )
            throw new InvalidDataException(
                "historyReasoningField is only supported on openai-completions."
            );
        if (type == "openai-completions")
        {
            var builtinReasoningNode =
                builtin?.HistoryReasoningField is { } bReason
                    ? JsonValue.Create(bReason)
                    : null;
            var reasonPick = Pick(
                (model?["historyReasoningField"]?.DeepClone(), "model"),
                (provider["historyReasoningField"]?.DeepClone(), "provider"),
                (builtinReasoningNode, builtinSource ?? "builtin"),
                (JsonValue.Create("reasoning_content"), "standard")
            );
            if (SessionWait.Text(reasonPick.Value) is not ("reasoning_content" or "reasoning"))
                throw new InvalidDataException("Invalid historyReasoningField.");
            config["historyReasoningField"] = reasonPick.Value.DeepClone();
            fields["historyReasoningField"] = new ResolvedFieldProvenance(
                reasonPick.Value,
                reasonPick.Source,
                builtinReasoningNode,
                builtinReasoningNode is not null ? builtinSource : null,
                reasonPick.FallbackValue,
                reasonPick.FallbackSource
            );
        }

        // effort (field-by-field + effort-consistency guard)
        var (effortAllowed, effortDefault) = ResolveEffort(
            provider,
            model,
            builtin?.Effort,
            factSource,
            fields,
            warnings
        );
        config["effort"] = new JsonObject
        {
            ["allowed"] = new JsonArray(
                effortAllowed.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
            ),
            ["default"] = effortDefault,
        };

        // pricing (user pricing wins; otherwise built-in list price adjusted by provider listPrices)
        var pricingScope = model ?? provider;
        var pricingScopeName = model is not null ? "model" : "provider";
        var appliedBuiltinPrice = ModelUsageCost.ApplyListPrices(builtin?.Pricing, spec.ListPrices);
        var rawBuiltinPrice = builtin?.Pricing?.DeepClone();
        var ignoredPricingFields = new List<string>();
        if (pricingScope.ContainsKey("pricing"))
        {
            var userPrices = ModelUsageCost.ValidatePrices(pricingScope["pricing"], ignoredPricingFields);
            config["pricing"] = userPrices;
            fields["pricing"] = new ResolvedFieldProvenance(
                userPrices.DeepClone(),
                pricingScopeName,
                rawBuiltinPrice,
                rawBuiltinPrice is not null ? builtinSource : null,
                appliedBuiltinPrice?.DeepClone(),
                appliedBuiltinPrice is not null ? (builtinSource ?? "builtin") : "standard"
            );
        }
        else if (appliedBuiltinPrice is not null)
        {
            config["pricing"] = appliedBuiltinPrice;
            fields["pricing"] = new ResolvedFieldProvenance(
                appliedBuiltinPrice.DeepClone(),
                builtinSource ?? "builtin",
                rawBuiltinPrice,
                rawBuiltinPrice is not null ? builtinSource : null,
                null,
                "standard"
            );
        }
        else
        {
            config.Remove("pricing");
            fields["pricing"] = new ResolvedFieldProvenance(
                null,
                "standard",
                rawBuiltinPrice,
                rawBuiltinPrice is not null ? builtinSource : null
            );
        }

        config["extraFields"] = Merge(
            Map(provider["extraFields"], "extraFields"),
            Map(model?["extraFields"], "extraFields")
        );
        config["webSearch"] = Feature(provider, model, "webSearch", ignoredPricingFields);
        config["imageGeneration"] = Feature(provider, model, "imageGeneration", ignoredPricingFields);
        if (config["pricing"]?["imageGeneration"] is JsonObject tariff &&
            SessionWait.Text(config["imageGeneration"]?["model"]) != SessionWait.Text(tariff["model"]))
            throw new InvalidDataException($"{key}: pricing.imageGeneration.model must match imageGeneration.model.");

        if (plan)
        {
            // The plan's API rejects these, or they would spend the plan on extra requests.
            foreach (var field in new[] { MessageEffort.Option, "audioInput" })
            {
                config[field] = false;
                fields[field] = new ResolvedFieldProvenance(JsonValue.Create(false), "standard");
            }
            config["compactPrewarm"] = "off";
            fields["compactPrewarm"] = new ResolvedFieldProvenance(JsonValue.Create("off"), "standard");
            config["imageGeneration"] = new JsonObject { ["enabled"] = false };
        }

        var resolution = new ModelResolutionInfo(
            match,
            endpointService,
            spec.DeclaredService?.Id,
            fields,
            suggestions,
            warnings,
            ignoredPricingFields
        );
        return new ConcreteHostModel(
            key,
            providerKey,
            id,
            type,
            connection.BaseUrl,
            connection.Token,
            context,
            effortAllowed,
            effortDefault,
            config,
            []
        )
        {
            MissingSecrets = connection.MissingSecrets,
            DropsMismatchedThinking =
                type == "anthropic"
                && builtin?.DropMismatchedThinking == true
                && endpointService?.SupportsFeature("dropMismatchedThinking") == true,
            DisplayName = spec.AccountModel?.Name ?? match.Model?.Name,
            AccountModel = spec.AccountModel,
            Resolution = resolution,
            WsSettings = wsSettings.Overlay(model, type),
            RetryIntervalsMs = ReadRetryIntervals(
                model,
                ReadRetryIntervals(provider, ReadRetryIntervals(defaults))
            ),
        };
    }

    // The plan includes its models, so built-in prices don't apply either.
    private static KnownModelSettings PlanSettings(KnownModelSettings? builtin, ChatGptModel? listed)
    {
        var settings = (builtin ?? new()) with
        {
            Pricing = null,
            AudioInput = null,
            PerMessageEffort = null,
        };
        if (listed is null)
            return settings;
        var allowed = Efforts.Where(listed.Efforts.Contains).ToArray();
        return settings with
        {
            ContextLimit = listed.ContextWindow ?? settings.ContextLimit,
            ImageInput = listed.ImageInput,
            Effort = allowed.Length == 0
                ? settings.Effort
                : new(
                    allowed,
                    listed.DefaultEffort is { } standard && allowed.Contains(standard) ? standard : allowed[^1]
                ),
        };
    }

    private static (string[] Allowed, string Default) ResolveEffort(
        JsonObject provider,
        JsonObject? model,
        KnownEffortSettings? builtinEffort,
        string? builtinSource,
        Dictionary<string, ResolvedFieldProvenance> fields,
        List<string> warnings
    )
    {
        static (string[]? Allowed, string? Default) ReadScope(JsonObject? scope)
        {
            if (scope?.ContainsKey("effort") != true)
                return (null, null);
            var raw =
                scope["effort"] as JsonObject
                ?? throw new InvalidDataException("effort must be an object.");
            string[]? allowed = null;
            if (raw.ContainsKey("allowed"))
            {
                var list =
                    raw["allowed"] as JsonArray
                    ?? throw new InvalidDataException("effort.allowed must be an array.");
                var values = list.Select(SessionWait.Text).ToArray();
                if (
                    values.Length == 0
                    || values.Distinct().Count() != values.Length
                    || values.Any(value => value is null || !Efforts.Contains(value))
                )
                    throw new InvalidDataException("Invalid effort.allowed values.");
                allowed = Efforts.Where(values.Contains).ToArray();
            }
            string? selected = null;
            if (raw.ContainsKey("default"))
            {
                selected = SessionWait.Text(raw["default"]);
                if (selected is null || !Efforts.Contains(selected))
                    throw new InvalidDataException("effort.default must be in allowed.");
            }
            return (allowed, selected);
        }

        static JsonArray EffortsArray(string[] list) =>
            new(list.Select(v => (JsonNode?)JsonValue.Create(v)).ToArray());

        var prov = ReadScope(provider);
        var mod = ReadScope(model);

        var baseAllowed = builtinEffort?.Allowed ?? Efforts;
        var baseAllowedSource = builtinEffort is not null ? (builtinSource ?? "builtin") : "standard";
        var baseDefault = builtinEffort?.Default ?? "high";
        var baseDefaultSource = builtinEffort is not null ? (builtinSource ?? "builtin") : "standard";

        // Validate provider's own effort consistency even if model overrides it later.
        // When provider writes `allowed` without `default`, fall back to legacy "high" if the
        // built-in default (e.g. "none" or "xhigh") is outside the user's allowed list, so
        // existing files keep loading.
        if (prov.Allowed is not null)
        {
            var provDefault =
                prov.Default
                ?? (prov.Allowed.Contains(baseDefault) ? baseDefault : "high");
            if (!prov.Allowed.Contains(provDefault))
                throw new InvalidDataException("effort.default must be in allowed.");
        }

        string[] effectiveAllowed;
        string allowedSource;
        JsonNode? allowedFallbackValue;
        string? allowedFallbackSource;
        if (mod.Allowed is not null)
        {
            effectiveAllowed = mod.Allowed;
            allowedSource = "model";
            allowedFallbackValue = EffortsArray(prov.Allowed ?? baseAllowed);
            allowedFallbackSource = prov.Allowed is not null ? "provider" : baseAllowedSource;
        }
        else if (prov.Allowed is not null)
        {
            effectiveAllowed = prov.Allowed;
            allowedSource = "provider";
            allowedFallbackValue = EffortsArray(baseAllowed);
            allowedFallbackSource = baseAllowedSource;
        }
        else
        {
            effectiveAllowed = baseAllowed;
            allowedSource = baseAllowedSource;
            allowedFallbackValue = builtinEffort is not null ? EffortsArray(Efforts) : null;
            allowedFallbackSource = builtinEffort is not null ? "standard" : null;
        }

        string effectiveDefault;
        string defaultSource;
        JsonNode? defaultFallbackValue;
        string? defaultFallbackSource;
        if (mod.Default is not null)
        {
            effectiveDefault = mod.Default;
            defaultSource = "model";
            defaultFallbackValue = JsonValue.Create(prov.Default ?? baseDefault);
            defaultFallbackSource = prov.Default is not null ? "provider" : baseDefaultSource;
        }
        else if (prov.Default is not null)
        {
            effectiveDefault = prov.Default;
            defaultSource = "provider";
            defaultFallbackValue = JsonValue.Create(baseDefault);
            defaultFallbackSource = baseDefaultSource;
        }
        else if (
            (mod.Allowed is not null || prov.Allowed is not null)
            && !effectiveAllowed.Contains(baseDefault)
        )
        {
            // Legacy compatibility: user set effort.allowed without effort.default, and the
            // built-in default is outside their allowed list; fall back to the historical "high"
            // default so previously valid files keep loading.
            effectiveDefault = "high";
            defaultSource = "standard";
            defaultFallbackValue = null;
            defaultFallbackSource = null;
        }
        else
        {
            effectiveDefault = baseDefault;
            defaultSource = baseDefaultSource;
            defaultFallbackValue = builtinEffort is not null ? JsonValue.Create("high") : null;
            defaultFallbackSource = builtinEffort is not null ? "standard" : null;
        }

        var userSetAllowed = mod.Allowed is not null || prov.Allowed is not null;
        var userSetDefault = mod.Default is not null || prov.Default is not null;
        if (!effectiveAllowed.Contains(effectiveDefault))
        {
            // Effort-consistency guard: when the file sets effort.default without allowed and
            // the built-in allowed list excludes it, keep the generic six levels so existing
            // files keep validating, and record a warning for Setup.
            if (!userSetAllowed && userSetDefault && builtinEffort is not null)
            {
                warnings.Add(
                    $"Configured effort.default ({effectiveDefault}) is not in the built-in allowed list ({string.Join(", ", builtinEffort.Allowed)}); all six effort levels remain allowed."
                );
                effectiveAllowed = Efforts;
                allowedSource = "standard";
                allowedFallbackValue = null;
                allowedFallbackSource = null;
            }
            else
            {
                throw new InvalidDataException("effort.default must be in allowed.");
            }
        }

        fields["effort.allowed"] = new ResolvedFieldProvenance(
            EffortsArray(effectiveAllowed),
            allowedSource,
            builtinEffort is not null ? EffortsArray(builtinEffort.Allowed) : null,
            builtinEffort is not null ? builtinSource : null,
            allowedFallbackValue,
            allowedFallbackSource
        );
        fields["effort.default"] = new ResolvedFieldProvenance(
            JsonValue.Create(effectiveDefault),
            defaultSource,
            builtinEffort is not null ? JsonValue.Create(builtinEffort.Default) : null,
            builtinEffort is not null ? builtinSource : null,
            defaultFallbackValue,
            defaultFallbackSource
        );
        return (effectiveAllowed, effectiveDefault);
    }

    internal static string FormatTokens(double value)
    {
        if (value >= 1_000_000 && value % 100_000 == 0)
            return (value / 1_000_000).ToString("0.#", System.Globalization.CultureInfo.InvariantCulture) + "M";
        if (value >= 1_000 && value % 1_000 == 0)
            return ((long)(value / 1_000)).ToString(System.Globalization.CultureInfo.InvariantCulture) + "K";
        if (value >= 1_024 && value % 1_024 == 0)
            return ((long)(value / 1_024)).ToString(System.Globalization.CultureInfo.InvariantCulture) + "K";
        return ((long)value).ToString(System.Globalization.CultureInfo.InvariantCulture);
    }

    private static bool ValidIdleSelector(string? selector)
    {
        if (string.IsNullOrWhiteSpace(selector))
            return false;
        if (selector is "*" or "*/main")
            return true;
        if (selector.EndsWith("/*", StringComparison.Ordinal))
            return SessionIdentity.IsValidAgent(selector[..^2]);
        return !selector.Contains('*') && SessionIdentity.IsValid(selector);
    }

    internal static void ValidateIdleCompact(JsonObject scope)
    {
        if (scope.TryGetPropertyValue("idleCompactSessions", out var raw))
        {
            if (raw is not JsonArray selectors)
                throw new InvalidDataException("idleCompactSessions must be an array of strings.");
            foreach (var item in selectors)
                if (!ValidIdleSelector(SessionWait.Text(item)))
                    throw new InvalidDataException(
                        "idleCompactSessions entries must be a Session ID, agent/*, */main or *."
                    );
        }
        foreach (var field in new[] { "idleCompactMinutes", "idleCompactMinContextPercent" })
        {
            if (!scope.ContainsKey(field))
                continue;
            var value = SessionWait.Number(scope[field]);
            if (
                value is null
                || !double.IsFinite(value.Value)
                || (field == "idleCompactMinutes" ? value < 0 : value <= 0 || value > 1)
            )
                throw new InvalidDataException(
                    field
                        + (field == "idleCompactMinutes"
                            ? " must be a finite nonnegative number."
                            : " must be a finite number greater than 0 and at most 1.")
                );
        }
    }

    internal static void ValidateDefaults(
        JsonObject scope,
        string label,
        bool rejectUnknown = false,
        bool modelsScope = true
    )
    {
        if (rejectUnknown)
            foreach (var field in scope.Select(pair => pair.Key))
                if (
                    field
                        is not (
                            "contextLimit"
                            or "maxOutput"
                            or "providerImageOutputFormat"
                            or "maxRequestImageBytes"
                            or "maxRequestImages"
                            or "imageInput"
                            or "audioInput"
                            or "retryIntervalsMs"
                            or "textRedaction"
                            or "idleCompactMinutes"
                            or "idleCompactMinContextPercent"
                            or "idleCompactSessions"
                        )
                    && !ResponsesWsSettings.Fields.Contains(field)
                )
                    throw new InvalidDataException(label + " has unsupported field " + field + ".");
        if (modelsScope)
        {
            ValidateIdleCompact(scope);
            if (scope.ContainsKey("compactPrewarm")
                && SessionWait.Text(scope["compactPrewarm"]) is not ("off" or "busy" or "always"))
                throw new InvalidDataException(label + ".compactPrewarm must be off, busy or always.");
            foreach (var name in new[] { "maxRequestImageBytes", "maxRequestImages" })
                if (scope.ContainsKey(name))
                    _ = Integer(scope[name], label + "." + name, 1);
        }
        if (modelsScope && scope.ContainsKey("retryIntervalsMs"))
            _ = ReadRetryIntervals(scope);
        if (modelsScope && scope.ContainsKey("textRedaction"))
        {
            if (
                label != "defaults"
                && scope["textRedaction"] is JsonObject redaction
                && redaction.ContainsKey("knownLabels")
            )
                throw new InvalidDataException(
                    "textRedaction.knownLabels is only supported in defaults.textRedaction."
                );
            TextRedactionOptions.Validate(scope["textRedaction"]);
        }
        foreach (var field in new[] { "contextLimit", "maxOutput" })
            if (scope.ContainsKey(field))
            {
                if (scope[field] is null)
                    throw new InvalidDataException(
                        label + "." + field + " must be a positive integer."
                    );
                _ = PositiveSetting(scope[field], 1, label + "." + field);
            }
        if (
            scope.ContainsKey("providerImageOutputFormat")
            && Text(scope, "providerImageOutputFormat") is not ("webp" or "jpeg")
        )
            throw new InvalidDataException(
                label + ".providerImageOutputFormat must be webp or jpeg."
            );
        // imageInput is a models.yaml capability; the legacy app llm block does not supply it.
        if (
            modelsScope
            && scope.ContainsKey("imageInput")
            && (scope["imageInput"] is not JsonValue flag || !flag.TryGetValue<bool>(out _))
        )
            throw new InvalidDataException(label + ".imageInput must be boolean.");
        if (
            modelsScope
            && scope.ContainsKey("audioInput")
            && (scope["audioInput"] is not JsonValue audio || !audio.TryGetValue<bool>(out _))
        )
            throw new InvalidDataException(label + ".audioInput must be boolean.");
    }

    internal static IReadOnlyList<int> DefaultRetryIntervalsMs { get; } =
    [2000, 5000, 10000, 20000, 40000, 60000];

    private static IReadOnlyList<int> ReadRetryIntervals(
        JsonObject? scope,
        IReadOnlyList<int>? fallback = null
    )
    {
        if (scope?.ContainsKey("retryIntervalsMs") != true)
            return fallback ?? DefaultRetryIntervalsMs;
        if (scope["retryIntervalsMs"] is not JsonArray { Count: > 0 } intervals)
            throw new InvalidDataException(
                "retryIntervalsMs must be a nonempty array of integers between 0 and 2147483647."
            );
        return intervals
            .Select(raw =>
            {
                var value = SessionWait.Number(raw);
                if (
                    value is null
                    || !double.IsFinite(value.Value)
                    || value < 0
                    || value > int.MaxValue
                    || value != Math.Truncate(value.Value)
                )
                    throw new InvalidDataException(
                        "retryIntervalsMs must be a nonempty array of integers between 0 and 2147483647."
                    );
                return (int)value.Value;
            })
            .ToArray();
    }

    private static JsonObject Map(JsonNode? node, string label) =>
        node is null ? new JsonObject()
        : node is JsonObject obj ? (JsonObject)obj.DeepClone()
        : throw new InvalidDataException(label + " must be an object.");

    internal static JsonObject Merge(JsonObject earlier, JsonObject later)
    {
        var result = (JsonObject)earlier.DeepClone();
        foreach (var (key, value) in later)
            result[key] =
                result[key] is JsonObject old && value is JsonObject added
                    ? Merge(old, added)
                    : value?.DeepClone();
        return result;
    }

    private static JsonObject? Feature(
        JsonObject provider,
        JsonObject? model,
        string property,
        List<string> ignoredPricingFields
    )
    {
        var image = property == "imageGeneration";

        JsonObject? Normalize(JsonObject? scope)
        {
            if (scope?.ContainsKey(property) != true)
                return null;
            var value = scope[property];
            if (value is JsonValue scalar && scalar.TryGetValue<bool>(out var enabled))
                return new JsonObject { ["enabled"] = enabled };
            var raw =
                value as JsonObject
                ?? throw new InvalidDataException(
                    property + " must be boolean or an options object."
                );
            if (
                raw.ContainsKey("enabled")
                && (raw["enabled"] is not JsonValue flag || !flag.TryGetValue<bool>(out _))
            )
                throw new InvalidDataException(property + ".enabled must be boolean.");
            var result = new JsonObject
            {
                ["enabled"] = raw["enabled"]?.DeepClone() ?? JsonValue.Create(true),
            };
            var enums = image
                ? new Dictionary<string, string[]>
                {
                    ["action"] = ["auto", "generate", "edit"],
                    ["mode"] = ["hosted", "separate", "isolated"],
                    ["api"] = ["responses", "images"],
                    ["quality"] = ["auto", "low", "medium", "high", "xhigh", "max"],
                    ["background"] = ["auto", "opaque", "transparent"],
                    ["outputFormat"] = ["png", "jpeg", "webp"],
                }
                : new Dictionary<string, string[]>
                {
                    ["toolChoice"] = ["auto", "required"],
                    ["searchContextSize"] = ["low", "medium", "high"],
                };
            foreach (var (field, choices) in enums)
                if (raw.ContainsKey(field))
                {
                    if (SessionWait.Text(raw[field]) is not string text || !choices.Contains(text))
                        throw new InvalidDataException("Invalid " + property + "." + field + ".");
                    result[field] = text;
                }
            if (image)
            {
                foreach (var field in new[] { "model", "size" })
                    if (raw.ContainsKey(field))
                    {
                        if (
                            SessionWait.Text(raw[field]) is not string text
                            || string.IsNullOrWhiteSpace(text)
                        )
                            throw new InvalidDataException(
                                "imageGeneration." + field + " must be a nonempty string."
                            );
                        result[field] = text.Trim();
                    }
                if (raw.ContainsKey("outputCompression"))
                {
                    if (
                        SessionWait.Number(raw["outputCompression"]) is not double compression
                        || !double.IsFinite(compression)
                        || compression < 0
                        || compression > 100
                        || Math.Floor(compression) != compression
                    )
                        throw new InvalidDataException(
                            "Invalid imageGeneration.outputCompression."
                        );
                    result["outputCompression"] = compression;
                }
                if (raw.ContainsKey("pricing"))
                    result["pricing"] = ModelUsageCost.ValidateImagePrices(raw["pricing"], ignoredPricingFields);
                CheckImageConflict(result);
            }
            else
            {
                if (raw.ContainsKey("allowedDomains"))
                {
                    if (
                        raw["allowedDomains"] is not JsonArray domains
                        || domains.Any(domain =>
                            string.IsNullOrWhiteSpace(SessionWait.Text(domain))
                        )
                    )
                        throw new InvalidDataException(
                            "webSearch.allowedDomains must contain nonempty strings."
                        );
                    result["allowedDomains"] = new JsonArray(
                        domains
                            .Select(domain =>
                                (JsonNode?)JsonValue.Create(SessionWait.Text(domain)!.Trim())
                            )
                            .ToArray()
                    );
                }
                if (raw.ContainsKey("userLocation"))
                {
                    var location =
                        raw["userLocation"] as JsonObject
                        ?? throw new InvalidDataException(
                            "webSearch.userLocation must be an object."
                        );
                    var normalizedLocation = new JsonObject();
                    if (location.ContainsKey("type"))
                    {
                        if (SessionWait.Text(location["type"]) != "approximate")
                            throw new InvalidDataException(
                                "webSearch.userLocation.type must be approximate."
                            );
                        normalizedLocation["type"] = "approximate";
                    }
                    foreach (var field in new[] { "country", "city", "region", "timezone" })
                        if (location.ContainsKey(field))
                            normalizedLocation[field] =
                                SessionWait.Text(location[field])?.Trim()
                                ?? throw new InvalidDataException(
                                    "webSearch.userLocation values must be strings."
                                );
                    result["userLocation"] = normalizedLocation;
                }
            }
            return result;
        }
        var earlier = Normalize(provider);
        var later = Normalize(model);
        if (later is null)
        {
            if (image && earlier is not null)
                CheckImagesApi(earlier);
            return earlier;
        }
        var merged = earlier ?? new JsonObject();
        foreach (var (key, value) in later)
            merged[key] = value?.DeepClone();
        if (image)
        {
            CheckImageConflict(merged);
            CheckImagesApi(merged);
        }
        return merged;
    }

    // The Images API backend serves only the separate generate_image request and has no
    // provider-default image model, so the effective (inherited) settings must name both.
    private static void CheckImagesApi(JsonObject result)
    {
        if (SessionWait.Text(result["api"]) != "images")
        {
            // The Responses tool is priced by the conversation leaf's pricing.imageGeneration;
            // this feature-local tariff belongs to the dedicated Images API backend.
            if (result.ContainsKey("pricing"))
                throw new InvalidDataException(
                    "imageGeneration.pricing requires imageGeneration.api images."
                );
            return;
        }
        if (SessionWait.Text(result["mode"]) is not ("separate" or "isolated"))
            throw new InvalidDataException("imageGeneration.api images requires mode separate.");
        if (SessionWait.Text(result["model"]) is null)
            throw new InvalidDataException(
                "imageGeneration.api images requires an image model in imageGeneration.model."
            );
    }

    private static void CheckImageConflict(JsonObject result)
    {
        if (
            SessionWait.Text(result["background"]) == "transparent"
            && SessionWait.Text(result["outputFormat"]) == "jpeg"
        )
            throw new InvalidDataException("Transparent image generation cannot use JPEG.");
    }
}
