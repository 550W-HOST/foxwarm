using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Tests;

public sealed partial class NodePreviewTests
{
    private static JsonObject Ok(JsonNode? result)
    {
        Assert.True(result is JsonObject && result["error"] is null, result?.ToJsonString());
        return (JsonObject)result!;
    }

    private static void Refused(JsonNode? result) => Assert.NotNull(result?["error"]);

    [Fact]
    public async Task Node_ports_and_node_preview_return_the_same_URL_and_remove_it()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var owner = await f.Owner();
        var ports = Ok(await f.Ctl(owner, "node ports"));
        Assert.Equal("master", (string?)ports["nodeId"]);
        var entry = Assert.Single(ports["ports"]!.AsArray(), item => (int)item!["port"]! == f.Service.Port)!;
        Assert.Null(entry["previewUrl"]);
        Assert.DoesNotContain(ports["ports"]!.AsArray(), item => (int)item!["port"]! == f.Port);

        var created = Ok(await f.Ctl(owner, $"node preview {f.Service.Port}"));
        var url = (string)created["url"]!;
        Assert.Matches($"^http://[a-z2-7]{{10}}\\.{Domain.Replace(".", "\\.")}:{f.Port}/$", url);
        Assert.Equal(url, (string?)Ok(await f.Ctl(owner, $"node preview {f.Service.Port} --node-id master"))["url"]);
        var listed = Ok(await f.Ctl(owner, "node ports master"));
        Assert.Equal(url, (string?)listed["ports"]!.AsArray().Single(item => (int)item!["port"]! == f.Service.Port)!["previewUrl"]);

        // Another Node gets its own preview of the same port.
        var provider = Ok(await f.Ctl(owner, $"node preview {f.Service.Port} --node-id fixture/svc"));
        Assert.NotEqual(url, (string?)provider["url"]);
        Assert.Contains(Ok(await f.Ctl(owner, "node ports fixture/svc"))["ports"]!.AsArray(), item => (int)item!["port"]! == f.Service.Port);

        // Main's own port is refused.
        Refused(await f.Ctl(owner, $"node preview {f.Port}"));

        var removed = Ok(await f.Ctl(owner, $"node preview {f.Service.Port} --remove"));
        Assert.True((bool)removed["removed"]!);
        Assert.False((bool)Ok(await f.Ctl(owner, $"node preview {f.Service.Port} --remove"))["removed"]!);
        using var browser = f.Browser();
        using var gone = await browser.SendAsync(Get(url + "echo"));
        Assert.Equal(HttpStatusCode.NotFound, gone.StatusCode);

        // The commands don't change native declarations; they are ctl commands of Node tools.
        Assert.DoesNotContain(
            f.Manager.ToolRegistry.ModelDefinitions(),
            definition => (string?)definition!["name"] is "port_list" or "port_preview"
        );
        Assert.Contains(f.Manager.ToolRegistry.NodeDefinitions("fixture/svc"), definition => (string?)definition!["name"] == "port_preview");
        Assert.DoesNotContain(f.Manager.ToolRegistry.NodeDefinitions("fixture/fsonly"), definition => (string?)definition!["name"] == "port_preview");
    }

    [Fact]
    public async Task Ports_and_previews_are_authorized_as_Node_tools_of_their_target_Node()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create();
        var owner = await f.Owner();
        Ok(await f.Ctl(owner, "agent create confined --no-create-main-session"));
        var confined = await f.Owner("confined");
        var port = f.Service.Port;
        var commands = new Func<string, string[]>(node =>
            [$"node ports {node}", $"node preview {port} --node-id {node}"]);

        // Node tools only on fixture/svc: neither master nor the sibling Node.
        await f.Manager.SetAgentRulesAsync(
            "confined",
            JsonNode.Parse("""
                [
                  {"tool": {"source": "node"}, "node": "fixture/svc", "action": "allow"},
                  {"tool": {"source": "node"}, "action": "deny"}
                ]
                """)!.AsArray()
        );
        foreach (var command in commands("master").Concat(commands("fixture/svc2")))
            Refused(await f.Ctl(confined, command));
        foreach (var command in commands("fixture/svc"))
            Ok(await f.Ctl(confined, command));

        // File tools on master are not Node tools in general; the node builtin's actions
        // aren't either.
        await f.Manager.SetAgentRulesAsync(
            "confined",
            JsonNode.Parse("""
                [
                  {"tool": {"source": "node", "name": "read"}, "node": "master", "action": "allow"},
                  {"tool": {"source": "node", "name": "write"}, "node": "master", "action": "allow"},
                  {"tool": {"source": "builtin", "name": "node"}, "action": "allow"},
                  {"tool": {"source": "node"}, "action": "deny"}
                ]
                """)!.AsArray()
        );
        foreach (var command in commands("master").Concat(commands("fixture/svc")))
            Refused(await f.Ctl(confined, command));
        Assert.Single(
            (await f.Api.GetFromJsonAsync<JsonObject>("/api/previews"))!["previews"]!.AsArray()
        );

        // The global policy governs the same identity.
        await f.Manager.SetAgentRulesAsync("confined", new JsonArray());
        await f.Manager.Authorization.InstallAsync(
            System.Text.Encoding.UTF8.GetBytes("version: 1\nrules: [{tool: {source: node, name: port_preview}, node: master, action: deny}]\n"),
            default
        );
        Refused(await f.Ctl(confined, $"node preview {port}"));
        Ok(await f.Ctl(confined, "node ports"));
        Ok(await f.Ctl(confined, $"node preview {port} --node-id fixture/svc"));
    }
}
