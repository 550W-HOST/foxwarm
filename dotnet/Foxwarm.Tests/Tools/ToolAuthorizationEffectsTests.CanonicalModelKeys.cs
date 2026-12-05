using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// A single-model provider is listed and reported under its provider-qualified key. Its bare
// provider key stays a lookup alias: stored bare selections resolve, are reported canonically at
// once and are written back canonically on their next write.
public sealed partial class ToolAuthorizationEffectsTests
{
    private static HostModels SingleModelCatalog(string defaultKey = "solo") =>
        HostModels.Parse(
            Obj(
                $$$"""
                {"default":"{{{defaultKey}}}","providers":{
                  "solo":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["wire"]},
                  "multi":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["a",{"id":"b","effort":{"allowed":["low","high"],"default":"low"}}]},
                  "pool":"solo"}}
                """
            ),
            new JsonObject()
        );

    private static SessionManager Manager(string root, HostModels models) =>
        new(Path.Combine(root, "data"), Path.Combine(root, "workspace"), Options, models);

    // Stores bare selections in a Session's authority file, as an older writer did.
    private static async Task StoreBareSelection(string root, string id)
    {
        var file = Path.Combine(root, "data", "state", "sessions", id + ".json");
        var state = JsonNode.Parse(await File.ReadAllTextAsync(file))!.AsObject();
        state["model"] = "solo";
        state["childModelDefault"] = "solo";
        await File.WriteAllTextAsync(file, state.ToJsonString());
    }

    [Fact]
    public void A_single_model_provider_is_listed_under_its_qualified_key_and_keeps_its_bare_alias()
    {
        var catalog = SingleModelCatalog();
        Assert.Equal(
            ["solo/wire", "multi/a", "multi/b", "pool"],
            catalog.Options.Select(option => option.Key)
        );
        // The configured bare default is reported canonically; both keys resolve to one leaf.
        Assert.Equal("solo/wire", catalog.DefaultKey);
        Assert.True(catalog.Contains("solo"));
        Assert.Equal("solo/wire", catalog.Resolve("solo").Key);
        Assert.Equal("solo/wire", catalog.Canonical("solo"));
        Assert.Equal("solo/wire", catalog.Canonical("solo/wire"));
        Assert.Equal("pool", catalog.Canonical("pool"));
        Assert.Equal("missing", catalog.Canonical("missing"));
        Assert.Null(catalog.Canonical(null));
        // The string alias `pool` of the same leaf is an alias too, kept under its own key.
        Assert.Equal(["pool", "solo"], catalog.Aliases("solo/wire"));
        Assert.Equal(["pool", "solo/wire"], catalog.Aliases("solo"));
        Assert.Equal(["solo", "solo/wire"], catalog.Aliases("pool"));
        Assert.Empty(catalog.Aliases("multi/a"));
        Assert.Empty(catalog.Aliases("missing"));
        // A string alias whose target is the bare key selects the canonical leaf.
        Assert.Equal("solo/wire", catalog.Resolve("pool").Key);

        var listed = WebUiContract.Models(catalog, "solo");
        Assert.Equal("solo/wire", SessionWait.Text(listed["defaultKey"]));
        Assert.Equal("solo/wire", SessionWait.Text(listed["currentKey"]));
        var options = listed["models"]!.AsArray().OfType<JsonObject>().ToArray();
        Assert.Equal(
            ["solo/wire", "multi/a", "multi/b", "pool"],
            options.Select(option => SessionWait.Text(option["key"]))
        );
        Assert.Equal(
            ["solo/wire"],
            options
                .Where(option => option["isDefault"]!.GetValue<bool>())
                .Select(option => SessionWait.Text(option["key"]))
        );
        Assert.Equal("solo", SessionWait.Text(options[0]["providerKey"]));
        Assert.Equal("wire", SessionWait.Text(options[0]["modelId"]));
        Assert.Equal("solo/wire", SessionWait.Text(WebUiContract.Models(catalog, "solo/wire")["currentKey"]));
    }

    [Fact]
    public async Task Stored_bare_selections_are_reported_canonically_and_written_back_on_the_next_save()
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await StoreBareSelection(temp.Path, "opaque");
        var catalog = SingleModelCatalog();
        await using var manager = Manager(temp.Path, catalog);
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = Executor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;

        // Loading does not rewrite Session authority.
        Assert.Equal("solo", owner.Metadata().Model);
        Assert.Equal("solo", owner.Metadata().ChildModel);

        // The Session list projection and the WebUI Session both report the canonical key.
        foreach (
            var dto in new[]
            {
                owner.BuildDto(),
                WebUiContract.Session(owner.Entry.Snapshot(), catalog, false, false),
            }
        )
        {
            Assert.Equal("solo/wire", SessionWait.Text(dto["model"]));
            Assert.Equal("solo/wire", SessionWait.Text(dto["modelKey"]));
            Assert.Equal("solo/wire", SessionWait.Text(dto["defaultModelKey"]));
            Assert.Equal("solo/wire", SessionWait.Text(dto["childModelDefault"]));
            Assert.Equal("solo/wire", SessionWait.Text(dto["effectiveChildModelKey"]));
            var hop = dto["childPolicyChain"]![0]!;
            Assert.Equal("solo/wire", SessionWait.Text(hop["modelKey"]));
            Assert.Equal("solo/wire", SessionWait.Text(hop["childModelDefault"]));
        }

        // The child Session of a Session with a bare child policy sees an inherited policy. A
        // settings write without model fields refreshes the parent's catalog projection and
        // leaves its stored selections alone.
        await owner.Entry.SaveLane.CommitSettingsAsync(new JsonObject { ["verbose"] = true }, catalog);
        Assert.Equal("solo", owner.Metadata().ChildModel);
        var direct = await manager.RequiredAsync("direct");
        await direct.Entry.SaveLane.CommitSettingsAsync(
            new JsonObject { ["childModelDefault"] = "solo" },
            catalog
        );
        Assert.Equal("solo/wire", direct.Metadata().ChildModel);
        var chain = direct.BuildDto()["childPolicyChain"]!.AsArray();
        Assert.Equal("inherited", SessionWait.Text(chain[0]!["source"]));
        Assert.Equal("explicit", SessionWait.Text(chain[1]!["source"]));

        // `session model` lists and reports canonical keys without saving anything.
        var shown = await SessionModel(execution.Tools, "");
        Assert.Null(ToolFailure.Message(shown));
        Assert.Equal("solo/wire", SessionWait.Text(shown["model"]));
        Assert.Equal("solo/wire", SessionWait.Text(shown["modelOverride"]));
        Assert.Equal(
            ["solo/wire", "multi/a", "multi/b", "pool"],
            shown["models"]!.AsArray().Select(SessionWait.Text)
        );
        Assert.Equal("solo", owner.Metadata().Model);

        // The child-model settings result reports canonical keys too.
        var child = await Call(execution.Tools, "set_session_child_model", new JsonObject());
        Assert.Null(ToolFailure.Message(child));
        Assert.Equal("solo/wire", SessionWait.Text(child["model"]));
        Assert.Equal("solo/wire", SessionWait.Text(child["effectiveModel"]));

        // The next settings write, even an effort-only one, stores both selections canonically.
        var saved = await SessionModel(execution.Tools, " --effort low");
        Assert.Null(ToolFailure.Message(saved));
        Assert.Equal("solo/wire", owner.Metadata().Model);
        Assert.Equal("solo/wire", owner.Metadata().ChildModel);
        Assert.Equal("low", owner.Metadata().Effort);

        // An explicit bare selection is stored canonically as well.
        await owner.Entry.SaveLane.CommitSettingsAsync(new JsonObject { ["model"] = "multi/a" }, catalog);
        await owner.Entry.SaveLane.CommitSettingsAsync(new JsonObject { ["model"] = "solo" }, catalog);
        Assert.Equal("solo/wire", owner.Metadata().Model);
    }

    [Fact]
    public async Task Timer_rows_store_and_report_the_canonical_model_key()
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await StoreBareSelection(temp.Path, "opaque");
        var timersFile = Path.Combine(temp.Path, "data", "state", "timers.json");
        await using (var manager = Manager(temp.Path, SingleModelCatalog()))
        {
            await manager.LoadAsync();
            var owner = await manager.RequiredAsync("opaque");
            var execution = TimerExecutor(manager, owner, temp.Path);
            await using var mcp = execution.Mcp;
            var created = await Call(execution.Tools, "create_timer", FreshTimer("alpha"));
            Assert.Null(ToolFailure.Message(created));
            Assert.Equal("solo/wire", SessionWait.Text(created["timer"]!["model"]));
        }
        var stored = JsonNode.Parse(await File.ReadAllTextAsync(timersFile))!.AsObject();
        var row = stored["timers"]!.AsArray().OfType<JsonObject>().Single();
        Assert.Equal("solo/wire", SessionWait.Text(row["model"]));

        // A row an older writer stored with the bare key is reported canonically.
        row["model"] = "solo";
        await File.WriteAllTextAsync(timersFile, stored.ToJsonString());
        await using (var manager = Manager(temp.Path, SingleModelCatalog()))
        {
            await manager.LoadAsync();
            var owner = await manager.RequiredAsync("opaque");
            var execution = TimerExecutor(manager, owner, temp.Path);
            await using var mcp = execution.Mcp;
            var listed = await Call(execution.Tools, "list_timers", new JsonObject());
            Assert.Equal(
                "solo/wire",
                SessionWait.Text(listed["timers"]!.AsArray().Single()!["model"])
            );
        }
        var unchanged = JsonNode.Parse(await File.ReadAllTextAsync(timersFile))!;
        Assert.Equal("solo", SessionWait.Text(unchanged["timers"]![0]!["model"]));
    }

    // String aliases match both ways: a rule naming the target covers requests through the
    // alias, and a rule naming the alias covers direct target requests.
    [Theory]
    [InlineData("solo", "solo/wire", "solo/wire")]
    [InlineData("solo/wire", "solo", "solo/wire")]
    [InlineData("solo/*", "solo", "solo/wire")]
    [InlineData("solo/wire", "pool", "pool")]
    [InlineData("pool", "solo/wire", "solo/wire")]
    [InlineData("pool", "solo", "solo/wire")]
    public async Task A_model_request_rule_matches_the_canonical_key_or_any_alias_of_the_leaf(
        string ruleModel,
        string requested,
        string reported
    )
    {
        using var temp = new TempDirectory();
        await Seed(temp.Path);
        await StoreBareSelection(temp.Path, "opaque");
        await using var manager = Manager(temp.Path, SingleModelCatalog());
        await manager.LoadAsync();
        var owner = await manager.RequiredAsync("opaque");
        var execution = TimerExecutor(manager, owner, temp.Path);
        await using var mcp = execution.Mcp;
        await Policy(
            manager,
            $"version: 1\nrules:\n- {{id: no-solo, op: model.request, model: '{ruleModel}', action: deny}}\n"
        );
        // A named model and the Session's stored bare selection are both the same leaf.
        foreach (var (call, named) in new[] { ($"'{requested}'", reported), ("None", "solo/wire") })
        {
            var denied = ScriptError(
                await Call(
                    execution.Tools,
                    "run_script",
                    new JsonObject
                    {
                        ["code"] = $"return request_model_without_context('hi', {call})",
                    }
                )
            );
            Assert.Contains(
                $"Rule `no-solo` (#1) in the global policy denied the operation `model.request` (model `{named}`)",
                denied
            );
        }
        // Another leaf is not covered.
        await Policy(
            manager,
            $"version: 1\nrules:\n- {{id: no-solo, op: model.request, model: '{ruleModel}', action: deny}}\n- {{id: no-other, op: model.request, model: 'multi/a', action: deny}}\n"
        );
        var other = ScriptError(
            await Call(
                execution.Tools,
                "run_script",
                new JsonObject { ["code"] = "return request_model_without_context('hi', 'multi/a')" }
            )
        );
        Assert.Contains("Rule `no-other` (#2)", other);
    }
}
