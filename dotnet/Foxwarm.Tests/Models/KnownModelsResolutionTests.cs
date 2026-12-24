using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class KnownModelsResolutionTests
{
    [Fact]
    public void Image_budgets_follow_the_endpoint_and_independent_model_provider_and_default_overrides()
    {
        var root = ConfigurationYaml.Parse("""
            providers:
              first:
                service: openai
                providerType: openai-ws
                models: [native, { id: other, baseUrl: 'https://relay.example/v1' }]
              google: { service: google, models: [m] }
              relay:
                baseUrl: https://relay.example/v1
                maxRequestImages: 12
                models: [m, { id: small, maxRequestImages: 3, maxRequestImageBytes: 65536 }]
              shortcut: relay/small
            """, "models");
        var catalog = HostModels.Parse(root, new());
        void Check(string name, int bytes, int count)
        {
            var leaf = catalog.Resolve(name);
            Assert.Equal(bytes, leaf.MaxRequestImageBytes);
            Assert.Equal(count, leaf.MaxRequestImages);
        }
        Check("first/native", 128 * 1024 * 1024, 1500);
        Check("first/other", 24 * 1024 * 1024, 600);
        Check("google/m", 12 * 1024 * 1024, 3600);
        Check("relay/m", 24 * 1024 * 1024, 12);
        root["defaults"] = new JsonObject { ["maxRequestImageBytes"] = 99999, ["maxRequestImages"] = 42 };
        catalog = HostModels.Parse(root, new());
        Check("google/m", 99999, 42);
        Check("relay/m", 99999, 12);
        Check("shortcut", 65536, 3);
        var provenance = catalog.Resolve("relay/m").Resolution!.Fields;
        Assert.Equal("provider", provenance["maxRequestImages"].Source);
        Assert.Equal("defaults", provenance["maxRequestImageBytes"].Source);
        root["defaults"]!["maxRequestImages"] = 0;
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(root, new()));
    }

    [Fact]
    public void Idle_selectors_replace_inherited_lists_and_match_current_session_ids()
    {
        var root = ConfigurationYaml.Parse("""
            defaults: { idleCompactMinutes: 55, idleCompactSessions: ["*/main"] }
            providers:
              plain: { models: [m] }
              p:
                idleCompactSessions: ["main/*", "staff/*", "team/Project One"]
                models:
                  - base
                  - { id: off, idleCompactSessions: [] }
                  - { id: all, idleCompactSessions: ["*"] }
                  - { id: repeat, idleCompactSessions: ["main/*", "staff/*", "team/Project One"] }
              alias: p/base
            """, "models");
        var catalog = HostModels.Parse(root, new JsonObject());
        var plain = catalog.Resolve("plain");
        Assert.True(plain.AllowsIdleCompaction("main"));
        Assert.True(plain.AllowsIdleCompaction("team/main"));
        Assert.False(plain.AllowsIdleCompaction("team/domain"));
        Assert.False(plain.AllowsIdleCompaction("team/Main"));
        var leaf = catalog.Resolve("alias");
        Assert.True(leaf.AllowsIdleCompaction("notes"));
        Assert.True(leaf.AllowsIdleCompaction("staff/notes"));
        Assert.True(leaf.AllowsIdleCompaction("team/Project One"));
        Assert.False(leaf.AllowsIdleCompaction("team/main"));
        Assert.False(leaf.AllowsIdleCompaction("staff2/notes"));
        Assert.False(leaf.AllowsIdleCompaction("team/project one"));
        Assert.False(catalog.Resolve("p/off").AllowsIdleCompaction("main"));
        Assert.True(catalog.Resolve("p/all").AllowsIdleCompaction("team/other"));
        Assert.Equal("defaults", plain.Resolution!.Fields["idleCompactSessions"].Source);
        Assert.Equal("provider", leaf.Resolution!.Fields["idleCompactSessions"].Source);
        Assert.Equal("model", catalog.Resolve("p/off").Resolution!.Fields["idleCompactSessions"].Source);
        Assert.Equal(55, SessionWait.Number(leaf.Configuration["idleCompactMinutes"]));

        var preview = ModelEffectivePreview.Build(root, catalog);
        var redundant = Assert.Single(preview["redundant"]!.AsArray());
        Assert.Equal("idleCompactSessions", SessionWait.Text(redundant!["field"]));
        Assert.Equal("repeat", SessionWait.Text(redundant["modelId"]));
        root["defaults"]!.AsObject().Remove("idleCompactSessions");
        var unrestricted = HostModels.Parse(root, new JsonObject()).Resolve("plain");
        Assert.True(unrestricted.AllowsIdleCompaction("team/other"));
        Assert.Equal(
            ModelRoutingFingerprint.Build("session-hash", [plain.Key], [plain], 5, 600000),
            ModelRoutingFingerprint.Build("session-hash", [plain.Key], [unrestricted], 5, 600000)
        );
    }

    [Theory]
    [InlineData("null")]
    [InlineData("\"*\"")]
    [InlineData("[42]")]
    [InlineData("[\"   \"]")]
    [InlineData("[\"a/b/c\"]")]
    [InlineData("[\"*/other\"]")]
    [InlineData("[\"a*/main\"]")]
    [InlineData("[\"a/prefix*\"]")]
    [InlineData("[\"a/b/*\"]")]
    public void Idle_selectors_validate_even_when_overridden(string value)
    {
        var root = ConfigurationYaml.Parse($$"""
            defaults: { idleCompactSessions: {{value}} }
            providers:
              p: { idleCompactSessions: [], models: [m] }
            """, "models");
        Assert.Contains("idleCompactSessions", Assert.Throws<InvalidDataException>(() =>
            HostModels.Parse(root, new JsonObject())).Message);
    }

    [Theory]
    [InlineData("session-hash")]
    [InlineData("failover")]
    public void Virtual_providers_forbid_idle_selectors(string type)
    {
        var root = ConfigurationYaml.Parse($$"""
            providers:
              p: { models: [a, b] }
              r: { providerType: {{type}}, targets: [p/a, p/b], idleCompactSessions: [] }
            """, "models");
        Assert.Contains("idleCompactSessions", Assert.Throws<InvalidDataException>(() =>
            HostModels.Parse(root, new JsonObject())).Message);
    }

    [Fact]
    public void Field_by_field_precedence_and_provenance_cover_every_scope()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var app = JsonNode
            .Parse(
                """
                {
                  "llm": {
                    "contextLimit": 150000,
                    "maxOutput": 24000
                  }
                }
                """
            )!
            .AsObject();
        var root = JsonNode
            .Parse(
                """
                {
                  "defaults": {
                    "maxOutput": 48000
                  },
                  "providers": {
                    "alpha": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "imageInput": false,
                      "models": [
                        {
                          "id": "synth-pro",
                          "effort": { "default": "medium" }
                        }
                      ]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, app, table);
        var leaf = catalog.Resolve("alpha/synth-pro");
        var fields = leaf.Resolution!.Fields;

        // app llm wins over built-in contextLimit (272K)
        Assert.Equal(150000, leaf.ContextLimit);
        Assert.Equal("app", fields["contextLimit"].Source);
        Assert.Equal(272000, fields["contextLimit"].BuiltinValue!.GetValue<double>());

        // defaults wins over app llm and built-in maxOutput
        Assert.Equal(48000, leaf.MaxOutput);
        Assert.Equal("defaults", fields["maxOutput"].Source);

        // provider wins over built-in imageInput
        Assert.False(leaf.ImageInput);
        Assert.Equal("provider", fields["imageInput"].Source);
        Assert.True(fields["imageInput"].BuiltinValue!.GetValue<bool>());

        // model wins on effort.default while built-in supplies effort.allowed
        Assert.Equal("medium", leaf.DefaultEffort);
        Assert.Equal("model", fields["effort.default"].Source);
        Assert.Equal(["low", "medium", "high", "xhigh", "max"], leaf.AllowedEfforts);
        Assert.Equal("builtin", fields["effort.allowed"].Source);

        // official alpha-svc supports both audioInput and perMessageEffort
        Assert.True(leaf.AudioInput);
        Assert.Equal("builtin", fields["audioInput"].Source);
        Assert.True(leaf.Configuration[MessageEffort.Option]!.GetValue<bool>());
        Assert.Equal("builtin", fields[MessageEffort.Option].Source);
        Assert.Empty(leaf.Resolution.Suggestions);
    }

    [Fact]
    public void Root_defaults_win_over_builtin_values_and_are_flagged_as_shadowing()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "defaults": {
                    "contextLimit": 200000,
                    "maxOutput": 32768
                  },
                  "providers": {
                    "alpha": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "models": ["synth-pro"]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);
        var leaf = catalog.Resolve("alpha/synth-pro");
        Assert.Equal(200000, leaf.ContextLimit);
        Assert.Equal(32768, leaf.MaxOutput);
        Assert.Equal("defaults", leaf.Resolution!.Fields["contextLimit"].Source);
        Assert.Equal("defaults", leaf.Resolution.Fields["maxOutput"].Source);

        var preview = ModelEffectivePreview.Build(root, catalog, table);
        var shadowing = preview["defaultsShadowing"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
        Assert.Contains("contextLimit", shadowing);
        Assert.Contains("maxOutput", shadowing);
    }

    [Fact]
    public void Endpoint_guard_gates_perMessageEffort_and_audioInput_on_relays_and_emits_suggestions()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "official-by-url": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://api.alpha.example/v1",
                      "apiKey": "k",
                      "models": ["synth-pro"]
                    },
                    "relay": {
                      "providerType": "openai-ws",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "models": ["synth-pro"]
                    },
                    "completions-official": {
                      "service": "alpha-svc",
                      "providerType": "openai-completions",
                      "apiKey": "k",
                      "models": ["synth-pro"]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);

        // Matched official host via baseUrl enables both features without suggestions.
        var official = catalog.Resolve("official-by-url/synth-pro");
        Assert.True(official.AudioInput);
        Assert.True(official.Configuration[MessageEffort.Option]!.GetValue<bool>());
        Assert.Empty(official.Resolution!.Suggestions);

        // Relay leaves both off and emits one-click suggestions for both.
        var relay = catalog.Resolve("relay/synth-pro");
        Assert.False(relay.AudioInput);
        Assert.False(relay.Configuration[MessageEffort.Option]!.GetValue<bool>());
        Assert.Equal("standard", relay.Resolution!.Fields["audioInput"].Source);
        Assert.Equal("standard", relay.Resolution.Fields[MessageEffort.Option].Source);
        var suggestedFields = relay.Resolution.Suggestions.Select(s => s.Field).Order().ToArray();
        Assert.Equal(["audioInput", MessageEffort.Option], suggestedFields);

        // openai-completions on official host neither enables nor suggests protocol-unsupported features.
        var completions = catalog.Resolve("completions-official/synth-pro");
        Assert.False(completions.AudioInput);
        Assert.False(completions.Configuration[MessageEffort.Option]!.GetValue<bool>());
        Assert.Empty(completions.Resolution!.Suggestions);
    }

    [Fact]
    public void Effort_consistency_guard_keeps_generic_levels_when_default_conflicts_with_builtin_allowed()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "alpha": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "effort": { "default": "none" },
                      "models": ["synth-pro"]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);
        var leaf = catalog.Resolve("alpha/synth-pro");
        Assert.Equal("none", leaf.DefaultEffort);
        Assert.Equal(HostModels.Efforts, leaf.AllowedEfforts);
        Assert.Equal("standard", leaf.Resolution!.Fields["effort.allowed"].Source);
        Assert.Equal("provider", leaf.Resolution.Fields["effort.default"].Source);
        Assert.Contains(leaf.Resolution.Warnings, w => w.Contains("effort.default", StringComparison.Ordinal));

        // Explicit user allowed still rejects incompatible default.
        var contradictory = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "alpha": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "effort": { "allowed": ["low", "high"], "default": "low" },
                      "models": [
                        { "id": "synth-pro", "effort": { "default": "none" } }
                      ]
                    }
                  }
                }
                """
            )!
            .AsObject();
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(contradictory, new JsonObject(), table));
    }

    [Fact]
    public void Unchanged_old_config_resolves_identically_to_legacy_semantics_including_non_high_builtin_defaults()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "default": "legacy/synth-pro",
                  "defaults": {
                    "contextLimit": 200000,
                    "maxOutput": 32768
                  },
                  "providers": {
                    "legacy": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://api.alpha.example/v1",
                      "apiKey": "k",
                      "models": [
                        {
                          "id": "synth-pro",
                          "imageInput": true,
                          "audioInput": false,
                          "perMessageEffort": false,
                          "effort": {
                            "allowed": ["none", "low", "medium", "high", "xhigh", "max"],
                            "default": "high"
                          },
                          "pricing": { "input": 10, "cached": 1, "output": 50 }
                        },
                        {
                          "id": "synth-text"
                        },
                        {
                          "id": "synth-toggle",
                          "effort": { "allowed": ["low", "high"] }
                        }
                      ]
                    },
                    "legacy-prov-effort": {
                      "providerType": "openai-completions",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "effort": { "allowed": ["low", "high"] },
                      "historyReasoningField": "invalid-when-masked",
                      "models": [
                        { "id": "unknown-foo", "historyReasoningField": "reasoning_content" },
                        { "id": "synth-xhigh", "historyReasoningField": "reasoning" }
                      ]
                    },
                    "legacy-null-reasoning": {
                      "providerType": "openai-completions",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "historyReasoningField": null,
                      "models": [
                        { "id": "unknown-bar", "historyReasoningField": null }
                      ]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);

        // Explicit legacy model resolves identically to historical semantics.
        var explicitLeaf = catalog.Resolve("legacy/synth-pro");
        Assert.Equal(200000, explicitLeaf.ContextLimit);
        Assert.Equal(32768, explicitLeaf.MaxOutput);
        Assert.True(explicitLeaf.ImageInput);
        Assert.False(explicitLeaf.AudioInput);
        Assert.Equal(HostModels.Efforts, explicitLeaf.AllowedEfforts);
        Assert.Equal("high", explicitLeaf.DefaultEffort);
        Assert.False(explicitLeaf.Configuration[MessageEffort.Option]!.GetValue<bool>());
        Assert.Equal(10, explicitLeaf.Configuration["pricing"]!["input"]!.GetValue<double>());

        // Unset fields on synth-text gain built-in values while defaults.contextLimit/maxOutput win.
        var sparseLeaf = catalog.Resolve("legacy/synth-text");
        Assert.Equal(200000, sparseLeaf.ContextLimit);
        Assert.Equal(32768, sparseLeaf.MaxOutput);
        Assert.False(sparseLeaf.ImageInput);
        Assert.Equal(["none", "low", "high", "max"], sparseLeaf.AllowedEfforts);
        Assert.NotNull(sparseLeaf.Configuration["pricing"]);

        // Model with built-in default "none" and user effort.allowed: [low, high] keeps loading
        // with the historical "high" default instead of failing.
        var toggleLeaf = catalog.Resolve("legacy/synth-toggle");
        Assert.Equal(["low", "high"], toggleLeaf.AllowedEfforts);
        Assert.Equal("high", toggleLeaf.DefaultEffort);
        Assert.Equal("standard", toggleLeaf.Resolution!.Fields["effort.default"].Source);

        // Provider effort.allowed: [low, high] with model whose built-in default is "xhigh", plus
        // masked provider historyReasoningField overridden by every model, keeps loading.
        var xhighLeaf = catalog.Resolve("legacy-prov-effort/synth-xhigh");
        Assert.Equal(["low", "high"], xhighLeaf.AllowedEfforts);
        Assert.Equal("high", xhighLeaf.DefaultEffort);
        Assert.Equal("reasoning", xhighLeaf.Configuration["historyReasoningField"]!.GetValue<string>());

        // Explicit null historyReasoningField falls through to standard default.
        var nullReasonLeaf = catalog.Resolve("legacy-null-reasoning/unknown-bar");
        Assert.Equal(
            "reasoning_content",
            nullReasonLeaf.Configuration["historyReasoningField"]!.GetValue<string>()
        );

        // Explicit user contradiction (allowed without high and without built-in default) still fails.
        var invalidAllowed = JsonNode
            .Parse(
                """{"providers":{"p":{"service":"alpha-svc","models":[{"id":"synth-xhigh","effort":{"allowed":["low","medium"]}}]}}}"""
            )!
            .AsObject();
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(invalidAllowed, new JsonObject(), table));
    }

    [Fact]
    public void Service_shorthand_resolves_defaults_allows_supported_protocol_and_rejects_invalid_combinations()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var valid = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "a": { "service": "alpha-svc", "apiKey": "k", "models": ["synth-pro"] },
                    "a-ws": { "service": "alpha-svc", "providerType": "openai-ws", "apiKey": "k", "models": ["synth-pro"] },
                    "b": { "service": "beta-svc", "apiKey": "k", "models": ["synth-claude-5-5"] },
                    "g-ant": { "service": "gamma-svc", "providerType": "anthropic", "apiKey": "k", "models": ["synth-text"] }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(valid, new JsonObject(), table);
        Assert.Equal("openai-responses", catalog.Resolve("a/synth-pro").ProviderType);
        Assert.Equal("https://api.alpha.example/v1", catalog.Resolve("a/synth-pro").BaseUrl);
        Assert.Equal("openai-ws", catalog.Resolve("a-ws/synth-pro").ProviderType);
        Assert.Equal("https://api.alpha.example/v1", catalog.Resolve("a-ws/synth-pro").BaseUrl);
        Assert.Equal("anthropic", catalog.Resolve("b/synth-claude-5-5").ProviderType);
        Assert.Equal("https://api.beta.example", catalog.Resolve("b/synth-claude-5-5").BaseUrl);
        Assert.Equal("anthropic", catalog.Resolve("g-ant/synth-text").ProviderType);
        Assert.Equal("https://api.gamma.example/anthropic", catalog.Resolve("g-ant/synth-text").BaseUrl);

        // Shipped DeepSeek on anthropic protocol resolves to the documented /anthropic base URL.
        var dsRoot = JsonNode
            .Parse(
                """{"providers":{"ds":{"service":"deepseek","providerType":"anthropic","apiKey":"k","models":["custom"]}}}"""
            )!
            .AsObject();
        var dsCatalog = HostModels.Parse(dsRoot, new JsonObject());
        Assert.Equal("https://api.deepseek.com/anthropic", dsCatalog.Resolve("ds/custom").BaseUrl);

        // Rejects service + baseUrl
        var withUrl = JsonNode.Parse("""{"providers":{"a":{"service":"alpha-svc","baseUrl":"https://other.example/v1","models":["m"]}}}""")!.AsObject();
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(withUrl, new JsonObject(), table));

        // Rejects unsupported protocol for service
        var badProto = JsonNode.Parse("""{"providers":{"b":{"service":"beta-svc","providerType":"openai-ws","models":["m"]}}}""")!.AsObject();
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(badProto, new JsonObject(), table));

        // Rejects unknown service
        var unknownSvc = JsonNode.Parse("""{"providers":{"a":{"service":"nope","models":["m"]}}}""")!.AsObject();
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(unknownSvc, new JsonObject(), table));

        // Rejects service on virtual provider and on model object
        var onVirtual = JsonNode.Parse("""{"providers":{"a":{"service":"alpha-svc","models":["m","n"]},"v":{"providerType":"failover","service":"alpha-svc","targets":["a/m","a/n"]}}}""")!.AsObject();
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(onVirtual, new JsonObject(), table));

        var onModel = JsonNode.Parse("""{"providers":{"a":{"providerType":"openai-responses","baseUrl":"https://x.example/v1","models":[{"id":"m","service":"alpha-svc"}]}}}""")!.AsObject();
        Assert.Throws<InvalidDataException>(() => HostModels.Parse(onModel, new JsonObject(), table));
    }

    [Fact]
    public void ListPrices_and_long_context_pricing_settle_usage_and_do_not_change_routing_fingerprint()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "full": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "models": ["synth-pro"]
                    },
                    "discounted": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "listPrices": { "scale": 0.5 },
                      "models": ["synth-pro"]
                    },
                    "flat": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "listPrices": { "longContext": false },
                      "models": ["synth-pro"]
                    },
                    "unpriced": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "listPrices": false,
                      "models": [
                        "synth-pro",
                        { "id": "custom-price", "knownAs": "synth-pro", "pricing": { "input": 10, "cached": 1, "output": 50 } }
                      ]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);

        static double? SettleCost(ConcreteHostModel leaf, int cached, int input, int output)
        {
            var result = new ChatResult(
                null,
                new JsonObject
                {
                    ["cachedTokens"] = cached,
                    ["inputTokens"] = input,
                    ["outputTokens"] = output,
                }
            );
            var settled = ModelUsageCost.Complete(leaf, result);
            return settled?["cost"]?.GetValue<double>();
        }

        var full = catalog.Resolve("full/synth-pro");
        // At exactly 272000 total input (200k cached + 72k uncached): standard rate ($8 / $0.4 / $40).
        Assert.Equal(
            (200_000 * 0.4 + 72_000 * 8 + 10_000 * 40) / 1_000_000,
            SettleCost(full, 200_000, 72_000, 10_000)!.Value,
            10
        );
        // Above 272000 total input (200k cached + 72001 uncached = 272001): longContext rate ($16 / $0.8 / $60).
        Assert.Equal(
            (200_000 * 0.8 + 72_001 * 16 + 10_000 * 60) / 1_000_000,
            SettleCost(full, 200_000, 72_001, 10_000)!.Value,
            10
        );

        // Discounted relay (0.5x) scales both tiers while keeping threshold 272000.
        var discounted = catalog.Resolve("discounted/synth-pro");
        Assert.Equal(
            (200_000 * 0.4 + 72_001 * 8 + 10_000 * 30) / 1_000_000,
            SettleCost(discounted, 200_000, 72_001, 10_000)!.Value,
            10
        );

        // Flat relay disables longContext tier.
        var flat = catalog.Resolve("flat/synth-pro");
        Assert.Equal(
            (200_000 * 0.4 + 72_001 * 8 + 10_000 * 40) / 1_000_000,
            SettleCost(flat, 200_000, 72_001, 10_000)!.Value,
            10
        );

        // listPrices: false disables built-in pricing, while explicit per-model pricing still wins.
        Assert.Null(SettleCost(catalog.Resolve("unpriced/synth-pro"), 1000, 1000, 1000));
        var custom = catalog.Resolve("unpriced/custom-price");
        Assert.Equal(
            (200_000 * 1d + 100_000 * 10d + 10_000 * 50d) / 1_000_000d,
            SettleCost(custom, 200_000, 100_000, 10_000)!.Value,
            10
        );

        // Pricing / listPrices changes do not alter routing fingerprints.
        var fpFull = ModelRoutingFingerprint.Build("failover", ["t"], [full], 5, 600000);
        var fpDiscounted = ModelRoutingFingerprint.Build("failover", ["t"], [discounted], 5, 600000);
        var fpUnpriced = ModelRoutingFingerprint.Build("failover", ["t"], [catalog.Resolve("unpriced/synth-pro")], 5, 600000);
        Assert.Equal(fpFull, fpDiscounted);
        Assert.Equal(fpFull, fpUnpriced);
    }

    [Fact]
    public void Builtin_historyReasoningField_applies_only_to_completions_and_changes_fingerprint()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "gamma": { "service": "gamma-svc", "apiKey": "k", "models": ["synth-text"] },
                    "alpha": { "service": "alpha-svc", "apiKey": "k", "models": ["synth-text"] }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);

        var compLeaf = catalog.Resolve("gamma/synth-text");
        Assert.Equal("reasoning", compLeaf.Configuration["historyReasoningField"]!.GetValue<string>());
        Assert.Equal("builtin", compLeaf.Resolution!.Fields["historyReasoningField"].Source);

        // On openai-responses, built-in historyReasoningField is ignored cleanly without error.
        var respLeaf = catalog.Resolve("alpha/synth-text");
        Assert.Null(respLeaf.Configuration["historyReasoningField"]);
    }

    [Fact]
    public void Redundant_suggestions_are_batch_safe_handle_lone_allowed_and_defaultsShadowing_is_exact()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "defaults": {
                    "audioInput": false,
                    "contextLimit": 200000
                  },
                  "providers": {
                    "effort-mix": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "effort": { "allowed": ["low", "medium", "high", "xhigh", "max"], "default": "high" },
                      "models": [
                        "synth-pro",
                        { "id": "custom-model", "effort": { "default": "medium" } }
                      ]
                    },
                    "lone-allowed": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "models": [
                        { "id": "synth-pro", "effort": { "allowed": ["low", "medium", "high", "xhigh", "max"] } },
                        { "id": "synth-claude-5-5", "effort": { "allowed": ["low", "medium", "high", "xhigh", "max"], "default": "medium" } }
                      ]
                    },
                    "batch-ctx": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "contextLimit": 272000,
                      "models": [
                        "synth-pro",
                        { "id": "unknown-model", "contextLimit": 272000 }
                      ]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);
        var preview = ModelEffectivePreview.Build(root, catalog, table);
        var redundant = preview["redundant"]!.AsArray().Select(n => n!.AsObject()).ToArray();

        // 1. effort-mix: removing provider.effort or provider.effort.allowed would widen custom-model's
        // allowed efforts, so neither is marked redundant (provider.effort.default = high IS safely removable).
        Assert.DoesNotContain(
            redundant,
            r =>
                r["providerKey"]!.GetValue<string>() == "effort-mix"
                && r["scope"]!.GetValue<string>() == "provider"
                && r["field"]!.GetValue<string>() is "effort" or "effort.allowed"
        );

        // 2. lone-allowed: lone effort.allowed matching built-in IS reported as redundant; partial effort
        // reports only effort.allowed and keeps effort.default.
        Assert.Contains(
            redundant,
            r => r["providerKey"]!.GetValue<string>() == "lone-allowed" && r["modelId"]?.GetValue<string>() == "synth-pro" && r["field"]!.GetValue<string>() == "effort"
        );
        Assert.Contains(
            redundant,
            r => r["providerKey"]!.GetValue<string>() == "lone-allowed" && r["modelId"]?.GetValue<string>() == "synth-claude-5-5" && r["field"]!.GetValue<string>() == "effort.allowed"
        );
        Assert.DoesNotContain(
            redundant,
            r => r["providerKey"]!.GetValue<string>() == "lone-allowed" && r["modelId"]?.GetValue<string>() == "synth-claude-5-5" && r["field"]!.GetValue<string>() == "effort.default"
        );

        // 3. batch-ctx: unknown-model.contextLimit is redundant, but provider.contextLimit MUST NOT
        // also be suggested because removing both would drop unknown-model to 200000.
        Assert.Contains(
            redundant,
            r => r["providerKey"]!.GetValue<string>() == "batch-ctx" && r["modelId"]?.GetValue<string>() == "unknown-model" && r["field"]!.GetValue<string>() == "contextLimit"
        );
        Assert.DoesNotContain(
            redundant,
            r => r["providerKey"]!.GetValue<string>() == "batch-ctx" && r["scope"]!.GetValue<string>() == "provider" && r["field"]!.GetValue<string>() == "contextLimit"
        );

        // 4. defaultsShadowing: both contextLimit and audioInput actually shadow built-ins on alpha-svc/synth-pro.
        var shadowing = preview["defaultsShadowing"]!.AsArray().Select(n => n!.GetValue<string>()).ToArray();
        Assert.Contains("contextLimit", shadowing);
        Assert.Contains("audioInput", shadowing);

        // On a provider whose models have no built-in audioInput: true (or on a relay where audioInput
        // is endpoint-gated), defaults.audioInput must NOT be reported in defaultsShadowing.
        var noAudioShadowRoot = JsonNode
            .Parse(
                """
                {
                  "defaults": { "audioInput": false },
                  "providers": {
                    "relay": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://relay.example/v1",
                      "apiKey": "k",
                      "models": ["synth-pro"]
                    },
                    "beta": {
                      "service": "beta-svc",
                      "apiKey": "k",
                      "models": ["synth-claude-5-5"]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var noAudioShadowCatalog = HostModels.Parse(noAudioShadowRoot, new JsonObject(), table);
        var noAudioShadowPreview = ModelEffectivePreview.Build(
            noAudioShadowRoot,
            noAudioShadowCatalog,
            table
        );
        Assert.Empty(noAudioShadowPreview["defaultsShadowing"]!.AsArray());

        // Base-rate pricing match where built-in adds longContext MUST stay out of batch `redundant`
        // and be emitted separately in `pricingNotes`.
        var basePriceRoot = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "alpha": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "models": [
                        {
                          "id": "synth-pro",
                          "pricing": { "input": 8, "cached": 0.4, "output": 40 }
                        }
                      ]
                    },
                    "nonstd-port": {
                      "providerType": "openai-responses",
                      "baseUrl": "https://api.alpha.example:8443/v1",
                      "models": ["synth-pro"]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var basePriceCatalog = HostModels.Parse(basePriceRoot, new JsonObject(), table);
        var basePricePreview = ModelEffectivePreview.Build(basePriceRoot, basePriceCatalog, table);
        Assert.DoesNotContain(
            basePricePreview["redundant"]!.AsArray().Select(n => n!.AsObject()),
            r => r["field"]!.GetValue<string>() == "pricing"
        );
        var pricingNotes = basePricePreview["pricingNotes"]!.AsArray().Select(n => n!.AsObject()).ToArray();
        Assert.Single(pricingNotes);
        Assert.Equal("pricing", pricingNotes[0]["field"]!.GetValue<string>());
        Assert.Contains("long-context", pricingNotes[0]["note"]!.GetValue<string>(), StringComparison.OrdinalIgnoreCase);
        // Official domain on non-standard port reports requiresKey: true (same as ModelApiKeys.RequiresKey).
        Assert.True(basePricePreview["providers"]!["nonstd-port"]!["requiresKey"]!.GetValue<bool>());
    }

    [Fact]
    public void Effective_preview_with_80_models_and_overrides_completes_quickly()
    {
        var table = KnownModelsTests.CreateSyntheticTable();
        var providers = new JsonObject();
        for (var p = 0; p < 8; p++)
        {
            var models = new JsonArray();
            for (var m = 0; m < 10; m++)
            {
                models.Add(
                    new JsonObject
                    {
                        ["id"] = $"m-{p}-{m}",
                        ["knownAs"] = "synth-pro",
                        ["contextLimit"] = 272000,
                        ["maxOutput"] = 128000,
                        ["imageInput"] = true,
                        ["effort"] = new JsonObject
                        {
                            ["allowed"] = new JsonArray("low", "medium", "high", "xhigh", "max"),
                            ["default"] = "high",
                        },
                    }
                );
            }
            providers[$"p{p}"] = new JsonObject
            {
                ["service"] = "alpha-svc",
                ["apiKey"] = "k",
                ["models"] = models,
            };
        }
        var root = new JsonObject { ["providers"] = providers };
        var catalog = HostModels.Parse(root, new JsonObject(), table);

        // Warmup once, then measure 80-model preview with redundant calculation enabled.
        _ = ModelEffectivePreview.Build(root, catalog, table);
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var preview = ModelEffectivePreview.Build(root, catalog, table);
        sw.Stop();
        Assert.Equal(80, preview["models"]!.AsArray().Count);
        Assert.True(preview["redundant"]!.AsArray().Count >= 80);
        Assert.True(sw.ElapsedMilliseconds < 500, $"Expected <500ms for 80 models, got {sw.ElapsedMilliseconds}ms");
    }

    [Fact]
    public void Compact_prewarm_resolves_model_provider_off_and_marks_redundant_overrides()
    {
        var root = ConfigurationYaml.Parse("""
            providers:
              p:
                compactPrewarm: busy
                models:
                  - default
                  - { id: set, compactPrewarm: always }
                  - { id: off, compactPrewarm: off }
                  - { id: duplicate, compactPrewarm: busy }
              q: { models: [n] }
            """, "models");
        var catalog = HostModels.Parse(root, new JsonObject());

        var inherited = catalog.Resolve("p/default");
        Assert.Equal("busy", inherited.CompactPrewarm);
        Assert.Equal("busy", SessionWait.Text(inherited.Configuration["compactPrewarm"]));
        Assert.Equal("provider", inherited.Resolution!.Fields["compactPrewarm"].Source);

        var overridden = catalog.Resolve("p/set");
        Assert.Equal("always", overridden.CompactPrewarm);
        Assert.Equal("model", overridden.Resolution!.Fields["compactPrewarm"].Source);

        var explicitOff = catalog.Resolve("p/off");
        Assert.Equal("off", explicitOff.CompactPrewarm);
        Assert.Equal("model", explicitOff.Resolution!.Fields["compactPrewarm"].Source);

        var standard = catalog.Resolve("q/n");
        Assert.Equal("off", standard.CompactPrewarm);
        Assert.Equal("standard", standard.Resolution!.Fields["compactPrewarm"].Source);

        var preview = ModelEffectivePreview.Build(root, catalog);
        Assert.Contains(
            preview["redundant"]!.AsArray().Select(row => row!.AsObject()),
            row =>
                SessionWait.Text(row["field"]) == "compactPrewarm"
                && SessionWait.Text(row["scope"]) == "model"
                && SessionWait.Text(row["modelId"]) == "duplicate"
        );

        var changed = (JsonObject)root.DeepClone();
        changed["providers"]!["p"]!["compactPrewarm"] = "always";
        var other = HostModels.Parse(changed, new JsonObject()).Resolve("p/default");
        string Fingerprint(ConcreteHostModel leaf) =>
            ModelRoutingFingerprint.Build("session-hash", [leaf.Key], [leaf], 5, 600000);
        Assert.NotEqual(Fingerprint(inherited), Fingerprint(other));
    }

    [Theory]
    [InlineData("defaults: { compactPrewarm: busy }\nproviders: { p: { models: [m] } }")]
    [InlineData("providers: { p: { compactPrewarm: true, models: [{id: m, compactPrewarm: busy}] } }")]
    [InlineData("providers: { p: { models: [{id: m, compactPrewarm: sometimes}] } }")]
    [InlineData("providers: { p: { models: [m] }, r: {providerType: session-hash, targets: [p/m], compactPrewarm: busy} }")]
    public void Compact_prewarm_rejects_invalid_scopes_and_values(string yaml)
    {
        var root = ConfigurationYaml.Parse(yaml, "models");
        var error = Assert.Throws<InvalidDataException>(() => HostModels.Parse(root, new JsonObject()));
        Assert.Contains("compactPrewarm", error.Message);
    }
}
