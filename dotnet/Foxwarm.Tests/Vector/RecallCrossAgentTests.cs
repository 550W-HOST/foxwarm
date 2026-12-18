using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Semantic recall across Agents: `agentName` names another Agent or `*` for every Agent, and a
// Session of another Agent can be searched by ID. Policy decides each form; every hit is
// rechecked against its source's current canonical Agent.
[Collection("Vector native")]
[Trait("Backend", "neutral")]
public sealed class RecallCrossAgentTests
{
    private sealed record World(
        SessionManager Manager,
        SessionOwner Caller,
        SessionOwner Peer,
        SessionOwner Beta
    );

    private static async Task<World> SeedAsync(VectorFixture f)
    {
        var manager = await f.ManagerAsync();
        await manager.CreateAgentAsync("alpha", false);
        await manager.CreateAgentAsync("beta", false);
        await manager.CreateAgentAsync("gamma", false);
        var caller = await manager.CreateNamedAsync("alpha", "caller", null, null);
        var peer = await manager.CreateNamedAsync("alpha", "peer", null, null);
        var beta = await manager.CreateNamedAsync("beta", "source", null, null);
        await ForkClearLifecycleTests.AppendAsync(
            peer,
            VectorFixture.Message("violet alpha marker")
        );
        await ForkClearLifecycleTests.AppendAsync(
            beta,
            VectorFixture.Message("violet beta marker")
        );
        await manager.ForceVectorIndexAsync(peer);
        await manager.ForceVectorIndexAsync(beta);
        return new(manager, caller, peer, beta);
    }

    private static Task<JsonObject> Recall(World w, JsonObject args, SessionOwner? caller = null) =>
        VectorMainCallerTests.Recall(w.Manager, caller ?? w.Caller, args);

    private static Task<JsonObject> Structured(World w, JsonObject args) =>
        ArchiveRecallTool.ExecuteAsync(w.Manager, w.Caller, args, default, programmatic: true);

    private static JsonObject Search(string? agent = null)
    {
        var args = new JsonObject { ["vector_query"] = "violet" };
        if (agent is not null)
            args["agentName"] = agent;
        return args;
    }

    private static string Error(JsonObject result)
    {
        Assert.True(result["error"] is not null, result.ToJsonString());
        return result["error"] is JsonValue text
            ? text.ToString()
            : result["error"]!.ToJsonString();
    }

    [Fact]
    public async Task Search_covers_a_named_Agent_or_every_Agent()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;

        var own = (await Recall(w, Search())).ToJsonString();
        Assert.Contains("violet alpha marker", own);
        Assert.DoesNotContain("violet beta marker", own);
        Assert.Equal(own, (await Recall(w, Search("alpha"))).ToJsonString());

        var beta = (await Recall(w, Search("beta"))).ToJsonString();
        Assert.Contains("violet beta marker", beta);
        Assert.DoesNotContain("violet alpha marker", beta);
        // Results name the full Session ID, so drill-down hints open that Session.
        Assert.Contains("beta/source", beta);

        var every = (await Recall(w, Search("*"))).ToJsonString();
        Assert.Contains("violet beta marker", every);
        Assert.Contains("violet alpha marker", every);

        var structuredBeta = await Structured(w, Search("beta"));
        Assert.Equal("agent:beta", structuredBeta["scope"]!.GetValue<string>());
        Assert.All(
            structuredBeta["items"]!.AsArray(),
            item => Assert.Equal(w.Beta.Id, item!["sessionId"]!.GetValue<string>())
        );
        Assert.Equal("all-agents", (await Structured(w, Search("*")))["scope"]!.GetValue<string>());
        Assert.Equal(
            "current-agent",
            (await Structured(w, Search("alpha")))["scope"]!.GetValue<string>()
        );

        // A Session of another Agent can be searched by ID, like exact recall.
        var named = await Recall(
            w,
            new() { ["vector_query"] = "violet", ["sessionId"] = w.Beta.Id }
        );
        Assert.Contains("violet beta marker", named.ToJsonString());
    }

    [Fact]
    public async Task Conflicting_shapes_and_an_unknown_Agent_are_errors()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        foreach (
            var args in new[]
            {
                new JsonObject
                {
                    ["vector_query"] = "violet",
                    ["agentName"] = "beta",
                    ["sessionId"] = w.Beta.Id,
                },
                new JsonObject
                {
                    ["vector_query"] = "violet",
                    ["agentName"] = "beta",
                    ["scope"] = "current-session",
                },
                new JsonObject
                {
                    ["agentName"] = "beta",
                    ["target"] = "msg#1",
                    ["sessionId"] = w.Beta.Id,
                },
                new JsonObject { ["agentName"] = "beta", ["text_query"] = "violet" },
                new JsonObject { ["vector_query"] = "violet", ["agentName"] = "" },
            }
        )
            Error(await Recall(w, args));
        Assert.Contains("Agent `nobody` not found", Error(await Recall(w, Search("nobody"))));
        // Scope current-agent with another Agent is the same as the Agent alone.
        Assert.Contains(
            "violet beta marker",
            (
                await Recall(
                    w,
                    new()
                    {
                        ["vector_query"] = "violet",
                        ["agentName"] = "beta",
                        ["scope"] = "current-agent",
                    }
                )
            ).ToJsonString()
        );
    }

    [Fact]
    public async Task Content_written_before_a_cross_Agent_move_follows_its_current_Agent()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        Assert.Contains("violet beta marker", (await Recall(w, Search("beta"))).ToJsonString());
        await manager.MoveIdentityAsync(
            w.Caller,
            new JsonObject
            {
                ["sessionId"] = w.Beta.Id,
                ["newAgentName"] = "gamma",
                ["newSessionId"] = "moved",
            }
        );
        Assert.Equal("gamma/moved", w.Beta.Id);
        // Its dense rows still say beta; the canonical recheck keeps them out of beta's search.
        Assert.DoesNotContain(
            "violet beta marker",
            (await Recall(w, Search("beta"))).ToJsonString()
        );
        var structured = await Structured(w, Search("beta"));
        Assert.Empty(structured["items"]!.AsArray());
        // Every Agent admits any source that still resolves canonically, and names it by its
        // current canonical Session ID rather than the one its dense rows stored.
        var every = await Structured(w, Search("*"));
        Assert.Contains("violet beta marker", every.ToJsonString());
        var moved = Assert.Single(
            every["items"]!.AsArray(),
            item => item!.ToJsonString().Contains("violet beta marker")
        )!;
        Assert.Equal("gamma/moved", moved["sessionId"]!.GetValue<string>());
        Assert.Equal("gamma/moved", moved["locator"]!["sessionId"]!.GetValue<string>());
        var text = (await Recall(w, Search("*"))).ToJsonString();
        Assert.Contains("gamma/moved", text);
        Assert.DoesNotContain("beta/source", text);
    }

    [Fact]
    public async Task An_agentName_is_used_as_written()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        // Policy compares the raw argument; a padded name must not reach the Agent it names.
        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """
                    [
                      {"id": "no-beta", "action": "deny", "tool": {"source": "builtin", "name": "recall"}, "args": {"agentName": "beta"}},
                      {"id": "no-every", "action": "deny", "tool": {"source": "builtin", "name": "recall"}, "args": {"agentName": "*"}}
                    ]
                    """
                )!
                .AsArray()
        );
        Assert.Contains("no-beta", Error(await Recall(w, Search("beta"))));
        Assert.Contains("no-every", Error(await Recall(w, Search("*"))));
        foreach (var padded in new[] { " beta", "beta ", "beta\n", " *", "* " })
        {
            var result = await Recall(w, Search(padded));
            Assert.Contains("agentName must be an Agent name", Error(result));
            Assert.DoesNotContain("violet beta marker", result.ToJsonString());
        }
    }

    private static async Task<bool> PermitsArchive(
        SessionManager manager,
        SessionOwner caller,
        string sessionId
    )
    {
        try
        {
            await manager.AuthorizeToolAsync(
                caller,
                new ResolvedTool(
                    "get_archived_messages",
                    "builtin",
                    "get_archived_messages",
                    new JsonObject { ["sessionId"] = sessionId }
                ),
                null,
                CancellationToken.None
            );
            return true;
        }
        catch (ToolAuthorizationDeniedException)
        {
            return false;
        }
    }

    [Fact]
    public async Task A_moved_then_deleted_Archive_belongs_to_the_Agent_it_was_moved_to()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        var kept = await manager.CreateNamedAsync("alpha", "kept", null, null);
        var leaving = await manager.CreateNamedAsync("alpha", "leaving", null, null);
        await ForkClearLifecycleTests.AppendAsync(kept, VectorFixture.Message("kept history"));
        await ForkClearLifecycleTests.AppendAsync(
            leaving,
            VectorFixture.Message("leaving history")
        );
        var keptId = kept.Id;
        var oldId = leaving.Id;
        await manager.MoveIdentityAsync(
            w.Caller,
            new JsonObject
            {
                ["sessionId"] = leaving.Id,
                ["newAgentName"] = "beta",
                ["newSessionId"] = "arrived",
            }
        );
        await manager.DeleteAsync(keptId);
        await manager.DeleteAsync(leaving.Id);
        Assert.Null(manager.Catalog.Get("beta/arrived"));
        Assert.Equal("beta/arrived", manager.ArchiveReader(oldId).CanonicalSessionId);

        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """
                    [
                      {"id": "own-archives", "action": "allow", "tool": {"source": "builtin", "name": "get_archived_messages"},
                       "args": {"sessionId": {"session": {"sameAgent": true}}}},
                      {"id": "no-archives", "action": "deny", "tool": {"source": "builtin", "name": "get_archived_messages"}}
                    ]
                    """
                )!
                .AsArray()
        );
        // Never-moved deleted history stays with its own Agent; the moved Archive does not.
        Assert.True(await PermitsArchive(manager, w.Caller, keptId));
        Assert.False(await PermitsArchive(manager, w.Caller, oldId));
        Assert.False(await PermitsArchive(manager, w.Caller, "beta/arrived"));

        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """
                    [
                      {"id": "beta-archives", "action": "allow", "tool": {"source": "builtin", "name": "get_archived_messages"},
                       "args": {"sessionId": {"session": {"agent": "beta"}}}},
                      {"id": "no-archives", "action": "deny", "tool": {"source": "builtin", "name": "get_archived_messages"}}
                    ]
                    """
                )!
                .AsArray()
        );
        Assert.True(await PermitsArchive(manager, w.Caller, oldId));
        Assert.True(await PermitsArchive(manager, w.Caller, "beta/arrived"));
        Assert.False(await PermitsArchive(manager, w.Caller, keptId));
    }

    [Fact]
    public async Task A_cursor_continues_a_cross_Agent_window_and_stays_bound_to_its_Agent()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        foreach (var name in new[] { "two", "three" })
        {
            var extra = await manager.CreateNamedAsync("beta", name, null, null);
            await ForkClearLifecycleTests.AppendAsync(
                extra,
                VectorFixture.Message("violet beta " + name)
            );
            await manager.ForceVectorIndexAsync(extra);
        }
        var args = Search("beta");
        args["limit"] = 1;
        var first = await Structured(w, args);
        Assert.Equal(3, first["availableCount"]!.GetValue<int>());
        var cursor = first["nextCursor"]!.GetValue<string>();
        var seen = new HashSet<string> { first["items"]![0]!["sessionId"]!.GetValue<string>() };

        var next = (JsonObject)args.DeepClone();
        next["cursor"] = cursor;
        var second = await Structured(w, next);
        Assert.Null(second["error"]);
        var item = second["items"]![0]!;
        Assert.Equal(2, item["rank"]!.GetValue<int>());
        Assert.StartsWith("beta/", item["sessionId"]!.GetValue<string>());
        Assert.True(seen.Add(item["sessionId"]!.GetValue<string>()));

        // The cursor is bound to its Agent scope.
        var widened = (JsonObject)next.DeepClone();
        widened["agentName"] = "*";
        Error(await Structured(w, widened));
        var own = (JsonObject)next.DeepClone();
        own.Remove("agentName");
        Error(await Structured(w, own));
    }

    [Fact]
    public async Task Rules_that_require_an_absent_agentName_and_same_Agent_Sessions_deny_both_cross_Agent_forms()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """
                    [
                      {"id": "recall-own-sessions", "action": "allow", "tool": {"source": "builtin", "name": "recall"},
                       "args": {"agentName": {"exists": false}, "sessionId": {"session": {"sameAgent": true}}}},
                      {"id": "recall-own-agent", "action": "allow", "tool": {"source": "builtin", "name": "recall"},
                       "args": {"agentName": {"exists": false}, "sessionId": {"exists": false}}},
                      {"id": "recall-deny", "action": "deny", "tool": {"source": "builtin", "name": "recall"}}
                    ]
                    """
                )!
                .AsArray()
        );
        Assert.Contains("violet alpha marker", (await Recall(w, Search())).ToJsonString());
        Assert.Contains(
            "violet alpha marker",
            (
                await Recall(w, new() { ["vector_query"] = "violet", ["sessionId"] = w.Peer.Id })
            ).ToJsonString()
        );
        // The caller's own Agent named explicitly is not "absent".
        Assert.Contains("recall-deny", Error(await Recall(w, Search("alpha"))));
        Assert.Contains("recall-deny", Error(await Recall(w, Search("beta"))));
        Assert.Contains("recall-deny", Error(await Recall(w, Search("*"))));
        Assert.Contains(
            "recall-deny",
            Error(await Recall(w, new() { ["vector_query"] = "violet", ["sessionId"] = w.Beta.Id }))
        );
    }

    [Fact]
    public async Task A_Session_agent_condition_allows_exactly_that_Agents_Sessions()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        var gamma = await manager.CreateNamedAsync("gamma", "other", null, null);
        await ForkClearLifecycleTests.AppendAsync(
            gamma,
            VectorFixture.Message("violet gamma marker")
        );
        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """
                    [
                      {"id": "recall-beta", "action": "allow", "tool": {"source": "builtin", "name": "recall"},
                       "args": {"sessionId": {"session": {"agent": "beta"}}}},
                      {"id": "recall-deny", "action": "deny", "tool": {"source": "builtin", "name": "recall"}}
                    ]
                    """
                )!
                .AsArray()
        );
        Assert.Contains(
            "violet beta marker",
            (
                await Recall(w, new() { ["vector_query"] = "violet", ["sessionId"] = w.Beta.Id })
            ).ToJsonString()
        );
        Assert.Contains(
            "violet beta marker",
            (
                await Recall(w, new() { ["target"] = "msg#1", ["sessionId"] = w.Beta.Id })
            ).ToJsonString()
        );
        foreach (var id in new[] { gamma.Id, w.Peer.Id })
        {
            Error(await Recall(w, new() { ["vector_query"] = "violet", ["sessionId"] = id }));
            Error(await Recall(w, new() { ["target"] = "msg#1", ["sessionId"] = id }));
        }
        // An Agent-wide search has no Session target, so the Session condition never grants it.
        Error(await Recall(w, Search("beta")));
        Error(await Recall(w, Search()));
        // The condition follows the Session's current Agent.
        await manager.MoveIdentityAsync(
            w.Caller,
            new JsonObject
            {
                ["sessionId"] = gamma.Id,
                ["newAgentName"] = "beta",
                ["newSessionId"] = "arrived",
            }
        );
        Assert.Contains(
            "violet gamma marker",
            (
                await Recall(w, new() { ["target"] = "msg#1", ["sessionId"] = "beta/arrived" })
            ).ToJsonString()
        );
    }

    [Fact]
    public async Task Operation_rules_see_the_named_Agent_and_every_Agent()
    {
        await using var f = await VectorFixture.CreateAsync();
        var w = await SeedAsync(f);
        await using var manager = w.Manager;
        // A restriction on one Agent also covers an every-Agent search.
        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """[{"id": "no-gamma", "op": "history.search", "targetAgent": {"id": ["gamma"]}, "action": "deny"}]"""
                )!
                .AsArray()
        );
        Assert.Contains("violet beta marker", (await Recall(w, Search("beta"))).ToJsonString());
        Assert.Contains("no-gamma", Error(await Recall(w, Search("gamma"))));
        Assert.Contains("no-gamma", Error(await Recall(w, Search("*"))));

        // A grant of the caller's own Agent does not reach other Agents or every Agent.
        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """
                    [
                      {"id": "own-search", "op": "history.search", "targetAgent": {"self": true}, "action": "allow"},
                      {"id": "beta-search", "op": "history.search", "targetAgent": {"id": ["beta"]}, "action": "allow"},
                      {"id": "no-search", "op": "history.search", "action": "deny"}
                    ]
                    """
                )!
                .AsArray()
        );
        Assert.Contains("violet alpha marker", (await Recall(w, Search())).ToJsonString());
        Assert.Contains("violet beta marker", (await Recall(w, Search("beta"))).ToJsonString());
        Assert.Contains("no-search", Error(await Recall(w, Search("gamma"))));
        Assert.Contains("no-search", Error(await Recall(w, Search("*"))));

        // Only a pattern covering every Agent grants an every-Agent search.
        await manager.SetAgentRulesAsync(
            "alpha",
            JsonNode
                .Parse(
                    """
                    [
                      {"id": "any-search", "op": "history.search", "targetAgent": {"id": ["*"]}, "action": "allow"},
                      {"id": "no-search", "op": "history.search", "action": "deny"}
                    ]
                    """
                )!
                .AsArray()
        );
        Assert.Contains("violet beta marker", (await Recall(w, Search("*"))).ToJsonString());
    }
}
