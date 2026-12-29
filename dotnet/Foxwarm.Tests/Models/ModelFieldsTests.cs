using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ModelFieldsTests
{
    [Theory]
    [InlineData("contextLimit", "app", true, true)]
    [InlineData("maxOutput", "app", true, true)]
    [InlineData("providerImageOutputFormat", "app", false, true)]
    [InlineData("maxRequestImageBytes", "defaults", false, true)]
    [InlineData("maxRequestImages", "defaults", false, true)]
    [InlineData("imageInput", "defaults", true, true)]
    [InlineData("audioInput", "defaults", true, true)]
    [InlineData("asyncCompact", "provider", false, true)]
    [InlineData("compactPrewarm", "provider", false, true)]
    [InlineData("idleCompactMinutes", "defaults", false, false)]
    [InlineData("idleCompactMinContextPercent", "defaults", false, false)]
    [InlineData("idleCompactSessions", "defaults", false, false)]
    [InlineData("disallowEmptyResponse", "provider", false, true)]
    public void Leaf_settings_keep_their_scope_and_preview_and_routing_policies(
        string name, string scope, bool builtin, bool fingerprint
    )
    {
        var field = ModelFields.All[name];
        Assert.Equal(scope, field.Scope);
        Assert.Equal(builtin, field.Builtin);
        Assert.Equal(fingerprint, field.Fingerprint);
    }

    [Fact]
    public void Leaf_overrides_reach_preview_cleanup_and_routing()
    {
        // Use a relay and an unknown model so every change below differs from the standard.
        var overrides = ConfigurationYaml.Parse("""
            contextLimit: 4000
            maxOutput: 3000
            providerImageOutputFormat: jpeg
            maxRequestImageBytes: 500000
            maxRequestImages: 42
            imageInput: false
            audioInput: true
            asyncCompact: false
            compactPrewarm: busy
            idleCompactMinutes: 10
            idleCompactMinContextPercent: 0.8
            idleCompactSessions: []
            disallowEmptyResponse: true
            """, "settings");
        var root = ConfigurationYaml.Parse("""
            providers:
              p: { baseUrl: 'https://relay.example/v1', models: [{id: custom}] }
              r: { providerType: session-hash, targets: [p/custom] }
            """, "models");
        var provider = root["providers"]!["p"]!.AsObject();
        var model = provider["models"]![0]!.AsObject();
        var route = root["providers"]!["r"]!.AsObject();
        var baseline = HostModels.Parse(root, new());
        string? Fingerprint(HostModels catalog) => SessionWait.Text(catalog.Resolve("r").Configuration["fingerprint"]);

        foreach (var (name, value) in overrides)
        {
            model[name] = value!.DeepClone();
            var catalog = HostModels.Parse(root, new());
            var leaf = catalog.Resolve("p/custom");
            Assert.True(JsonNode.DeepEquals(value, leaf.Configuration[name]), name);
            Assert.Equal("model", leaf.Resolution!.Fields[name].Source);
            Assert.Equal("standard", leaf.Resolution.Fields[name].FallbackSource);
            Assert.Empty(ModelEffectivePreview.Build(root, catalog)["redundant"]!.AsArray());
            Assert.Equal(name.StartsWith("idleCompact", StringComparison.Ordinal), Fingerprint(baseline) == Fingerprint(catalog));

            provider[name] = value.DeepClone();
            var duplicate = HostModels.Parse(root, new());
            var row = Assert.Single(ModelEffectivePreview.Build(root, duplicate)["redundant"]!.AsArray());
            Assert.Equal(name, SessionWait.Text(row!["field"]));
            Assert.Equal("model", SessionWait.Text(row["scope"]));
            provider.Remove(name);
            model.Remove(name);

            route[name] = value.DeepClone();
            Assert.Equal($"Virtual provider forbids {name}.", Assert.Throws<InvalidDataException>(() => HostModels.Parse(root, new())).Message);
            route.Remove(name);
        }
    }

    [Fact]
    public void Every_declared_field_resolves_and_obeys_its_outer_scope()
    {
        foreach (var field in ModelFields.All.Values)
        {
            var root = ConfigurationYaml.Parse("providers: {p: {baseUrl: 'https://relay.example/v1', models: [custom]}}", "models");
            var name = field.Name;
            var standard = HostModels.Parse(root, new()).Resolve("p").Resolution!.Fields[name];
            Assert.True(JsonNode.DeepEquals(field.Standard, standard.Value), name);
            var settings = new JsonObject { [name] = field.Standard.DeepClone() };
            var app = new JsonObject { ["llm"] = settings.DeepClone() };
            var source = HostModels.Parse(root, app).Resolve("p").Resolution!.Fields[name].Source;
            Assert.Equal(field.Scope == "app" ? "app" : "standard", source);
            root["defaults"] = settings;
            if (field.Scope == "provider")
                Assert.Throws<InvalidDataException>(() => HostModels.Parse(root, new()));
            else
            {
                Assert.True(field.Scope is "defaults" or "app", name);
                Assert.Equal("defaults", HostModels.Parse(root, app).Resolve("p").Resolution!.Fields[name].Source);
            }
        }
    }
}
