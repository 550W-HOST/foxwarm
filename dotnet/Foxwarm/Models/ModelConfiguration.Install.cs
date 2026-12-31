using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Tools;

namespace Foxwarm.Models;

internal sealed class ConfigChangedException() : InvalidOperationException("Configuration changed.");

internal sealed partial class ModelConfiguration
{
    internal Task<JsonObject> SaveAsync(JsonObject input) =>
        InstallAsync(
            "models",
            _ =>
                Task.FromResult(
                    Encoding.UTF8.GetBytes(
                        input.ContainsKey("yaml") ? JsString(input["yaml"]) : BuildForm(input)
                    )
                ),
            requireKnownDefault: true
        );

    internal Task<JsonObject> SaveAppAsync(string raw, string? baseline = null) =>
        InstallAsync("config", _ =>
        {
            if (baseline is not null && ReadCurrentAppRaw() != baseline)
                throw new ConfigChangedException();
            return Task.FromResult(Encoding.UTF8.GetBytes(raw));
        });

    // Every candidate factory and section read runs after prior installations settle.
    internal async Task<JsonObject> InstallAsync(
        string target,
        Func<CancellationToken, Task<byte[]>> candidate,
        ToolAuthorizationAuthority? authorization = null,
        Func<CancellationToken, Task>? authorize = null,
        CancellationToken token = default,
        bool webhooksLocked = false,
        bool requireKnownDefault = false,
        bool acceptCommittedApp = false
    )
    {
        await mutation.WaitAsync(token);
        try
        {
            if (authorize is not null)
                await authorize(token);
            token.ThrowIfCancellationRequested();
            if (target == "config")
                return await InstallAppAsync(candidate, token, webhooksLocked, acceptCommittedApp);
            var bytes = await candidate(token);
            if (target == "tool-rules")
            {
                if (authorization is null)
                    throw new InvalidOperationException(
                        "Tool authorization installation is unavailable."
                    );
                await authorization.InstallAsync(bytes, token);
                return Installed(target, ["tool-rules"], [], []);
            }
            var raw = new UTF8Encoding(false, true).GetString(bytes);
            // UTF-8 BOM is preserved in the installed bytes, but is not part of YAML.
            if (raw.StartsWith('\uFEFF'))
                raw = raw[1..];
            if (target == "models")
            {
                var firstRun = !ModelsInstalled;
                var generation = Secrets.Store.Generation;
                bool whileLocked;
                HostModels next;
                using (gate.Enter())
                {
                    resolvedWhileLocked = false;
                    next = Validate(raw, install: true, requireKnownDefault: requireKnownDefault);
                    whileLocked = resolvedWhileLocked;
                }
                // First-run Setup ends with this save, so it must not install an unfinished key.
                if (!ModelsInstalled)
                    ModelApiKeys.EnsureUsableForFirstRun(next);
                await ReplaceRawAsync(
                    ConfigDocumentName.Models,
                    bytes,
                    token,
                    () =>
                    {
                        using (gate.Enter())
                        {
                            Secrets.SetTextRedactionKnownLabels(next.KnownLabels);
                            catalog = next;
                            cachedRaw = raw;
                            cachedSecretGeneration = generation;
                            cachedWhileLocked = whileLocked;
                        }
                        Secrets.Invalidate();
                    }
                );
                // The seed is a separate first-run effect; the models receipt keeps its shape.
                if (firstRun)
                    await SeedAppAsync(token);
                return Installed(target, ["models"], [], []);
            }
            throw new InvalidDataException("Unknown configuration target.");
        }
        finally
        {
            mutation.Release();
        }
    }

    private async Task<JsonObject> InstallAppAsync(
        Func<CancellationToken, Task<byte[]>> candidate,
        CancellationToken token,
        bool webhooksLocked,
        bool acceptCommittedApp
    )
    {
        var (config, access) = await PersistAppAsync(candidate, token, webhooksLocked, acceptCommittedApp);
        var running = RunningApp();
        var restart = running.Select(pair => pair.Key)
            .Concat(config.Select(pair => pair.Key))
            .Distinct(StringComparer.Ordinal)
            .Where(key =>
                key is not ("access" or "channels" or "sessionAutoTitle" or "agentDefaultNode")
                && !JsonNode.DeepEquals(running[key], config[key])
            )
            .ToList();
        if (!JsonNode.DeepEquals(app["channels"]?["webui"], config["channels"]?["webui"]))
            restart.Add("channels.webui");
        var notApplied = new List<string>();
        if (access.Values.Any(identity => identity.Mcp) && !Access.McpRuntimeAvailable)
        {
            notApplied.Add("access.surfaces.mcp");
            restart.Add("access.surfaces.mcp");
        }
        var webhooks = access.Values.Any(identity => identity.Webhook is not null);
        var acp = access.Values.Any(identity => identity.Acp is not null);
        if (acp && !Access.AcpRuntimeAvailable)
        {
            notApplied.Add("access.surfaces.acp");
            restart.Add("access.surfaces.acp");
        }
        if (webhooks && !Access.WebhookRuntimeAvailable)
        {
            notApplied.Add("access.surfaces.webhook");
            restart.Add("access.surfaces.webhook");
        }
        if (ManagedChannels is not null && restart.Contains("channels.webui"))
            notApplied.Add("channels.webui");
        if (
            ManagedChannels is null
            && (config.ContainsKey("channels") || app.ContainsKey("channels"))
        )
            notApplied.Add("channels");
        try
        {
            await Access.ApplyAsync(access);
        }
        catch (IOException)
        {
            notApplied.Add("access.connections");
        }
        var applied = Access.McpRuntimeAvailable
            ? new List<string> { "access.identities", "access.surfaces.mcp" }
            : new List<string> { "access.identities" };
        if (webhooks && Access.WebhookRuntimeAvailable)
            applied.Add("access.surfaces.webhook");
        if (acp && Access.AcpRuntimeAvailable)
            applied.Add("access.surfaces.acp");
        var autoTitle = AppConfigurationRules.SessionAutoTitle(config);
        if (autoTitle != sessionAutoTitle)
            applied.Add("sessionAutoTitle");
        sessionAutoTitle = autoTitle;
        var nodeDefault = AppConfigurationRules.AgentDefaultNode(config);
        if (nodeDefault != agentDefaultNode)
            applied.Add("agentDefaultNode");
        agentDefaultNode = nodeDefault;
        JsonObject? reload = null;
        if (ManagedChannels is { } runtime)
        {
            reload = await runtime.ReloadAsync();
            applied.Add("channels");
            foreach (var status in (reload["statuses"] as JsonArray ?? []).OfType<JsonObject>())
                if (
                    SessionCatalog.Flag(status["enabled"])
                    && !SessionCatalog.Flag(status["running"])
                )
                    notApplied.Add("channels." + SessionWait.Text(status["channelId"]));
        }
        // Other Main app settings remain startup snapshots.
        var result = Installed("config", applied, notApplied, restart);
        if (reload is not null)
            result["reload"] = reload;
        return result;
    }

    // First-run Setup gives a new installation its initial app settings. An existing
    // config.yaml is never edited, and installations that pre-create models.yaml skip this.
    internal async Task<bool> SeedAppAsync(CancellationToken token)
    {
        if (Documents.Exists(ConfigDocumentName.Config) || !File.Exists(AppTemplatePath))
            return false;
        await appPersistence.WaitAsync(token);
        try
        {
            if (Documents.Exists(ConfigDocumentName.Config))
                return false;
            var bytes = await File.ReadAllBytesAsync(AppTemplatePath, token);
            var seeded = Effective(
                ConfigurationYaml.Parse(
                    new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF'),
                    "app config template"
                ),
                tenantDocument: true
            );
            AppConfigurationRules.Validate(seeded);
            // Never replace a document created concurrently by another writer.
            if (!await Documents.TryCreateAsync(ConfigDocumentName.Config, bytes, token))
                return false;
            sessionAutoTitle = AppConfigurationRules.SessionAutoTitle(seeded);
            agentDefaultNode = AppConfigurationRules.AgentDefaultNode(seeded);
            return true;
        }
        catch (Exception error) when (error is IOException or InvalidDataException)
        {
            // The models save already committed; a missing seed only leaves defaults.
            System.Diagnostics.Trace.TraceWarning(
                "Initial app configuration was not written: {0}",
                error.Message
            );
            return false;
        }
        finally
        {
            appPersistence.Release();
        }
    }

    private async Task<(
        JsonObject Config,
        System.Collections.Immutable.ImmutableDictionary<string, AccessIdentity> Access
    )> PersistAppAsync(
        Func<CancellationToken, Task<byte[]>> candidate,
        CancellationToken token,
        bool webhooksLocked = false,
        bool acceptCommittedApp = false
    )
    {
        // Only persistence is shared with direct command saves. Release before access/runtime
        // application, which may join a Weixin handler that is itself confirming a login.
        await appPersistence.WaitAsync(token);
        try
        {
            var bytes = await candidate(token);
            var raw = new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF');
            // The saved counts come from the document this save replaces, read under the same
            // serialization.
            ConfigurationCounts? saved = Limits is null ? null : await SavedConfigurationCountsAsync(token);
            var validated = await ValidateAppCandidateAsync(raw, saved);
            if (webhooksLocked)
                RequireProtectedIdentities(validated.Access);
            try
            {
                await ReplaceRawAsync(ConfigDocumentName.Config, bytes, token);
            }
            catch (AuthorityCommittedException) when (acceptCommittedApp)
            {
                // Pairing must activate and acknowledge the credential already on disk.
                // Rejecting it would make the bridge discard its only copy on reconnect.
            }
            Secrets.Invalidate();
            return validated;
        }
        finally
        {
            appPersistence.Release();
        }
    }

    // Model-facing error copy; the coordinator owns its wording.
    internal const string WebhooksLockedError =
        "set_config cannot add or change webhook identities. Ask the user to configure webhooks in Management Center › Config file.";

    internal const string AcpLockedError =
        "set_config cannot add, remove or change ACP identities. Ask the user to configure ACP access in Management Center › Config file.";

    /// <summary>
    /// Model-reachable saves may keep or remove webhook identities but not add or change one:
    /// a webhook is a public endpoint that can run unattended code, so only the user's Setup
    /// save or a direct file edit creates it. Compared with the saved file, not the live snapshot.
    /// </summary>
    private void RequireProtectedIdentities(
        System.Collections.Immutable.ImmutableDictionary<string, AccessIdentity> candidate
    )
    {
        System.Collections.Immutable.ImmutableDictionary<string, AccessIdentity> current;
        try
        {
            var saved = ConfigurationYaml.Parse(ReadCurrentAppRaw(), "app config");
            current = AccessConfiguration.Normalize(saved["access"], saved.ContainsKey("access"));
        }
        catch (InvalidDataException)
        {
            current = System
                .Collections
                .Immutable
                .ImmutableDictionary<string, AccessIdentity>
                .Empty;
        }
        foreach (var id in candidate.Keys.Union(current.Keys))
        {
            var before = current.GetValueOrDefault(id);
            var after = candidate.GetValueOrDefault(id);
            if ((before?.Acp is not null || after?.Acp is not null)
                && !AccessConfiguration.SameAcp(before, after))
                throw new InvalidOperationException(AcpLockedError);
        }
        foreach (var (id, identity) in candidate)
        {
            if (identity.Webhook is not { } hook)
                continue;
            if (
                !current.TryGetValue(id, out var existing)
                || existing.Webhook is not { } existingHook
                || !AccessConfiguration.Equal(existing.Token, identity.Token)
                || !existingHook.SameAs(hook)
            )
                throw new InvalidOperationException(WebhooksLockedError);
        }
    }

    private async Task<(
        JsonObject Config,
        System.Collections.Immutable.ImmutableDictionary<string, AccessIdentity> Access
    )> ValidateAppCandidateAsync(string raw, ConfigurationCounts? saved = null)
    {
        var config = Effective(ConfigurationYaml.Parse(raw, "app config"), tenantDocument: true);
        AppConfigurationRules.Validate(config);
        var access = AccessConfiguration.Normalize(config["access"], config.ContainsKey("access"));
        Access.Validate(access);
        AccessConfiguration.Validate(
            access,
            await HttpServerSettings.ReadExistingTokenAsync(Paths.DataRoot, credentials) ?? ""
        );
        if (Limits is { } limits)
            RequireConfigurationCounts(limits, config, access, saved ?? default);
        return (config, access);
    }

    internal static JsonObject Installed(
        string target,
        IEnumerable<string> applied,
        IEnumerable<string> notApplied,
        IEnumerable<string> restart
    ) =>
        new()
        {
            ["saved"] = true,
            ["target"] = target,
            ["applied"] = Strings(applied),
            ["notApplied"] = Strings(notApplied),
            ["restartRequired"] = Strings(restart),
        };

    private static JsonArray Strings(IEnumerable<string> values) =>
        new(values.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray());

    private async Task ReplaceRawAsync(
        ConfigDocumentName name,
        byte[] bytes,
        CancellationToken token,
        Action? publish = null
    )
    {
        Exception? durability = null;
        try
        {
            await Documents.ReplaceAsync(name, bytes, token);
        }
        catch (AuthorityCommittedException error)
        {
            durability = error.InnerException;
        }
        // The file is in place; publish it even when its directory sync failed.
        try
        {
            publish?.Invoke();
        }
        catch (Exception error)
        {
            durability ??= error;
        }
        if (durability is not null)
            throw new AuthorityCommittedException(
                "Configuration committed but final durability failed.",
                durability
            );
    }
}
