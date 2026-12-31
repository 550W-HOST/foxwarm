using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Foxwarm.Tests.Hosted;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// A working directory chosen with `create_child_session` or `ctl session create` is the new
// Session's from its creation, on the Node it starts on; without one the Agent default applies.
public sealed class CreationCwdTests
{
    private const string Node = HostedCapabilityProfileTests.Fixture.Provider + "/target";
    private const string HelperNode = HostedCapabilityProfileTests.Fixture.Provider + "/helper";
    private const string AgentCwd = "/agent-default";
    private const string Chosen = "/chosen dir";

    private static async Task ChosenCwdPlacesNewSessions(HostedCapabilityProfileTests.Fixture f)
    {
        await f.Manager.SetAgentDefaultPlacementAsync("main", true, Node, true, AgentCwd);
        await f.Owner.Entry.SaveLane.CommitNodeAsync(Node);
        await f.Owner.UpdateCwdAsync("/parent");

        async Task<string> Created(string name, JsonObject args)
        {
            var result = await f.Call(name, args);
            Assert.True(result.FailureMessage() is null, result.ToJsonString());
            return result["sessionId"]?.GetValue<string>() ?? "";
        }
        // The Node and directory a Session has, which its opening boundary must name too.
        async Task Placed(string id, string? node, string? cwd, bool opening = true)
        {
            var owner = await f.Manager.RequiredAsync(id);
            var envelope = owner.Entry.Snapshot().AuthorityEnvelope;
            Assert.Equal(node, SessionWait.Text(envelope["currentNode"]));
            Assert.Equal(cwd, SessionWait.Text(envelope["cwd"]));
            if (!opening)
                return;
            var boundary = owner
                .History()
                .SelectMany(row => row["parts"]!.AsArray())
                .Select(part => SessionWait.Text(part!["system"]))
                .Last(text => text?.Contains("kind=\"session-boundary\"") == true)!;
            Assert.Contains($"currentNode=\"{node}\"" + (cwd is null ? " time=" : $" cwd=\"{cwd}\""), boundary);
        }
        async Task Child(JsonObject args, string? node, string? cwd) =>
            await Placed(await Created("create_child_session", args), node, cwd);

        await Child(new() { ["suffix"] = "plain" }, Node, AgentCwd);
        await Child(new() { ["suffix"] = "blank", ["cwd"] = "  " }, Node, AgentCwd);
        await Child(new() { ["suffix"] = "chosen", ["cwd"] = Chosen }, Node, Chosen);
        await Child(new() { ["suffix"] = "elsewhere", ["node"] = "other-node" }, "other-node", null);
        await Child(
            new() { ["suffix"] = "both", ["node"] = "other-node", ["cwd"] = Chosen },
            "other-node",
            Chosen
        );

        // A fork takes a chosen directory as it takes a chosen Node and never the parent's own.
        await Child(new() { ["suffix"] = "fork", ["fork"] = true }, Node, AgentCwd);
        await Child(new() { ["suffix"] = "fork-cwd", ["fork"] = true, ["cwd"] = Chosen }, Node, Chosen);
        await Child(
            new() { ["suffix"] = "fork-both", ["fork"] = true, ["node"] = "other-node", ["cwd"] = Chosen },
            "other-node",
            Chosen
        );

        // In another Agent the directory belongs to that Agent's Node, not to the parent's.
        await Created(
            "create_agent",
            new() { ["agentName"] = "helper", ["createMainSession"] = false, ["defaultNode"] = HelperNode }
        );
        await Child(
            new() { ["suffix"] = "across", ["agentName"] = "helper", ["cwd"] = Chosen },
            HelperNode,
            Chosen
        );
        await Child(
            new()
            {
                ["suffix"] = "temporary",
                ["cwd"] = Chosen,
                ["newAgent"] = new JsonObject { ["defaultNode"] = HelperNode, ["defaultCwd"] = AgentCwd },
            },
            HelperNode,
            Chosen
        );

        var named = await f.Ctl($"session create helper named --cwd \"{Chosen}\"");
        Assert.True(named.FailureMessage() is null, named.ToJsonString());
        await Placed("helper/named", HelperNode, Chosen, opening: false);

        var invalid = await f.Call(
            "create_child_session",
            new JsonObject { ["suffix"] = "invalid", ["cwd"] = 1 }
        );
        Assert.Contains("cwd must be a string", invalid.FailureMessage());
    }

    [Fact]
    public async Task A_users_session_create_command_takes_a_cwd()
    {
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var replies = new List<string>();
        var source = new ExternalChannelContext("alpha", "telegram", "commands", "11", "operator", text =>
        {
            replies.Add(text);
            return Task.CompletedTask;
        });
        f.Manager.AttachChannel(source.Target, f.Owner);
        await f.Router.HandleExternalMessageAsync(
            source,
            new ExternalChannelMessage([new JsonObject { ["text"] = $"/session create main named --cwd \"{Chosen}\"" }])
        );
        Assert.Contains("Created session", Assert.Single(replies));
        var created = await f.Manager.RequiredAsync(SessionIdentity.Build("main", "named"));
        Assert.Equal(Chosen, SessionWait.Text(created.Entry.Snapshot().AuthorityEnvelope["cwd"]));
    }

    [Fact]
    public async Task A_chosen_cwd_places_new_Sessions()
    {
        await using var f = await HostedCapabilityProfileTests.Fixture.Create(RuntimeCapabilities.File);
        await ChosenCwdPlacesNewSessions(f);
    }

    [Fact]
    [Trait("Backend", "postgres")]
    public async Task A_chosen_cwd_places_new_hosted_Sessions()
    {
        await using var store = await HostedAgentStoreTests.StoreFixture.Create(store: true);
        await ChosenCwdPlacesNewSessions(store.Inner);
    }
}
