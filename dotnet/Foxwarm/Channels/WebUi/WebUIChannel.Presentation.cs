using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.Channels.WebUi;

internal sealed partial class WebUIChannel
{
    private readonly SemaphoreSlim settingsGate = new(1, 1);

    private void RegisterPresentationRoutes(WebApplication app)
    {
        app.MapGet(
            "/api/webui/settings",
            () =>
                Results.Ok(
                    new JsonObject { ["settings"] = JsonData.WebNode(Presented(ReadSettings())) }
                )
        );
        app.MapPost(
            "/api/webui/settings",
            async (HttpRequest request) =>
            {
                var modeChanged = false;
                var answeredChoice = false;
                string? locale = null;
                JsonObject? saved = null;
                await settingsGate.WaitAsync();
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Settings must be an object.");
                    if (
                        body.Any(pair =>
                            pair.Key is not ("instanceName" or "tabIcon" or "mode" or "locale")
                            && !(sessions.Clock.Hosted && pair.Key is "timeZone" or "initialTimeZone")
                        )
                    )
                        throw new InvalidDataException("Unsupported settings fields.");
                    // The client locale only selects the first topic's welcome language.
                    if (body.ContainsKey("locale"))
                    {
                        if (!body.ContainsKey("mode") || body["locale"] is not JsonValue)
                            throw new InvalidDataException("locale goes only with mode.");
                        locale = SessionWait.Text(body["locale"]);
                    }
                    var settings = ReadSettings();
                    TimeZoneInfo? zone = null;
                    if (body.ContainsKey("initialTimeZone"))
                    {
                        if (!body.ContainsKey("mode") || body.ContainsKey("timeZone"))
                            throw new InvalidDataException("initialTimeZone goes only with mode.");
                        if (WebUiMode.Parse(settings["mode"]) is null
                            && SessionWait.Text(settings["modeChoice"]) == WebUiMode.ChoicePending
                            && !settings.ContainsKey("timeZone") && sessions.Catalog.Count() == 0)
                            zone = RuntimeTimeZone.Resolve(SessionWait.Text(body["initialTimeZone"]))
                                ?? TimeZoneInfo.Utc;
                    }
                    if (body.ContainsKey("timeZone"))
                        zone = RuntimeTimeZone.Resolve(SessionWait.Text(body["timeZone"]))
                            ?? throw new InvalidDataException("Choose a valid time zone.");
                    if (zone is not null)
                        settings["timeZone"] = zone.Id;
                    if (body.ContainsKey("mode"))
                    {
                        // Simple mode is presentation: the administrator WebUI may switch it freely.
                        var mode =
                            WebUiMode.Parse(body["mode"])
                            ?? throw new InvalidDataException("mode must be simple or full.");
                        modeChanged = (WebUiMode.Parse(settings["mode"]) ?? WebUiMode.Full) != mode;
                        settings["mode"] = mode;
                        // A recorded choice answers the first-run question, which creates the
                        // first topic in the chosen mode.
                        answeredChoice =
                            SessionWait.Text(settings["modeChoice"]) == WebUiMode.ChoicePending;
                        settings.Remove("modeChoice");
                    }
                    foreach (var key in new[] { "instanceName", "tabIcon" })
                    {
                        if (!body.ContainsKey(key))
                            continue;
                        if (
                            body[key] is not null
                            && (
                                body[key] is not JsonValue value
                                || !value.TryGetValue<string>(out _)
                            )
                        )
                            throw new InvalidDataException($"{key} must be a string.");
                        var normalized = Regex
                            .Replace(
                                Regex.Replace(
                                    body[key]?.GetValue<string>() ?? "",
                                    "[\\x00-\\x1f\\x7f]",
                                    " "
                                ),
                                "\\s+",
                                " "
                            )
                            .Trim();
                        if (
                            key == "instanceName"
                                ? normalized.Length > 80
                                : normalized.EnumerateRunes().Count() > 16
                        )
                            throw new InvalidDataException($"{key} is too long.");
                        settings[key] = normalized;
                    }
                    await SaveSettingsAsync(settings);
                    if (zone is not null && zone.Id != sessions.Clock.Zone.Id)
                        await sessions.ChangeTimeZoneAsync(zone);
                    saved = settings;
                }
                catch (Exception error)
                    when (error is InvalidDataException or System.Text.Json.JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
                finally
                {
                    settingsGate.Release();
                }
                // The simple-mode prompt section follows the mode: recently active topics rebuild
                // their snapshot once now, the others at their next turn.
                var refreshed = modeChanged ? await sessions.RefreshSimpleModeSnapshotsAsync() : [];
                var receipt = new JsonObject
                {
                    ["success"] = true,
                    ["settings"] = JsonData.WebNode(Presented(saved!)),
                    ["refreshedSessions"] = refreshed.Length,
                };
                // Only on an installation without Sessions; whether models were saved through
                // Setup first doesn't matter (hosted tenants use platform models).
                if (answeredChoice)
                    receipt["firstSessionId"] = await EnsureFirstRunSessionAsync(
                        locale,
                        request.Headers.AcceptLanguage.ToString(),
                        SessionWait.Text(saved!["mode"]) == WebUiMode.Simple
                    );
                return Results.Ok(receipt);
            }
        );
        app.MapPost(
            "/api/sessions/{id}/name",
            async (string id, HttpRequest request) =>
            {
                var canonical = await CatalogRouteAsync(request);
                if (canonical is null)
                    return Results.NotFound(new JsonObject { ["error"] = "Session not found" });
                try
                {
                    var body =
                        await JsonNode.ParseAsync(request.Body) as JsonObject
                        ?? throw new InvalidDataException("Name must be an object.");
                    if (body.Any(pair => pair.Key != "name"))
                        throw new InvalidDataException("Unsupported name fields.");
                    var name =
                        body["name"] is JsonValue value
                        && value.TryGetValue<string>(out var text)
                        && text.Trim().Length > 0
                            ? text.Trim()
                            : null;
                    await runtime.UpdateDisplayNameAsync(canonical, name);
                    return Results.Ok(
                        new JsonObject
                        {
                            ["success"] = true,
                            ["sessionId"] = canonical,
                            ["displayName"] = name,
                        }
                    );
                }
                catch (Exception error)
                    when (error is InvalidDataException or System.Text.Json.JsonException)
                {
                    return Results.BadRequest(new JsonObject { ["error"] = error.Message });
                }
            }
        );
    }

    /// <summary>
    /// Records the WebUI defaults of a new installation at its first models save: Enter sends
    /// in browsers that never chose a send key, and the WebUI asks once whether to use simple
    /// or full mode. A failure leaves the previous defaults. Returns whether the mode choice
    /// is now pending, in which case the choice creates the first topic.
    /// </summary>
    private async Task<bool> RecordFirstRunWebUiDefaultsAsync()
    {
        await settingsGate.WaitAsync();
        try
        {
            var settings = ReadSettings();
            settings["sendKeyDefault"] = "enter";
            var pending = WebUiMode.Parse(settings["mode"]) is null;
            if (pending)
                settings["modeChoice"] = WebUiMode.ChoicePending;
            await SaveSettingsAsync(settings);
            return pending;
        }
        catch (Exception error)
        {
            MainLog.Diagnostic(
                "First-run WebUI defaults were not saved: " + MainLog.SafeFailure(error),
                failure: true
            );
            return false;
        }
        finally
        {
            settingsGate.Release();
        }
    }

    /// <summary>
    /// The settings as the WebUI reads them. Installations without the first-run record
    /// keep Ctrl/Cmd+Enter and full mode; these defaults are presented, never written.
    /// </summary>
    private JsonObject Presented(JsonObject settings)
    {
        var presented = (JsonObject)settings.DeepClone();
        if (sessions.Clock.Hosted)
            presented["timeZone"] = sessions.Clock.Zone.Id;
        presented["sendKeyDefault"] ??= "modEnter";
        presented["mode"] = WebUiMode.Parse(settings["mode"]) ?? WebUiMode.Full;
        presented.Remove("modeChoice");
        presented["modeChoicePending"] =
            WebUiMode.Parse(settings["mode"]) is null
            && SessionWait.Text(settings["modeChoice"]) == WebUiMode.ChoicePending;
        return presented;
    }

    private Task SaveSettingsAsync(JsonObject settings) =>
        sessions.ConfigDocuments.ReplaceAsync(
            ConfigDocumentName.WebUi,
            new System.Text.UTF8Encoding(false).GetBytes(settings.ToJsonText()),
            CancellationToken.None
        );

    private JsonObject ReadSettings()
    {
        try
        {
            if (
                sessions.ConfigDocuments.Read(ConfigDocumentName.WebUi) is { } bytes
                && JsonNode.Parse(ConfigDocumentText.Decode(bytes)) is JsonObject settings
            )
            {
                var result = new JsonObject
                {
                    ["instanceName"] =
                        settings["instanceName"]?.DeepClone() ?? JsonValue.Create(""),
                    ["tabIcon"] = settings["tabIcon"]?.DeepClone() ?? JsonValue.Create(""),
                };
                if (sessions.Clock.Hosted && settings.ContainsKey("timeZone"))
                    result["timeZone"] = settings["timeZone"]?.DeepClone();
                if (SessionWait.Text(settings["sendKeyDefault"]) is "enter" or "modEnter")
                    result["sendKeyDefault"] = SessionWait.Text(settings["sendKeyDefault"]);
                if (WebUiMode.Parse(settings["mode"]) is { } mode)
                    result["mode"] = mode;
                if (SessionWait.Text(settings["modeChoice"]) == WebUiMode.ChoicePending)
                    result["modeChoice"] = WebUiMode.ChoicePending;
                return result;
            }
        }
        catch (Exception error) when (error is System.Text.Json.JsonException || (!sessions.Clock.Hosted && error is IOException)) { }
        return new JsonObject { ["instanceName"] = "", ["tabIcon"] = "" };
    }
}
