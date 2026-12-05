using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// A string alias (`opus: anthropic/claude`) is its own kind: it selects exactly one concrete
// leaf, with no routing, health or settings of its own, and stays the key that is listed, stored
// and reported.
public sealed class ModelAliasTests
{
    private static JsonObject Document(string opusTarget = "anthropic/claude") =>
        JsonNode
            .Parse(
                $$$"""
                {"default":"opus","providers":{
                  "anthropic":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","contextLimit":5000,"effort":{"allowed":["low","high"],"default":"high"},"models":["claude"]},
                  "multi":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","effort":{"allowed":["none","low"],"default":"none"},"models":["a","b"]},
                  "opus":"{{{opusTarget}}}",
                  "bare":"anthropic",
                  "route":{"providerType":"failover","targets":["opus","multi/a"]},
                  "one":{"providerType":"session-hash","targets":["anthropic/claude"]}
                }}
                """
            )!
            .AsObject();

    [Fact]
    public void An_alias_selects_its_leaf_and_stays_the_listed_and_reported_key()
    {
        var catalog = HostModels.Parse(Document(), new JsonObject());
        var opus = catalog.Resolve("opus");
        Assert.Equal("anthropic/claude", opus.Key);
        Assert.False(opus.IsVirtual);
        // The bare key of a single-model provider is an accepted target.
        Assert.Equal("anthropic/claude", catalog.Resolve("bare").Key);
        Assert.Equal("opus", catalog.Canonical("opus"));
        Assert.Equal("opus", catalog.DefaultKey);
        Assert.True(catalog.IsAlias("opus"));
        Assert.False(catalog.IsAlias("anthropic/claude"));
        // A one-target object stays a virtual route.
        Assert.True(catalog.Resolve("one").IsVirtual);
        // A virtual target may name an alias and resolves to its leaf.
        Assert.Equal(["anthropic/claude", "multi/a"], catalog.Resolve("route").Targets);
        Assert.Equal(
            ["anthropic/claude", "multi/a", "multi/b", "opus", "bare", "route", "one"],
            catalog.Options.Select(option => option.Key)
        );
        var listed = catalog.Options.Single(option => option.Key == "opus");
        Assert.Equal("alias", listed.ProviderType);
        Assert.False(listed.IsVirtual);
        Assert.Equal(["anthropic/claude"], listed.Targets);
        Assert.Equal("high", listed.DefaultEffort);
        Assert.Equal(["low", "high"], listed.AllowedEfforts);
        Assert.Equal(5000, listed.ContextLimit);

        var models = WebUiContract.Models(catalog, "opus");
        Assert.Equal("opus", SessionWait.Text(models["defaultKey"]));
        Assert.Equal("opus", SessionWait.Text(models["currentKey"]));
        var option = models["models"]!
            .AsArray()
            .OfType<JsonObject>()
            .Single(item => SessionWait.Text(item["key"]) == "opus");
        Assert.Equal("alias", SessionWait.Text(option["providerType"]));
        Assert.False(option["isVirtual"]!.GetValue<bool>());
        Assert.True(option["isDefault"]!.GetValue<bool>());
        Assert.Equal(["anthropic/claude"], option["targets"]!.AsArray().Select(SessionWait.Text));
        Assert.Equal("high", SessionWait.Text(option["defaultEffort"]));
        Assert.Equal(5000, option["contextLimit"]!.GetValue<double>());
        Assert.Null(option["failureThreshold"]);
    }

    [Theory]
    [InlineData("route")]
    [InlineData("one")]
    [InlineData("bare")]
    [InlineData("missing")]
    public void An_alias_target_must_be_a_concrete_model(string target)
    {
        var error = Assert.Throws<InvalidDataException>(() =>
            HostModels.Parse(Document(target), new JsonObject())
        );
        Assert.Contains("Provider alias opus requires a known concrete model target.", error.Message);
    }

    [Fact]
    public void A_route_naming_an_alias_and_its_target_has_duplicate_targets()
    {
        var document = Document();
        document["providers"]!["route"]!["targets"] = new JsonArray("opus", "anthropic/claude");
        var error = Assert.Throws<InvalidDataException>(() =>
            HostModels.Parse(document, new JsonObject())
        );
        Assert.Contains("duplicate canonical targets", error.Message);
    }

    [Fact]
    public void History_compatibility_references_stay_concrete()
    {
        var document = Document();
        document["providers"]!["multi"]!["models"] = new JsonArray(
            new JsonObject { ["id"] = "a", ["sameModelAs"] = "opus" },
            "b"
        );
        var error = Assert.Throws<InvalidDataException>(() =>
            HostModels.Parse(document, new JsonObject())
        );
        Assert.Contains("sameModelAs requires a known concrete model: opus", error.Message);
    }

    [Fact]
    public async Task Repointing_an_alias_moves_its_Sessions_and_routes()
    {
        using var temp = new TempDirectory();
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, environment: _ => null)
        );
        await configuration.SaveAsync(new JsonObject { ["yaml"] = Document().ToJsonString() });
        await using var manager = new SessionManager(
            temp.Path,
            Path.Combine(temp.Path, "workspace"),
            new(new Uri("http://127.0.0.1:1"), "unused", "unused", "", "", 713),
            configuration.Models
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "alias", null, null);
        await owner.Entry.SaveLane.CommitSettingsAsync(
            new JsonObject { ["model"] = "opus", ["childModelDefault"] = "opus" },
            configuration.Models
        );
        Assert.Equal("opus", owner.Metadata().Model);
        async Task Reported(string effort)
        {
            foreach (
                var dto in new[]
                {
                    owner.BuildDto(),
                    WebUiContract.Session(owner.Entry.Snapshot(), configuration.Models, false, false),
                }
            )
            {
                Assert.Equal("opus", SessionWait.Text(dto["model"]));
                Assert.Equal("opus", SessionWait.Text(dto["modelKey"]));
                Assert.Equal("opus", SessionWait.Text(dto["effectiveChildModelKey"]));
                // The effective effort is the leaf's default, as for the target itself.
                Assert.Equal(effort, SessionWait.Text(dto["effectiveEffort"]));
            }
            var (status, _) = await manager.ExecuteAgentToolAsync(
                owner,
                "session",
                new JsonObject { ["action"] = "status" }
            );
            Assert.Equal("opus", SessionWait.Text(status["model"]));
            Assert.Equal(effort, SessionWait.Text(status["defaultEffort"]));
        }

        await Reported("high");
        Assert.Equal("anthropic/claude", configuration.Models.Select(owner.Entry.Snapshot()).Model.Key);

        await configuration.SaveAsync(
            new JsonObject { ["yaml"] = Document("multi/b").ToJsonString() }
        );
        await Reported("none");
        Assert.Equal("multi/b", configuration.Models.Select(owner.Entry.Snapshot()).Model.Key);
        Assert.Equal(["multi/b", "multi/a"], configuration.Models.Resolve("route").Targets);
        Assert.Equal("opus", owner.Metadata().Model);
    }

    // An existing Session stored on a string alias sends a byte-identical continuation after the
    // upgrade. Before it, the shorthand was a one-target session-hash route; that object form is
    // still that route, so it stands in for the previous representation here.
    [Fact]
    public async Task An_existing_alias_Session_continues_its_request_prefix_after_the_upgrade()
    {
        const string done =
            "data: {\"type\":\"response.completed\",\"response\":{\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"done\"}]}],\"usage\":{\"input_tokens\":10,\"output_tokens\":2}}}\n\n";
        var bodies = new List<string>();
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            async (_, stream, captured) =>
            {
                bodies.Add(captured.Body);
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(done)
                );
            }
        );
        JsonObject Catalog(JsonNode alias) =>
            new()
            {
                ["default"] = "opus",
                ["providers"] = new JsonObject
                {
                    ["synthetic"] = new JsonObject
                    {
                        ["providerType"] = "openai-responses",
                        ["baseUrl"] = peer.BaseUri.ToString(),
                        ["effort"] = new JsonObject
                        {
                            ["allowed"] = new JsonArray("low", "high"),
                            ["default"] = "high",
                        },
                        ["models"] = new JsonArray("wire"),
                    },
                    ["opus"] = alias,
                },
            };
        using var temp = new TempDirectory();
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(temp.Path, environment: _ => null)
        );
        var previous = Catalog(
            new JsonObject
            {
                ["providerType"] = "session-hash",
                ["targets"] = new JsonArray("synthetic/wire"),
            }
        );
        await configuration.SaveAsync(new JsonObject { ["yaml"] = previous.ToJsonString() });
        await using var manager = new SessionManager(
            temp.Path,
            Path.Combine(temp.Path, "workspace"),
            new(peer.BaseUri, "unused", "unused", "", "Stable base instructions.", 713),
            configuration.Models
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "upgrade", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        await owner.UpdateSettingsAsync(new JsonObject { ["model"] = "opus" }, false);
        async Task Turn(string text)
        {
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText(text));
            await owner
                .Registry.Runner.ProcessQueueAsync(owner.Id)
                .WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        }
        // The reply row: the one a model request attributed.
        JsonObject Assistant() => owner.History().Last(row => row["__meta"]?["modelId"] is not null);

        await Turn("first");
        var afterFirst = owner.History().Count;
        await Turn("second");
        var growth = owner.History().Count - afterFirst;
        Assert.True(configuration.Models.Resolve("opus").IsVirtual);
        Assert.Null(owner.BuildDto()["effectiveEffort"]);
        Assert.Equal("opus", SessionWait.Text(Assistant()["__meta"]!["virtualModelKey"]));
        var selection = owner.Entry.Snapshot().Meta["lastEffectiveRequest"]!.ToJsonString();
        var rows = owner.History().Count;

        await configuration.SaveAsync(
            new JsonObject { ["yaml"] = Catalog(JsonValue.Create("synthetic/wire")).ToJsonString() }
        );
        Assert.False(configuration.Models.Resolve("opus").IsVirtual);
        await Turn("third");

        Assert.Equal(3, bodies.Count);
        var requests = bodies.Select(body => JsonNode.Parse(body)!.AsObject()).ToArray();
        string Fixed(JsonObject request)
        {
            var copy = request.DeepClone().AsObject();
            copy.Remove("input");
            return copy.ToJsonString();
        }
        string[] Input(JsonObject request) =>
            request["input"]!.AsArray().Select(item => item!.ToJsonString()).ToArray();
        // Instructions, tools, effort, cache key and every other field stay identical.
        Assert.Equal(Fixed(requests[0]), Fixed(requests[1]));
        Assert.Equal(Fixed(requests[1]), Fixed(requests[2]));
        Assert.Equal("high", SessionWait.Text(requests[2]["reasoning"]!["effort"]));
        // Each request extends the previous input by the same rows: no adoption or other notice.
        for (var index = 1; index < requests.Length; index++)
        {
            var before = Input(requests[index - 1]);
            var after = Input(requests[index]);
            Assert.Equal(before, after.Take(before.Length));
        }
        Assert.Equal(
            Input(requests[1]).Length - Input(requests[0]).Length,
            Input(requests[2]).Length - Input(requests[1]).Length
        );
        Assert.Equal(rows + growth, owner.History().Count);
        Assert.DoesNotContain(
            owner.History(),
            row => row["parts"]?.ToJsonString().Contains("session-settings-changed") == true
        );
        Assert.Equal(selection, owner.Entry.Snapshot().Meta["lastEffectiveRequest"]!.ToJsonString());
        Assert.Equal("opus", owner.Metadata().Model);
        // Presentation-only changes: no virtual key on new replies, the leaf's default effort.
        Assert.Null(Assistant()["__meta"]!["virtualModelKey"]);
        Assert.Equal("high", SessionWait.Text(owner.BuildDto()["effectiveEffort"]));
    }
}
