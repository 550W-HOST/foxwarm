using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private void RegisterSetupRoutes(WebApplication app)
    {
        var configuration = sessions.Models.ConfigurationOwner;
        if (configuration is null)
            return;
        app.MapGet("/api/platform-usage", async (CancellationToken token) =>
        {
            if (configuration.PlatformBudget is not { } budget || configuration.Platform is not { } platform)
                return Results.NotFound();
            HostModels catalog;
            try
            {
                catalog = await configuration.CaptureAsync(token);
            }
            catch (InvalidDataException)
            {
                // Keep the platform choices visible while the tenant repairs invalid model references.
                catalog = platform.Catalog;
            }
            var status = budget.Status();
            status["models"] = platform.PublicModels(catalog);
            return Results.Ok(status);
        });
        JsonObject HistorySearch() => new()
        {
            ["platformProvided"] = sessions.Vector.Configuration.Source == "platform",
            ["available"] =
                sessions.Vector.Configuration.Enabled
                && sessions.Vector.Ready,
            // `starting` still searches one Session (bounded Archive
            // fallback); `unavailable` is a stopped or restarting owner.
            ["state"] =
                !sessions.Vector.Configuration.Enabled ? "off"
                : sessions.Vector.Ready ? "ready"
                : sessions.Vector.Initializing ? "starting"
                : "unavailable",
        };
        app.MapGet("/api/history/status", () => Results.Ok(new JsonObject
        {
            ["capabilities"] = new JsonObject { ["historySearch"] = HistorySearch() },
        }));
        app.MapGet(
            "/api/setup/status",
            async (CancellationToken token) =>
            {
                try
                {
                    var (models, config, channels) = await configuration.SetupStatusAsync(token);
                    var runtimes = sessions.AcpRuntimes;
                    var localRuntimes = sessions.Capabilities.ClaudeRuntime;
                    var claude = runtimes[Sessions.ExternalRuntimeState.ClaudeCode];
                    var claudeListed = localRuntimes && claude.Listed(sessions);
                    var claudeUnavailable = claudeListed ? claude.UnavailableReason(sessions) : null;
                    return Results.Ok(
                        new JsonObject
                        {
                            ["oobe"] = models["oobe"]!.DeepClone(),
                            ["models"] = models,
                            ["config"] = config,
                            ["channels"] = channels,
                            ["restart"] = sessions.Restart?.Invoke().ToJson(),
                            ["sharedChannelAccess"] = JsonData.WebNode(sessions.ChannelAuthorization?.SharedTypes ?? []),
                            ["capabilities"] = new JsonObject
                            {
                                ["agentTransfers"] = transfers?.Capabilities(),
                                ["historySearch"] = HistorySearch(),
                                ["localRuntimes"] = localRuntimes,
                                // Null when it is neither configured nor installed.
                                ["claudeCode"] = !claudeListed ? null : new JsonObject
                                {
                                    ["available"] = claudeUnavailable is null,
                                    ["reason"] = claudeUnavailable,
                                },
                                // Configured ACP runtimes, offered as creation choices by name.
                                // The built-in Claude Code runtime is reported above.
                                ["acpRuntimes"] = new JsonArray(
                                    runtimes
                                        .Values.Where(runtime =>
                                            localRuntimes && runtime.Name != Sessions.ExternalRuntimeState.ClaudeCode
                                        )
                                        .Select(runtime =>
                                        {
                                            var reason = runtime.UnavailableReason(sessions);
                                            return (JsonNode)
                                                new JsonObject
                                                {
                                                    ["name"] = runtime.Name,
                                                    ["label"] = runtime.Label,
                                                    ["available"] = reason is null,
                                                    ["reason"] = reason,
                                                };
                                        })
                                        .ToArray()
                                ),
                                ["managedChannels"] = configuration.ManagedChannels is not null,
                                ["weworkCallback"] = configuration.Profile is null,
                                ["externalChannelMessage"] =
                                    "External channels are not running in this host.",
                            },
                        }
                    );
                }
                catch (OperationCanceledException) when (token.IsCancellationRequested) { throw; }
                catch (Exception error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = await configuration.SafeStatusErrorAsync(error, token) },
                        statusCode: 500
                    );
                }
            }
        );
        app.MapPost(
            "/api/setup/config",
            async (HttpRequest request) =>
            {
                try
                {
                    var input =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Setup config input must be an object.");
                    string raw;
                    JsonObject installation;
                    if (input["channelId"] is not null)
                    {
                        if (SessionWait.Text(input["channelId"]) is not { Length: > 0 } id
                            || input["changes"] is not JsonObject changes
                            || SessionWait.Text(input["baseYaml"]) is not { } baseline)
                            throw new InvalidDataException("Provide a channel ID, changes and the original configuration.");
                        (raw, installation) = await configuration.SaveChannelAsync(baseline, id, changes);
                    }
                    else
                    {
                        raw = input["yaml"] is JsonValue yaml && yaml.TryGetValue<string>(out var text)
                            ? text
                            : throw new InvalidDataException("Setup config yaml must be a string.");
                        try
                        {
                            installation = await configuration.SaveAppAsync(raw, SessionWait.Text(input["baseYaml"]));
                        }
                        catch (Foxwarm.Models.ConfigChangedException)
                        {
                            return Results.Conflict(new JsonObject { ["code"] = "CONFIG_CHANGED" });
                        }
                    }
                    installation["success"] = true;
                    installation["configPath"] = configuration.AppPath;
                    installation["rawYaml"] = raw;
                    installation["channelCount"] = ConfigurationYaml.Parse(raw, "app config")[
                        "channels"
                    ]
                        is JsonObject channels
                        ? channels.Count
                        : 0;
                    installation["reload"] ??= new JsonObject
                    {
                        ["started"] = new JsonArray(),
                        ["stopped"] = new JsonArray(),
                        ["statuses"] = configuration.ChannelDiagnostics(webUiRunning: true),
                        ["available"] = false,
                        ["message"] = "External chat channels are unavailable on this server.",
                    };
                    return Results.Ok(JsonData.WebNode(installation));
                }
                catch (Exception error)
                    when (error
                            is JsonException
                                or InvalidDataException
                                or InvalidOperationException
                                or IOException
                    )
                {
                    return Results.BadRequest(
                        YamlSyntaxError.ErrorBody(configuration.SafeAppError(error), error)
                    );
                }
            }
        );
        RegisterWeixinSetupRoutes(app, configuration);
        RegisterSecretRoutes(app, configuration);
        RegisterAuthorizationSetupRoutes(app, configuration);
        RegisterMcpSetupRoutes(app, configuration);
        app.MapPost(
            "/api/setup/models",
            async (HttpRequest request) =>
            {
                JsonObject? input = null;
                try
                {
                    input =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Models setup input must be an object.");
                    // The client locale only selects the first-run welcome language.
                    var locale = input.Remove("locale", out var localeNode)
                        ? SessionWait.Text(localeNode)
                        : null;
                    var firstRun = !configuration.ModelsInstalled;
                    var installation = await configuration.SaveAsync(input);
                    installation["success"] = true;
                    installation["models"] = configuration.Diagnostics();
                    installation["payload"] = WebUiContract.Models(sessions.Models);
                    if (firstRun)
                    {
                        // With the mode choice pending, the choice creates the first topic and
                        // its welcome; otherwise the welcome is created now, as before.
                        var choicePending = await RecordFirstRunWebUiDefaultsAsync();
                        installation["modeChoicePending"] = choicePending;
                        installation["firstSessionId"] = choicePending
                            ? null
                            : await EnsureFirstRunSessionAsync(
                                locale,
                                request.Headers.AcceptLanguage.ToString()
                            );
                    }
                    return Results.Ok(JsonData.WebNode(installation));
                }
                catch (Exception error)
                    when (error
                            is JsonException
                                or InvalidDataException
                                or InvalidOperationException
                                or IOException
                    )
                {
                    return Results.BadRequest(configuration.SetupErrorBody(error, input));
                }
            }
        );
        app.MapGet(
            "/api/setup/models/services",
            () => Results.Ok(JsonData.WebNode(KnownModels.Default.ServicesPayload(configuration.ChatGpt is not null)))
        );
        app.MapPost(
            "/api/setup/models/effective",
            async (HttpRequest request) =>
            {
                JsonObject? input = null;
                try
                {
                    input =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException(
                            "Models effective preview input must be an object."
                        );
                    var raw =
                        input["yaml"] is JsonValue yaml && yaml.TryGetValue<string>(out var text)
                            ? text
                            : throw new InvalidDataException(
                                "Models effective preview yaml must be a string."
                            );
                    var includeRedundant = true;
                    if (input.ContainsKey("includeRedundant"))
                    {
                        if (
                            input["includeRedundant"] is not JsonValue flag
                            || !flag.TryGetValue<bool>(out includeRedundant)
                        )
                            throw new InvalidDataException(
                                "Models effective preview includeRedundant must be boolean."
                            );
                    }
                    return Results.Ok(
                        JsonData.WebNode(configuration.PreviewEffective(raw, includeRedundant))
                    );
                }
                catch (Exception error)
                    when (error
                            is JsonException
                                or InvalidDataException
                                or InvalidOperationException
                                or IOException
                    )
                {
                    return Results.BadRequest(configuration.SetupErrorBody(error, input));
                }
            }
        );
        app.MapPost(
            "/api/setup/models/default-impact",
            async (HttpRequest request) =>
            {
                JsonObject? input = null;
                try
                {
                    input =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Default model impact input must be an object.");
                    var raw =
                        SessionWait.Text(input["yaml"])
                        ?? throw new InvalidDataException("Default model impact yaml must be a string.");
                    return Results.Ok(JsonData.WebNode(await sessions.DefaultModelImpactAsync(raw)));
                }
                catch (Exception error)
                    when (error
                            is JsonException
                                or InvalidDataException
                                or InvalidOperationException
                                or IOException
                    )
                {
                    return Results.BadRequest(configuration.SetupErrorBody(error, input));
                }
            }
        );
        app.MapPost(
            "/api/setup/models/list",
            async (HttpRequest request, CancellationToken cancellationToken) =>
            {
                JsonObject? input = null;
                try
                {
                    input =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Provider connection must be an object.");
                    var models = await sessions.ListSetupProviderModelsAsync(
                        input,
                        cancellationToken
                    );
                    return Results.Ok(
                        new JsonObject
                        {
                            ["models"] = new JsonArray(
                                models.Select(model => (JsonNode?)model.ToJson()).ToArray()
                            ),
                        }
                    );
                }
                catch (SetupProviderRequestException error)
                {
                    return Results.Json(
                        new JsonObject { ["error"] = error.Message, ["code"] = error.Code },
                        statusCode: error.StatusCode
                    );
                }
                catch (JsonException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                catch (InvalidDataException error)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
        app.MapPost(
            "/api/setup/models/test",
            async (HttpRequest request, CancellationToken cancellationToken) =>
            {
                JsonObject? input = null;
                try
                {
                    input =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException(
                            "Setup model test input must be an object."
                        );
                    var result = await sessions.TestSetupProviderAsync(input, cancellationToken);
                    return Results.Ok(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["text"] = result.AssistantMessage?["parts"] is JsonArray parts
                                ? string.Join(
                                    "",
                                    parts
                                        .OfType<JsonObject>()
                                        .Select(part =>
                                            Sessions.SessionWait.Text(part["text"]) ?? ""
                                        )
                                )
                                : "",
                            ["usage"] =
                                result.Usage?.DeepClone()
                                ?? (
                                    (result.AssistantMessage?["__meta"] as JsonObject)?[
                                        "usage"
                                    ]?.DeepClone()
                                ),
                        }
                    );
                }
                catch (SetupProviderRequestException error)
                {
                    return Results.BadRequest(
                        new JsonObject { ["success"] = false, ["error"] = error.Message }
                    );
                }
                catch (JsonException error)
                {
                    return Results.BadRequest(
                        new JsonObject { ["success"] = false, ["error"] = error.Message }
                    );
                }
                catch (InvalidDataException error)
                {
                    return Results.BadRequest(
                        new JsonObject { ["success"] = false, ["error"] = error.Message }
                    );
                }
                catch (Exception)
                {
                    return Results.BadRequest(
                        new JsonObject
                        {
                            ["success"] = false,
                            ["error"] = "Configured model request failed.",
                        }
                    );
                }
            }
        );
    }

    // A model configuration is already installed; a failed welcome must not report the
    // save as failed. The installation keeps working without the default Session.
    private async Task<string?> EnsureFirstRunSessionAsync(
        string? locale,
        string? acceptLanguage,
        bool simple = false
    )
    {
        try
        {
            return await sessions.EnsureFirstRunSessionAsync(
                FirstRunWelcome.Language(locale, acceptLanguage),
                simple
            );
        }
        catch (Exception error)
        {
            MainLog.Diagnostic(
                "First-run default Session was not created: " + MainLog.SafeFailure(error),
                failure: true
            );
            return null;
        }
    }
}
