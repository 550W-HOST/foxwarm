using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class KnownModelsTests
{
    internal static KnownModels CreateSyntheticTable()
    {
        var generated = JsonNode
            .Parse(
                """
                {
                  "version": 1,
                  "asOf": "2026-12-15",
                  "models": [
                    {
                      "id": "synth-pro",
                      "service": "alpha-svc",
                      "name": "Synth Pro",
                      "family": "synth-pro",
                      "released": "2026-12-01",
                      "window": 922000,
                      "outputLimit": 128000,
                      "settings": {
                        "contextLimit": 272000,
                        "maxOutput": 128000,
                        "imageInput": true,
                        "audioInput": true,
                        "effort": {
                          "allowed": ["low", "medium", "high", "xhigh", "max"],
                          "default": "high"
                        },
                        "pricing": {
                          "input": 8,
                          "cached": 0.4,
                          "output": 40,
                          "longContext": {
                            "above": 272000,
                            "input": 16,
                            "cached": 0.8,
                            "output": 60
                          }
                        }
                      }
                    },
                    {
                      "id": "synth-claude-5-5",
                      "service": "beta-svc",
                      "name": "Synth Claude 5.5",
                      "family": "synth-claude",
                      "released": "2026-10-01",
                      "window": 1000000,
                      "outputLimit": 128000,
                      "settings": {
                        "contextLimit": 400000,
                        "maxOutput": 128000,
                        "imageInput": true,
                        "effort": {
                          "allowed": ["low", "medium", "high", "xhigh", "max"],
                          "default": "high"
                        },
                        "pricing": {
                          "input": 4,
                          "cached": 0.2,
                          "output": 20
                        }
                      }
                    },
                    {
                      "id": "synth-text",
                      "service": "gamma-svc",
                      "name": "Synth Text",
                      "released": "2026-09-01",
                      "window": 1048576,
                      "outputLimit": 65536,
                      "settings": {
                        "contextLimit": 400000,
                        "maxOutput": 65536,
                        "imageInput": false,
                        "effort": {
                          "allowed": ["none", "low", "high", "max"],
                          "default": "high"
                        },
                        "pricing": {
                          "input": 0.5,
                          "cached": 0.05,
                          "output": 2
                        },
                        "historyReasoningField": "reasoning"
                      }
                    },
                    {
                      "id": "synth-5-pro",
                      "service": "alpha-svc",
                      "name": "Synth 5 Pro",
                      "family": "synth-pro",
                      "released": "2026-06-15",
                      "window": 512000,
                      "outputLimit": 64000,
                      "settings": {
                        "contextLimit": 200000,
                        "maxOutput": 64000,
                        "imageInput": true,
                        "effort": {
                          "allowed": ["none", "low", "medium", "high", "xhigh", "max"],
                          "default": "high"
                        }
                      }
                    },
                    {
                      "id": "synth-xhigh",
                      "service": "gamma-svc",
                      "name": "Synth XHigh",
                      "released": "2026-08-20",
                      "window": 1000000,
                      "outputLimit": 128000,
                      "settings": {
                        "contextLimit": 400000,
                        "maxOutput": 128000,
                        "imageInput": true,
                        "effort": {
                          "allowed": ["none", "low", "medium", "xhigh"],
                          "default": "xhigh"
                        }
                      }
                    },
                    {
                      "id": "synth-toggle",
                      "service": "gamma-svc",
                      "name": "Synth Toggle",
                      "released": "2026-07-01",
                      "window": 1000000,
                      "outputLimit": 128000,
                      "settings": {
                        "contextLimit": 256000,
                        "maxOutput": 128000,
                        "imageInput": true,
                        "effort": {
                          "allowed": ["none"],
                          "default": "none"
                        }
                      }
                    }
                  ]
                }
                """
            )!
            .AsObject();
        var overlay = JsonNode
            .Parse(
                """
                {
                  "version": 1,
                  "services": {
                    "alpha-svc": {
                      "name": "Alpha",
                      "group": "popular",
                      "baseUrl": "https://api.alpha.example/v1",
                      "providerType": "openai-responses",
                      "protocols": ["openai-responses", "openai-ws", "openai-completions"],
                      "requiresKey": true,
                      "keyPrefix": ["ak-"],
                      "listModels": true,
                      "supports": ["perMessageEffort", "audioInput"]
                    },
                    "beta-svc": {
                      "name": "Beta",
                      "group": "popular",
                      "baseUrl": "https://api.beta.example",
                      "providerType": "anthropic",
                      "protocols": ["anthropic"],
                      "requiresKey": true,
                      "keyPrefix": ["bk-"],
                      "listModels": true,
                      "supports": ["perMessageEffort"]
                    },
                    "gamma-svc": {
                      "name": "Gamma",
                      "group": "more",
                      "baseUrl": "https://api.gamma.example/v1",
                      "protocolBaseUrls": {
                        "anthropic": "https://api.gamma.example/anthropic"
                      },
                      "extraHosts": ["cn.gamma.example"],
                      "providerType": "openai-completions",
                      "protocols": ["openai-completions", "anthropic"],
                      "requiresKey": true,
                      "listModels": true,
                      "supports": []
                    },
                    "local-a": {
                      "name": "Local A",
                      "group": "local",
                      "baseUrl": "http://localhost:11434/v1",
                      "providerType": "openai-completions",
                      "protocols": ["openai-completions"],
                      "requiresKey": false,
                      "listModels": true,
                      "supports": []
                    },
                    "local-b": {
                      "name": "Local B",
                      "group": "local",
                      "baseUrl": "http://localhost:1234/v1",
                      "providerType": "openai-completions",
                      "protocols": ["openai-completions"],
                      "requiresKey": false,
                      "listModels": true,
                      "supports": []
                    }
                  },
                  "families": [
                    {
                      "id": "synth-pro",
                      "name": "Synth Pro",
                      "match": "^synth-(([6-9]|[1-9]\\d+)-)?pro$",
                      "recommendedProtocol": "openai-responses",
                      "settings": {
                        "imageInput": true,
                        "effort": {
                          "allowed": ["low", "medium", "high", "xhigh", "max"],
                          "default": "high"
                        },
                        "perMessageEffort": true
                      }
                    },
                    {
                      "id": "synth-claude",
                      "name": "Synth Claude",
                      "match": "^synth-claude-\\d+([-\\.]\\d+)?$",
                      "recommendedProtocol": "anthropic",
                      "settings": {
                        "imageInput": true,
                        "effort": {
                          "allowed": ["low", "medium", "high", "xhigh", "max"],
                          "default": "high"
                        },
                        "perMessageEffort": true
                      }
                    }
                  ],
                  "recommended": {
                    "alpha-svc": ["synth-pro"],
                    "beta-svc": ["synth-claude-5-5"],
                    "gamma-svc": ["synth-text"]
                  },
                  "aliases": {
                    "synth-claude-5-5": ["synth-claude-5.5"]
                  },
                  "modelOverrides": {}
                }
                """
            )!
            .AsObject();
        return KnownModels.Load(generated, overlay);
    }

    [Fact]
    public void Shipped_table_loads_and_every_row_validates_through_HostModels()
    {
        var table = KnownModels.Default;
        Assert.True(table.Version >= 1);
        Assert.False(string.IsNullOrWhiteSpace(table.AsOf));
        Assert.NotEmpty(table.Services);
        Assert.NotEmpty(table.Models);

        var providers = new JsonObject();
        foreach (var group in table.Models.GroupBy(row => row.Service))
        {
            var service = table.FindService(group.Key);
            Assert.NotNull(service);
            providers[group.Key] = new JsonObject
            {
                ["service"] = group.Key,
                ["apiKey"] = "synthetic-validation-key",
                ["models"] = new JsonArray(
                    group.Select(row => (JsonNode?)JsonValue.Create(row.Id)).ToArray()
                ),
            };
        }
        var catalog = HostModels.Parse(new JsonObject { ["providers"] = providers }, new JsonObject());
        foreach (var row in table.Models)
        {
            var leaf = catalog.Resolve($"{row.Service}/{row.Id}");
            Assert.Equal(row.Name, leaf.DisplayName);
            Assert.Equal("exact", leaf.Resolution?.Match.Step);
            if (row.Settings.ContextLimit is double ctx)
                Assert.Equal(ctx, leaf.ContextLimit);
            if (row.Settings.MaxOutput is double maxOut)
                Assert.Equal(maxOut, leaf.MaxOutput);
        }
    }

    [Fact]
    public void ModelApiKeys_requires_key_follows_shipped_service_rows()
    {
        // ChatGPT shares OpenAI's address, which by itself means the API with a key.
        foreach (var service in KnownModels.Default.Services.Where(service => service.Id != "chatgpt"))
            Assert.Equal(service.RequiresKey, ModelApiKeys.RequiresKey(service.BaseUrl));
        Assert.False(ModelApiKeys.RequiresKey("https://custom-gateway.example/v1"));
        Assert.False(ModelApiKeys.RequiresKey("http://127.0.0.1:8080/v1"));
    }

    [Fact]
    public void Loader_rejects_broken_overlay_references_and_family_pricing()
    {
        var generated = JsonNode
            .Parse(
                """
                {
                  "version": 1,
                  "asOf": "2026-12-15",
                  "models": [
                    { "id": "m1", "service": "s1", "name": "M1", "settings": { "contextLimit": 100000, "maxOutput": 16000 } }
                  ]
                }
                """
            )!
            .AsObject();
        var badRecommended = JsonNode
            .Parse(
                """
                {
                  "services": { "s1": { "name": "S1", "baseUrl": "https://s1.example/v1", "providerType": "openai-responses" } },
                  "recommended": { "s1": ["missing-model"] }
                }
                """
            )!
            .AsObject();
        Assert.Throws<InvalidDataException>(() => KnownModels.Load(generated, badRecommended));

        var badFamilyPricing = JsonNode
            .Parse(
                """
                {
                  "services": { "s1": { "name": "S1", "baseUrl": "https://s1.example/v1", "providerType": "openai-responses" } },
                  "families": [
                    { "id": "f1", "match": "^m\\d+$", "settings": { "pricing": { "input": 1, "cached": 0.1, "output": 2 } } }
                  ]
                }
                """
            )!
            .AsObject();
        Assert.Throws<InvalidDataException>(() => KnownModels.Load(generated, badFamilyPricing));
    }

    [Theory]
    [InlineData("synth-pro", "exact", "synth-pro")]
    [InlineData("SYNTH-PRO", "exact", "synth-pro")]
    [InlineData("synth-claude-5.5", "exact", "synth-claude-5-5")]
    [InlineData("vendor/synth-pro", "normalized", "synth-pro")]
    [InlineData("accounts/org/models/synth-text", "normalized", "synth-text")]
    [InlineData("us.anthropic.synth-claude-5-5", "normalized", "synth-claude-5-5")]
    [InlineData("eu.openai.synth-pro-2026-12-01", "normalized", "synth-pro")]
    [InlineData("[priority] synth-pro", "normalized", "synth-pro")]
    [InlineData("synth-pro (relay)", "normalized", "synth-pro")]
    [InlineData("[tier-1] vendor/synth-pro-20261201 (fast-lane)", "normalized", "synth-pro")]
    [InlineData("synth-text-0901", "normalized", "synth-text")]
    public void Matcher_handles_exact_aliases_and_normalizations(
        string input,
        string expectedStep,
        string expectedModelId
    )
    {
        var table = CreateSyntheticTable();
        var match = table.Match(input);
        Assert.Equal(expectedStep, match.Step);
        Assert.Equal(expectedModelId, match.Model?.Id);
    }

    [Theory]
    [InlineData("codex-synth-pro")]
    [InlineData("channel-synth-pro")]
    [InlineData("synth-pro-fast")]
    [InlineData("synth-pro-high")]
    [InlineData("vendor/synth-pro:free")]
    [InlineData("totally-unknown-model")]
    public void Matcher_deliberately_skips_arbitrary_prefixes_and_variant_suffixes(string input)
    {
        var table = CreateSyntheticTable();
        var match = table.Match(input);
        Assert.Equal("none", match.Step);
        Assert.Null(match.Model);
        Assert.Null(match.Family);
    }

    [Fact]
    public void Matcher_honors_knownAs_upstreamModelId_sameModelAs_and_family_in_order()
    {
        var table = CreateSyntheticTable();
        var root = JsonNode
            .Parse(
                """
                {
                  "providers": {
                    "alpha": {
                      "service": "alpha-svc",
                      "apiKey": "k",
                      "models": [
                        { "id": "explicit-override", "knownAs": "synth-text" },
                        { "id": "relay-slot", "upstreamModelId": "[priority] vendor/synth-pro-2026-12-01" },
                        { "id": "compat-child", "sameModelAs": "relay-slot" },
                        { "id": "compat-grandchild", "sameModelAs": "alpha/compat-child" },
                        { "id": "synth-9-pro" },
                        { "id": "unknown-model" }
                      ]
                    }
                  }
                }
                """
            )!
            .AsObject();
        var catalog = HostModels.Parse(root, new JsonObject(), table);

        var knownAsLeaf = catalog.Resolve("alpha/explicit-override");
        Assert.Equal("knownAs", knownAsLeaf.Resolution!.Match.Step);
        Assert.Equal("synth-text", knownAsLeaf.Resolution.Match.Model?.Id);
        Assert.False(knownAsLeaf.ImageInput);

        var relayLeaf = catalog.Resolve("alpha/relay-slot");
        Assert.Equal("normalized", relayLeaf.Resolution!.Match.Step);
        Assert.Equal("synth-pro", relayLeaf.Resolution.Match.Model?.Id);
        Assert.Equal("Synth Pro", relayLeaf.DisplayName);

        var sameLeaf = catalog.Resolve("alpha/compat-child");
        Assert.Equal("sameModelAs", sameLeaf.Resolution!.Match.Step);
        Assert.Equal("synth-pro", sameLeaf.Resolution.Match.Model?.Id);
        Assert.Equal(272000, sameLeaf.ContextLimit);

        var chainLeaf = catalog.Resolve("alpha/compat-grandchild");
        Assert.Equal("sameModelAs", chainLeaf.Resolution!.Match.Step);
        Assert.Equal("synth-pro", chainLeaf.Resolution.Match.Model?.Id);

        var familyLeaf = catalog.Resolve("alpha/synth-9-pro");
        Assert.Equal("family", familyLeaf.Resolution!.Match.Step);
        Assert.Null(familyLeaf.Resolution.Match.Model);
        Assert.Equal("synth-pro", familyLeaf.Resolution.Match.Family?.Id);
        Assert.Null(familyLeaf.DisplayName);
        Assert.Equal(200000, familyLeaf.ContextLimit);
        Assert.Equal(["low", "medium", "high", "xhigh", "max"], familyLeaf.AllowedEfforts);
        Assert.True(familyLeaf.Configuration[MessageEffort.Option]!.GetValue<bool>());
        Assert.Null(familyLeaf.Configuration["pricing"]);

        var unknownLeaf = catalog.Resolve("alpha/unknown-model");
        Assert.Equal("none", unknownLeaf.Resolution!.Match.Step);
        Assert.Null(unknownLeaf.DisplayName);
        Assert.Equal(200000, unknownLeaf.ContextLimit);
        Assert.Equal(32768, unknownLeaf.MaxOutput);
        Assert.Equal(HostModels.Efforts, unknownLeaf.AllowedEfforts);
    }

    [Theory]
    [InlineData("claude-opus-5-6", "claude-opus-5.6")]
    [InlineData("claude-sonnet-5-6", "claude-sonnet-5.6")]
    public void Shipped_claude_5_6_rows_default_to_medium_effort(string id, string dotted)
    {
        var table = KnownModels.Default;
        Assert.Contains(id, table.FindService("anthropic")!.RecommendedModels);
        foreach (var name in new[] { id, dotted })
        {
            var match = table.Match(name);
            Assert.Equal(id, match.Model!.Id);
            Assert.Equal(["low", "medium", "high", "xhigh", "max"], match.Settings!.Effort!.Allowed);
            Assert.Equal("medium", match.Settings.Effort.Default);
            Assert.True(match.Settings.PerMessageEffort);
        }
    }

    [Fact]
    public void Exact_older_model_row_does_not_inherit_perMessageEffort_from_family_metadata()
    {
        var table = CreateSyntheticTable();
        // synth-5-pro carries raw family: "synth-pro", but fails the version-bounded regex >= 6.
        var olderRow = table.FindExact("synth-5-pro");
        Assert.NotNull(olderRow);
        Assert.NotEqual(true, olderRow.Settings.PerMessageEffort);

        var currentRow = table.FindExact("synth-pro");
        Assert.NotNull(currentRow);
        Assert.True(currentRow.Settings.PerMessageEffort);

        // On the shipped table, every exact row with perMessageEffort enabled must match a
        // version-bounded family regex, and older out-of-table / variant models must not match.
        foreach (var row in KnownModels.Default.Models)
            if (row.Settings.PerMessageEffort == true)
                Assert.NotNull(KnownModels.Default.MatchFamily(row.Id));

        foreach (
            var nonMatching in new[]
            {
                "claude-opus-4-6",
                "claude-sonnet-4-5-20250929",
                "gemini-4-neon-fast",
                "gemini-4-neon-high",
                "gemini-3.1-flash-image",
            }
        )
        {
            var match = KnownModels.Default.Match(nonMatching);
            Assert.Equal("none", match.Step);
            Assert.Null(match.Model);
            Assert.Null(match.Family);
        }

        // Anthropic perMessageEffort is explicitly set only on documented supportedModels,
        // never borrowed via family regex for unshipped future Claude IDs.
        foreach (var unshippedClaude in new[] { "claude-opus-6", "claude-sonnet-6", "claude-fable-6" })
        {
            var match = KnownModels.Default.Match(unshippedClaude);
            Assert.Equal("family", match.Step);
            Assert.NotEqual(true, match.Settings?.PerMessageEffort);
        }

        // Older exact rows in shipped table (gpt-5.6-*, claude-sonnet-5, claude-fable-5) keep
        // perMessageEffort off.
        foreach (
            var row in KnownModels.Default.Models.Where(r =>
                r.Id.StartsWith("gpt-5.", StringComparison.Ordinal)
                || r.Id is "claude-sonnet-5" or "claude-fable-5" or "claude-haiku-5-5"
            )
        )
            Assert.NotEqual(true, row.Settings.PerMessageEffort);
    }

    [Theory]
    [InlineData("kimi", "kimi-cn", "https://api.moonshot.cn/v1")]
    [InlineData("qwen", "qwen-cn", "https://dashscope.aliyuncs.com/compatible-mode/v1")]
    [InlineData("minimax", "minimax-cn", "https://api.minimax.cn/anthropic")]
    [InlineData("minimax", "minimax-cn", "https://api.minimaxi.com/anthropic")]
    [InlineData("zhipu", "zai", "https://api.z.ai/api/paas/v4")]
    public void A_service_with_two_sites_has_a_row_per_site_that_shares_its_models(
        string home,
        string site,
        string address
    )
    {
        var table = KnownModels.Default;
        var owner = table.FindService(home)!;
        var other = table.FindService(site)!;
        Assert.Equal(home, other.RegionOf);
        Assert.Null(owner.RegionOf);
        Assert.NotEqual(owner.Region, other.Region);
        Assert.Equal(owner.RecommendedModels, other.RecommendedModels);
        Assert.NotEmpty(other.RecommendedModels);
        // Only the owner takes part in recognizing a key.
        Assert.Empty(other.KeyPrefix);
        Assert.Equal(site, table.MatchServiceByBaseUrl(address)?.Id);
        Assert.True(table.RequiresKeyForBaseUrl(address));

        var model = other.RecommendedModels[0];
        var catalog = HostModels.Parse(
            new JsonObject
            {
                ["providers"] = new JsonObject
                {
                    ["p"] = new JsonObject
                    {
                        ["service"] = site,
                        ["apiKey"] = "synthetic-validation-key",
                        ["models"] = new JsonArray(model),
                    },
                },
            },
            new JsonObject()
        );
        var leaf = catalog.Resolve("p/" + model);
        Assert.Equal(other.BaseUrl, leaf.BaseUrl);
        Assert.Equal("exact", leaf.Resolution?.Match.Step);
    }

    [Fact]
    public void MatchServiceByBaseUrl_distinguishes_ports_on_shared_hosts()
    {
        var table = CreateSyntheticTable();
        Assert.Equal("local-a", table.MatchServiceByBaseUrl("http://localhost:11434/v1")?.Id);
        Assert.Equal("local-b", table.MatchServiceByBaseUrl("http://localhost:1234/v1")?.Id);
        Assert.Null(table.MatchServiceByBaseUrl("http://localhost:8080/v1"));

        // Shipped Ollama vs LM Studio on localhost:
        Assert.Equal("ollama", KnownModels.Default.MatchServiceByBaseUrl("http://localhost:11434/v1")?.Id);
        Assert.Equal("lmstudio", KnownModels.Default.MatchServiceByBaseUrl("http://localhost:1234/v1")?.Id);
        Assert.Null(KnownModels.Default.MatchServiceByBaseUrl("http://localhost:9999/v1"));
    }
}
