using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted;
using Foxwarm.Models;
using Foxwarm.Storage;
using Foxwarm.Sessions;

namespace Foxwarm.Tests.Hosted;

public sealed class PlatformModelTests
{
    private static string Definition(string keyFile) => $$"""
        health: {port: 3000}
        blobs: {backend: postgres}
        platformModels:
          defaultWeeklyBudgetUsd: 0.15
          default: chat
          providers:
            shared:
              providerType: openai-responses
              baseUrl: https://upstream.example/v1
              apiKeyFile: {{keyFile}}
              models:
                - {id: chat, pricing: {cached: 1, input: 2, output: 3, cacheWrite: 2.5, cacheWrite12h: 5} }
        """;

    [Fact]
    public void Known_platform_model_uses_only_the_deployment_tariff()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        File.WriteAllText(key, "fixture");
        var yaml = Definition(key).Replace("https://upstream.example/v1", "https://api.openai.com/v1")
            .Replace("chat", "gpt-6.2-sol");
        var leaf = Assert.Single(DeploymentConfiguration.Parse(yaml).Platform!.Catalog.Options);
        Assert.Equal(2, (double)leaf.Configuration["pricing"]!["input"]!);
        var missing = yaml[..yaml.IndexOf(", pricing:", StringComparison.Ordinal)] + " }";
        Assert.Contains("requires pricing", Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(missing)).Message);
    }

    [Fact]
    public async Task InstallsUseTheOperatorLeafWithoutInheritingTenantSettingsOrPublishingItsConnection()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "mounted-key");
        await File.WriteAllTextAsync(key, "deployment-test-token");
        var deployment = DeploymentConfiguration.Parse(Definition(key)
            .Replace("https://upstream.example/v1", "https://api.openai.com/v1")
            .Replace("id: chat,", "id: chat, upstreamModelId: operator-private-id, maxRequestImages: 35,"));
        var paths = HostPaths.ForDataRoot(temp.Path);
        var docs = new FileConfigDocuments(paths);
        var sources = new ConfigurationSources(docs, deployment.Root, p => new(p.DataRoot), new FileInstanceCredentials(temp.Path)) { Platform = deployment.Platform };
        var config = new ModelConfiguration(paths, sources);
        var initial = await config.CaptureAsync();
        Assert.Equal("shared/chat", initial.DefaultKey);
        Assert.Empty((string)config.Diagnostics()["rawYaml"]!);
        Assert.False((bool)config.Diagnostics()["oobe"]!);
        var candidate = """
            default: mixed
            defaultEffort: low
            defaultChildModel: shortcut
            defaultChildEffort: none
            defaults: {contextLimit: 1234, maxOutput: 123, maxRequestImages: 2}
            providers:
              mine: {providerType: openai-responses, baseUrl: 'https://mine.example', model: own}
              shortcut: shared/chat
              mixed: {providerType: failover, targets: [shortcut,mine]}
            """;
        var preview = config.PreviewEffective(candidate);
        Assert.Equal("mixed", (string?)preview["defaultKey"]);
        Assert.DoesNotContain("api.openai.com", preview.ToJsonString());
        Assert.DoesNotContain("deployment-test-token", preview.ToJsonString());
        Assert.Equal("mine/own", (string?)Assert.Single(preview["models"]!.AsArray())!["key"]);
        await config.SaveAsync(new() { ["yaml"] = candidate });
        var catalog = config.Capture();
        Assert.Equal("mixed", catalog.DefaultKey);
        Assert.Equal(["shared/chat", "mine/own"], catalog.Resolve("mixed").Targets);
        var leaf = catalog.Resolve("shortcut");
        Assert.True(leaf.IsPlatform);
        Assert.Equal("openai", leaf.Resolution?.EndpointService?.Id);
        Assert.Equal("operator-private-id", leaf.UpstreamModelId);
        Assert.Equal(35, leaf.MaxRequestImages);
        Assert.Equal(2, catalog.Resolve("mine/own").MaxRequestImages);
        var options = WebUiContract.Models(catalog)["models"]!.AsArray();
        Assert.True(JsonNode.DeepEquals(options, preview["options"]));
        Assert.Equal("shortcut", catalog.DefaultChildModel);
        Assert.Equal("none", catalog.DefaultChildEffort);
        Assert.Equal("low", catalog.Select(new JsonObject()).RequestedEffort);
        Assert.Null(deployment.Platform!.Catalog.DefaultEffort);
        Assert.DoesNotContain("operator-private-id", options.ToJsonString());
        Assert.DoesNotContain("deployment-test-token", options.ToJsonString());
        foreach (var name in new[] { "shared/chat", "shortcut", "mixed" })
        {
            var option = options.Single(item => (string?)item!["key"] == name)!;
            Assert.Null(option["service"]);
            Assert.Null(option["upstreamModelId"]);
        }
        Assert.Equal("deployment-test-token", leaf.Token);
        Assert.Equal(200000, leaf.ContextLimit);
        Assert.False(catalog.Resolve("mine").IsPlatform);
        Assert.Equal(1234, catalog.Resolve("mine").ContextLimit);
        Assert.Equal(candidate, (string?)config.Diagnostics()["rawYaml"]);
        Assert.DoesNotContain("api.openai.com", config.Diagnostics().ToJsonString());
        foreach (var name in new[] { "shared", "shared/chat" })
        {
            var collision = "providers:\n  " + name + ": {providerType: openai, apiKey: own-key, model: other}\n";
            var error = await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveAsync(new() { ["yaml"] = collision }));
            Assert.Contains(name, error.Message);
            await docs.ReplaceAsync(ConfigDocumentName.Models, Encoding.UTF8.GetBytes(collision), default);
            Assert.Equal("deployment-test-token", config.Capture().Resolve("shared/chat").Token);
            Assert.Contains(name, config.Diagnostics()["platformNameCollisions"]!.AsArray().Select(n => (string?)n));
        }
    }

    [Fact]
    public void PlatformAliasesKeepTheirSelectionKeyAndShareOnePricedLeaf()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        File.WriteAllText(key, "fixture");
        var yaml = Definition(key).Replace("default: chat", "default: web-search")
            .Replace("providers:", "providers:\n    web-search: shared/chat");
        var platform = DeploymentConfiguration.Parse(yaml).Platform!;
        var root = ConfigurationYaml.Parse("providers: {}\nplatformContextLimits: {shared/chat: 40000, web-search: 50000}", "models");
        var catalog = HostModels.Parse(root, new(), platform: platform);
        Assert.Equal("web-search", catalog.DefaultKey);
        Assert.Equal("web-search", catalog.Canonical("web-search"));
        Assert.Equal("shared/chat", catalog.Resolve("web-search").Key);
        Assert.True(catalog.Resolve("web-search").IsPlatform);
        Assert.Equal(40000, catalog.Resolve("web-search").ContextLimit);
        Assert.Equal(["web-search"], platform.IgnoredContextLimits(root));
        Assert.Equal("shared/chat", (string?)Assert.Single(platform.PublicModels(catalog))!["key"]);
        var alias = Assert.Single(catalog.Options, model => model.ProviderType == "alias");
        Assert.Equal(["shared/chat"], alias.Targets);
        var shadow = ConfigurationYaml.Parse("providers: {web-search: shared}", "models");
        Assert.Throws<InvalidDataException>(() => platform.RemoveCollisions(shadow, install: true));
        var nested = ConfigurationYaml.Parse("providers: {indirect: web-search}", "models");
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(nested, new(), platform: platform));
        Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(yaml + "\n    indirect: web-search"));
    }

    [Fact]
    public async Task A_retired_platform_default_falls_back_on_load_and_requires_a_new_choice_in_setup()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        await File.WriteAllTextAsync(key, "fixture");
        var deployment = DeploymentConfiguration.Parse(Definition(key));
        var paths = HostPaths.ForDataRoot(temp.Path);
        var documents = new FileConfigDocuments(paths);
        const string yaml = "default: shared/retired\nproviders: {}\n";
        await documents.ReplaceAsync(ConfigDocumentName.Models, Encoding.UTF8.GetBytes(yaml), default);
        var config = new ModelConfiguration(paths, new ConfigurationSources(
            documents, deployment.Root, p => new(p.DataRoot), new FileInstanceCredentials(temp.Path)
        ) { Platform = deployment.Platform });

        Assert.Equal("shared/chat", config.Capture().DefaultKey);
        var preview = config.PreviewEffective(yaml);
        Assert.Equal("shared/chat", (string?)preview["defaultKey"]);
        Assert.Equal("shared/retired", (string?)preview["ignoredDefaultModel"]);
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveAsync(new() { ["yaml"] = yaml }));
        Assert.Contains("shared/retired", error.Message);
    }

    [Fact]
    public async Task PlatformContextIsTenantLocalAndReachesAliasesRoutesAndCompaction()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        await File.WriteAllTextAsync(key, "fixture");
        var deployment = DeploymentConfiguration.Parse(Definition(key)
            .Replace("id: chat,", "id: chat, contextLimit: 300000, maxContextLimit: 1000000,"));
        var paths = HostPaths.ForDataRoot(temp.Path);
        var docs = new FileConfigDocuments(paths);
        var platform = deployment.Platform!;
        var config = new ModelConfiguration(paths, new ConfigurationSources(
            docs, deployment.Root, p => new(p.DataRoot), new FileInstanceCredentials(temp.Path)
        ) { Platform = platform });
        const string routes = """
            defaults: {contextLimit: 240000}
            providers:
              mine: {model: local}
              shortcut: shared
              mixed: {providerType: failover, targets: [shortcut, mine]}
            """;
        static string WithLimit(string value) => $"platformContextLimits: {{shared/chat: {value}}}\n" + routes;
        var initial = config.Capture();
        Assert.Equal(300000, initial.Resolve("shared").ContextLimit);
        await config.SaveAsync(new() { ["yaml"] = WithLimit("180000") });
        var tenant = config.Capture();
        var options = WebUiContract.Models(tenant)["models"]!.AsArray();
        foreach (var name in new[] { "shared/chat", "shortcut", "mixed" })
        {
            Assert.Equal(180000, tenant.Resolve(name).ContextLimit);
            Assert.Equal(153000, SessionModelSettings.EffectiveThreshold(new() { ["model"] = name }, tenant));
            var option = options.Single(item => (string?)item!["key"] == name)!;
            Assert.Equal(180000, (double)option["contextLimit"]!);
        }
        Assert.Equal(180000, (double)tenant.Resolve("shared").Configuration["contextLimit"]!);
        Assert.Equal(240000, tenant.Resolve("mine").ContextLimit);
        Assert.Equal(300000, initial.Resolve("shared").ContextLimit);
        Assert.Equal(300000, (double)platform.Catalog.Resolve("shared").Configuration["contextLimit"]!);
        foreach (var invalid in new[] { "0", "-1", "1.5", "null", "'100'", "1000001", "{apiKey: private}" })
        {
            Assert.Throws<InvalidDataException>(() => config.PreviewEffective(WithLimit(invalid)));
            await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveAsync(new() { ["yaml"] = WithLimit(invalid) }));
        }
        Assert.Equal(WithLimit("180000"), (string?)config.Diagnostics()["rawYaml"]);
        await config.SaveAsync(new() { ["yaml"] = WithLimit("1000000") });
        Assert.Equal(1000000, config.Capture().Resolve("shared").ContextLimit);
        Assert.Equal(240000, config.Capture().Resolve("mixed").ContextLimit);
        await config.SaveAsync(new() { ["yaml"] = routes });
        Assert.Equal(300000, config.Capture().Resolve("shared").ContextLimit);

        var retired = "defaultChildModel: old/retired\n" + WithLimit("180000").Replace("shared/chat: 180000", "old/retired: 40000, shared/chat: 180000");
        await docs.ReplaceAsync(ConfigDocumentName.Models, Encoding.UTF8.GetBytes(retired), default);
        Assert.Equal(180000, config.Capture().Resolve("shared").ContextLimit);
        Assert.False(config.Capture().Contains("old/retired"));
        Assert.Null(config.Capture().DefaultChildModel);
        var edited = retired.Replace("180000", "170000");
        Assert.Equal("old/retired", (string?)config.PreviewEffective(edited)["ignoredDefaultChildModel"]);
        Assert.Equal("old/retired", (string?)Assert.Single(config.PreviewEffective(edited)["ignoredPlatformContextLimits"]!.AsArray()));
        await config.SaveAsync(new() { ["yaml"] = edited });
        Assert.Equal(170000, config.Capture().Resolve("shared").ContextLimit);
        var diagnostics = config.Diagnostics();
        Assert.Equal("old/retired", (string?)Assert.Single(diagnostics["ignoredPlatformContextLimits"]!.AsArray()));
        Assert.Equal(edited, (string?)diagnostics["rawYaml"]);

        var stored = WithLimit("1100000");
        await docs.ReplaceAsync(ConfigDocumentName.Models, Encoding.UTF8.GetBytes(stored), default);
        Assert.Equal(1000000, config.Capture().Resolve("shortcut").ContextLimit);
        Assert.Equal(stored, (string?)config.Diagnostics()["rawYaml"]);
    }

    [Fact]
    public void ContextMaximumDefaultsToTheDeploymentWindowAndCanBeInheritedOrOverridden()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        File.WriteAllText(key, "fixture");
        var yaml = Definition(key).Replace("id: chat,", "id: chat, contextLimit: 120000,");
        var tenant = ConfigurationYaml.Parse("providers: {}\nplatformContextLimits: {shared/chat: 130000}", "models");
        var legacy = DeploymentConfiguration.Parse(yaml).Platform!;
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(tenant, new(), platform: legacy, install: true));
        var inherited = yaml.Replace("apiKeyFile:", "maxContextLimit: 150000\n      apiKeyFile:");
        var platform = DeploymentConfiguration.Parse(inherited).Platform!;
        Assert.Equal(130000, HostModels.Parse(tenant, new(), platform: platform, install: true).Resolve("shared").ContextLimit);
        foreach (var value in new[] { "119999", "-1", "1.5", "null" })
            Assert.Contains("maxContextLimit", Assert.Throws<HostedBootstrapException>(() =>
                DeploymentConfiguration.Parse(inherited.Replace("id: chat,", $"id: chat, maxContextLimit: {value},"))).Message);
    }

    [Fact]
    public void DeploymentRefusesUnpricedLeavesInvalidDefaultsAndInlineOrMissingKeys()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "key");
        var yaml = Definition(key);
        Assert.Contains(key, Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(yaml)).Message);
        File.WriteAllText(key, "platform-key");
        foreach (var (candidate, error) in new[] {
            (yaml.Replace("platformModels:", "platformModels:\n  apiKey: inline"), "apiKeyFile"),
            (yaml.Replace("apiKeyFile:", "apiKey:"), "apiKeyFile"),
            (yaml.Replace(", pricing: {cached: 1, input: 2, output: 3, cacheWrite: 2.5, cacheWrite12h: 5}", ""), "pricing"),
            (yaml.Replace(", cacheWrite12h: 5", ""), "shared/chat requires cacheWrite"),
            (yaml.Replace("input: 2, ", ""), "pricing.input"),
            (yaml.Replace("cacheWrite12h: 5", "cacheWrite12h: 5, future: 1"), "pricing.future"),
            (yaml.Replace("cacheWrite12h: 5", "cacheWrite12h: 5, longContext: {above: 10, cached: 1, input: 2, output: 3, cacheWrite: 3, cacheWrite12h: 5, extra: 1}"), "pricing.longContext.extra"),
            (yaml.Replace("default: chat", "default: absent"), "platformModels.default"),
            (yaml.Replace("0.15", "-1"), "defaultWeeklyBudgetUsd"),
            (yaml.Replace("apiKeyFile:", "imageGeneration: true\n      apiKeyFile:"), "imageGeneration"),
            (yaml.Replace("apiKeyFile:", "imageGeneration: {enabled: false, api: images, mode: separate, model: img, pricing: {input: 1, imageInput: 2, output: 3, future: 1}}\n      apiKeyFile:"), "imageGeneration.pricing.future"),
            (yaml.Replace("apiKeyFile:", "webSearch: true\n      apiKeyFile:"), "webSearchPerCall"),
            (yaml.Replace("apiKeyFile:", "imageGeneration: {model: img}\n      apiKeyFile:"), "pricing.imageGeneration"),
            (yaml.Replace("apiKeyFile:", "imageGeneration: {model: img}\n      apiKeyFile:").Replace("cacheWrite12h: 5", "cacheWrite12h: 5, imageGeneration: {model: other, textInput: 5, cachedTextInput: 1, imageInput: 8, cachedImageInput: 2, imageOutput: 30}"), "must match"),
            (yaml.Replace("cacheWrite12h: 5", "cacheWrite12h: 5, imageGeneration: {model: img, textInput: 5}"), "cachedTextInput"),
            (yaml.Replace("cacheWrite12h: 5", "cacheWrite12h: 5, webSearchPerCall: -0.1"), "webSearchPerCall"),
        }) Assert.Contains(error, Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(candidate)).Message);
    }

    [Fact]
    public void ModelKeyFilesCanReplaceProviderDefaultsButEveryLeafNeedsAValidKey()
    {
        using var temp = new TempDirectory();
        var file = Path.Combine(temp.Path, "model-key");
        var empty = Path.Combine(temp.Path, "empty");
        File.WriteAllText(file, "  fixture-token\n");
        File.WriteAllText(empty, " \n");
        var yaml = Definition(file).Replace($"apiKeyFile: {file}", "").Replace("baseUrl: https://upstream.example/v1", "");
        string With(string settings) => yaml.Replace("id: chat,", $"id: chat, {settings},");
        var valid = With($"baseUrl: 'https://relay.example/v1', apiKeyFile: '{file}'");
        var model = DeploymentConfiguration.Parse(valid).Platform!.Catalog.Resolve("shared/chat");
        Assert.Equal("fixture-token", model.Token);
        Assert.Equal("https://relay.example/v1", model.BaseUrl);
        Assert.DoesNotContain(file, model.Configuration.ToJsonString());
        foreach (var (input, reason) in new[]
        {
            (yaml, "requires apiKeyFile"),
            (With("apiKey: inline"), "inline apiKey"),
            (With("apiKeyFile: relative"), "absolute apiKeyFile"),
            (With($"apiKeyFile: '{empty}'"), "empty apiKeyFile"),
            (With($"apiKeyFile: '{file}.missing'"), "cannot read apiKeyFile"),
            (valid.Replace("https://relay.example/v1", "relative"), "baseUrl"),
            (Definition(file).Replace("id: chat,", "id: chat, apiKeyFile: null,"), "absolute apiKeyFile"),
        })
        {
            var error = Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(input));
            Assert.Contains("shared/chat", error.Message);
            Assert.Contains(reason, error.Message);
        }
    }

    [Fact]
    public void ProviderToolShorthandEnablesAndPricesBothToolsOnEveryPlatformLeaf()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "key");
        File.WriteAllText(key, "test-key");
        var fragment = File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "Hosted", "Fixtures", "platform-model-tools.yaml"));
        // Replace only the mount path so the same check can exercise a deployment fragment offline.
        var yaml = "health: {port: 3000}\nblobs: {backend: postgres}\n" + System.Text.RegularExpressions.Regex.Replace(
            fragment, @"(?m)^(\s*apiKeyFile:)[^\r\n]*", m => m.Groups[1].Value + " " + JsonValue.Create(key)!.ToJsonString());
        var catalog = DeploymentConfiguration.Parse(yaml).Platform!.Catalog;
        Assert.Equal(new[] { "gpt-6-luna", "gpt-6.1-terra", "gpt-6.2-astra", "gpt-6.2-sol" },
            catalog.Options.Select(leaf => leaf.ModelId).Order(StringComparer.Ordinal));
        var reported = JsonNode.Parse("""
            {"tool_usage":{"web_search":{"num_requests":1},"image_gen":{"input_tokens_details":{"text_tokens":75,"image_tokens":0},"output_tokens":824}}}
            """)!.AsObject();
        foreach (var leaf in catalog.Options)
        {
            Assert.True((bool)leaf.Configuration["webSearch"]!["enabled"]!);
            Assert.True((bool)leaf.Configuration["imageGeneration"]!["enabled"]!);
            var options = ConfiguredModelRequests.Plan(leaf, new(new Uri("https://example.invalid"), "", "", "", "", 100), "none", "", "session", "turn");
            var tools = ResponsesRequestPlan.Build([], options)["tools"]!.AsArray();
            Assert.Contains(tools, t => (string?)t?["type"] == "web_search");
            Assert.Contains(tools, t => (string?)t?["type"] == "image_generation" && (string?)t["model"] == "gpt-image-2.6-flare");
            var cost = ModelUsageCost.Complete(leaf, new ChatResult(null, ResponsesCanonicalConverter.ResponseUsage(reported)));
            Assert.Equal(.035095, (double)cost!["cost"]!, 12);
        }
        var mismatch = yaml.Replace("imageGeneration: {model: gpt-image-2.6-flare}", "imageGeneration: {model: GPT-image-2.6-flare}");
        Assert.Contains("pricing.imageGeneration.model must match imageGeneration.model",
            Assert.Throws<HostedBootstrapException>(() => DeploymentConfiguration.Parse(mismatch)).Message);
    }

    [Fact]
    public async Task FailoverSkipsOtherPlatformTargetsAfterOneRefusalAndChargesReportedFailureUsage()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        File.WriteAllText(key, "upstream-key");
        var platform = DeploymentConfiguration.Parse(Definition(key).Replace("- {id: chat,", "- {id: other, pricing: {cached: 1, input: 2, output: 3, cacheWrite: 3, cacheWrite12h: 4}}\n        - {id: chat, webSearch: true,")
            .Replace("cacheWrite12h: 5", "cacheWrite12h: 5, webSearchPerCall: 0.01")).Platform!;
        var catalog = HostModels.Parse(ConfigurationYaml.Parse("""
            providers:
              personal: {providerType: openai-responses, model: private}
              alias: shared/chat
              pool: {providerType: failover, targets: [alias,shared/other,personal]}
            """, "models"), new(), platform: platform);
        var now = DateTimeOffset.UtcNow;
        catalog.PlatformBudget = new(now, .01m, now, 0, (_, _, _) => Task.CompletedTask, TimeProvider.System);
        var sent = new List<string>();
        using var http = new HttpClient(new PricingUpstream(sent));
        var owner = TestModelOwners.Create(http, new(new Uri("http://localhost"), "", "", "", "", 100), new ModelRouting(),
            delay: (_, _) => Task.CompletedTask);
        var retries = new List<ModelRetryEvent>();
        Task<ChatResult> Request() => owner.RequestAsync(
            new(
                "a",
                owner.Capture(catalog, "pool", null),
                "a",
                "turn",
                RequestHistory.FromMutable([]),
                (_, _) => Task.FromResult(""),
                ModelRequestScope.LowLevel,
                "low-level"
            ),
            new()
            {
                Retry = value => { retries.Add(value); return Task.FromResult(true); },
            },
            default
        );
        await Request();
        Assert.Equal(["chat", "private"], sent);
        Assert.Equal(.01m, (decimal)catalog.PlatformBudget.Status()["spentUsd"]!);
        retries.Clear();
        await Request();
        var refusal = Assert.Single(retries);
        Assert.False(refusal.Final);
        Assert.Equal("Trying another model.", refusal.UserMessage());
        Assert.Equal(0, refusal.DelayMs);
        foreach (var retry in new[] { refusal.ToJson(), SessionOwner.RetryProjection(refusal) })
        {
            Assert.Equal("platform_budget_exhausted", (string?)retry["code"]);
            Assert.Equal(now.AddDays(7).UtcDateTime.ToString("O"), (string?)retry["resetAt"]);
            Assert.True((bool)retry["hasOwnModels"]!);
        }
        Assert.Equal(["chat", "private", "private"], sent);
        Assert.Equal(.01m, (decimal)catalog.PlatformBudget.Status()["spentUsd"]!);
    }

    [Fact]
    public async Task Prewarm_charges_one_platform_request_even_when_the_output_limit_is_reached()
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        File.WriteAllText(key, "upstream-key");
        var platform = DeploymentConfiguration.Parse(Definition(key)).Platform!;
        var catalog = HostModels.Parse(new JsonObject { ["providers"] = new JsonObject() }, new(), platform: platform);
        var now = DateTimeOffset.UtcNow;
        catalog.PlatformBudget = new(now, 1m, now, 0, (_, _, _) => Task.CompletedTask, TimeProvider.System);
        using var http = new HttpClient(new PricingUpstream([]));
        var owner = TestModelOwners.Create(http, new(new Uri("http://localhost"), "", "", "", "", 100), new ModelRouting());
        var result = await owner.RequestAsync(
            new(
                "s",
                owner.Capture(catalog, "shared/chat", null),
                "cache",
                "turn",
                RequestHistory.FromMutable([]),
                (_, _) => Task.FromResult(""),
                ModelRequestScope.CompactPrewarm,
                "compact-prewarm"
            ),
            new(),
            default
        );
        Assert.Null(result.AssistantMessage);
        Assert.Equal(.000248m, (decimal)catalog.PlatformBudget.Status()["spentUsd"]!);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Cancellation_after_terminal_usage_keeps_one_debit_and_no_retry(bool prewarm)
    {
        using var temp = new TempDirectory();
        var key = Path.Combine(temp.Path, "platform-key");
        File.WriteAllText(key, "upstream-key");
        var platform = DeploymentConfiguration.Parse(Definition(key)).Platform!;
        var catalog = HostModels.Parse(new JsonObject { ["providers"] = new JsonObject() }, new(), platform: platform);
        var now = DateTimeOffset.UtcNow;
        catalog.PlatformBudget = new(now, 1m, now, 0, (_, _, _) => Task.CompletedTask, TimeProvider.System);
        using var stop = new CancellationTokenSource();
        var sent = new List<string>();
        using var http = new HttpClient(new PricingUpstream(sent, stop));
        var owner = TestModelOwners.Create(http, new(new Uri("http://localhost"), "", "", "", "", 100), new());
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => owner.RequestAsync(
            new(
                "s",
                owner.Capture(catalog, "shared/chat", null),
                "cache",
                "turn",
                RequestHistory.FromMutable([]),
                (_, _) => Task.FromResult(""),
                prewarm ? ModelRequestScope.CompactPrewarm : ModelRequestScope.Canonical,
                prewarm ? "compact-prewarm" : "normal-turn"
            ),
            new(),
            stop.Token
        ));
        Assert.True(stop.IsCancellationRequested);
        Assert.Equal(["chat"], sent);
        Assert.Equal(.000248m, (decimal)catalog.PlatformBudget.Status()["spentUsd"]!);
    }

    // At this boundary the SSE terminal has been read, but the owner hasn't accepted the reply.
    private sealed class CancelOnDispose(CancellationTokenSource stop) : HttpResponseMessage
    {
        protected override void Dispose(bool disposing)
        {
            if (disposing) stop.Cancel();
            base.Dispose(disposing);
        }
    }

    private sealed class PricingUpstream(List<string> sent, CancellationTokenSource? stop = null) : HttpMessageHandler
    {
        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token)
        {
            var body = JsonNode.Parse(await request.Content!.ReadAsStringAsync(token))!;
            var model = (string)body["model"]!;
            sent.Add(model);
            var response = (int?)body["max_output_tokens"] == 16
                ? """{"type":"response.incomplete","response":{"incomplete_details":{"reason":"max_output_tokens"},"usage":{"input_tokens":100,"output_tokens":16}}}"""
                : stop is not null
                ? """{"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":16},"output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}]}}"""
                : model == "chat"
                ? """{"type":"response.failed","response":{"tool_usage":{"web_search":{"num_requests":1}},"error":{"message":"fixture failure"}}}"""
                : """{"type":"response.completed","response":{"usage":{"input_tokens":100,"output_tokens":1},"output":[]}}""";
            HttpResponseMessage reply = stop is null ? new HttpResponseMessage() : new CancelOnDispose(stop);
            reply.Content = new StringContent("data: " + response + "\n\n", Encoding.UTF8, "text/event-stream");
            return reply;
        }
    }

    [Fact]
    public async Task DisabledModelsAndFailedSpendWritesHaveDistinctRefusalsWithoutAReset()
    {
        var now = DateTimeOffset.UtcNow;
        var disabled = new PlatformBudget(now, 0, null, 0, (_, _, _) => Task.CompletedTask, TimeProvider.System);
        var off = await Assert.ThrowsAsync<ModelAttemptFailure>(() => disabled.AdmitAsync(default));
        Assert.Equal(new PlatformBudgetFailure("platform_models_unavailable"), off.Platform);
        Assert.DoesNotContain("reset", off.Message);

        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var budget = new PlatformBudget(now, 1, null, 0, (_, _, _) => release.Task, TimeProvider.System);
        budget.Settle(.25m);
        var admission = budget.AdmitAsync(default);
        // A failing writer retries until shutdown, when it releases pending admissions.
        var closing = budget.CloseAsync();
        release.SetException(new IOException("spend write failed"));
        await Assert.ThrowsAsync<IOException>(() => closing);
        var failed = await Assert.ThrowsAsync<ModelAttemptFailure>(() => admission);
        Assert.Equal(new PlatformBudgetFailure("platform_spend_write_failed"), failed.Platform);
        Assert.Contains("Try again", failed.Message);
    }

    [Fact]
    public async Task AdmissionWaitsForPendingSettlementAndRetriesTheSameBatchAfterAnUncertainWrite()
    {
        var created = DateTimeOffset.UtcNow;
        var writes = new List<Guid>();
        var applying = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var budget = new PlatformBudget(created, 1, created, 0, async (_, cost, id) =>
        {
            Assert.Equal(.25m, cost);
            writes.Add(id);
            applying.TrySetResult();
            await release.Task;
            if (writes.Count == 1) throw new IOException("Lost commit reply");
        }, TimeProvider.System);
        budget.Settle(.25m);
        await applying.Task.WaitAsync(TimeSpan.FromSeconds(2));
        var admission = budget.AdmitAsync(default);
        Assert.False(admission.IsCompleted);
        release.SetResult();
        await admission.WaitAsync(TimeSpan.FromSeconds(6));
        Assert.Equal(2, writes.Count);
        Assert.Equal(writes[0], writes[1]);
        Assert.Equal(.25m, (decimal)budget.Status()["spentUsd"]!);
        Assert.Equal(created, PlatformBudget.Period(created, created.AddDays(7).AddTicks(-1)));
        Assert.Equal(created.AddDays(14), PlatformBudget.Period(created, created.AddDays(14)));
    }
}
