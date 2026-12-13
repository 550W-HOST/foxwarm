using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Inbound MCP `ctl` is the ctl grammar over the existing wrappers, used by the official C# SDK
// over real HTTP: the same results, external default-deny policy and activity records.
public sealed class InboundMcpCtlTests
{
    private static Task<JsonObject> Ctl(
        ModelContextProtocol.Client.McpClient client,
        string command,
        JsonObject? values = null
    ) =>
        InboundMcpFixture.CallAsync(
            client,
            "ctl",
            values is null
                ? new JsonObject { ["command"] = command }
                : new JsonObject { ["command"] = command, ["values"] = values }
        );

    private static string Text(JsonObject result) =>
        result["content"]![0]!["text"]!.GetValue<string>();

    private static bool Failed(JsonObject result) => result["isError"]?.GetValue<bool>() == true;

    [Fact]
    public async Task Ctl_runs_external_commands_through_the_wrappers_under_external_policy()
    {
        await using var f = await InboundMcpFixture.CreateAsync(allow: false);
        await f.PolicyAsync(
            "version: 1\nrules:\n  - id: selected-read\n    action: allow\n    match:\n      externalId: alpha\n      tool: {source: builtin, name: view_session}\n      args: {sessionId: "
                + f.Target.Id
                + "}\n"
        );
        await ForkClearLifecycleTests.AppendAsync(
            f.Target,
            Enumerable.Range(1, 3).Select(n => VectorFixture.Message("line-" + n, "user")).ToArray()
        );
        await using var client = await f.ClientAsync();

        var tools = await client.ListToolsAsync();
        Assert.Equal(InboundMcpFixture.ToolNames, tools.Select(tool => tool.Name).ToArray());

        // Help lists external commands the policy may allow; denied capabilities and model-only
        // commands are absent.
        var help = await Ctl(client, "help");
        Assert.False(Failed(help), help.ToJsonString());
        Assert.Contains("session", Text(help));
        Assert.Contains("exec", Text(help));
        Assert.DoesNotContain("memory", Text(help));
        Assert.DoesNotContain("timer", Text(help));
        var sessionHelp = Text(await Ctl(client, "session --help"));
        Assert.Contains("session view", sessionHelp);
        Assert.DoesNotContain("session list", sessionHelp);
        Assert.DoesNotContain("session send", sessionHelp);
        Assert.DoesNotContain("ctl ", Text(await Ctl(client, "session view --help")));

        // The same read as the wrapper, through the same owner.
        var wrapper = await InboundMcpFixture.CallAsync(
            client,
            "foxwarm_session",
            new JsonObject { ["action"] = "read", ["sessionId"] = f.Target.Id, ["count"] = 2 }
        );
        var read = await Ctl(client, "session view @id --count 2", new JsonObject { ["id"] = f.Target.Id });
        Assert.False(Failed(read), read.ToJsonString());
        Assert.Equal(wrapper["structuredContent"]!.ToJsonString(), read["structuredContent"]!.ToJsonString());

        // Policy denial is the wrapper's own result.
        var deniedWrapper = await InboundMcpFixture.CallAsync(
            client,
            "foxwarm_session",
            new JsonObject { ["action"] = "list" }
        );
        var denied = await Ctl(client, "session list");
        Assert.True(Failed(denied));
        Assert.Equal(Text(deniedWrapper), Text(denied));
        Assert.True(Failed(await Ctl(client, "session send " + f.Target.Id + " hello")));

        // Parse errors show the external usage; model commands and parameters do not exist here.
        var missing = await Ctl(client, "session view");
        Assert.True(Failed(missing));
        Assert.Contains("Usage: session view <session-id>", Text(missing));
        Assert.Contains("Unknown command `memory read`.", Text(await Ctl(client, "memory read MEMORY.md")));
        Assert.Contains("Unknown command `node copy`", Text(await Ctl(client, "node copy a b c d")));
        // session list is denied here: any error of it reports the command as unavailable.
        Assert.StartsWith(
            "`session list` is not available to this connection.",
            Text(await Ctl(client, "session list --query x"))
        );
        Assert.Equal(
            "Unknown option `--query`.",
            Assert.IsType<CtlError>(
                CtlParser.Parse(new JsonObject { ["command"] = "session list --query x" }, "external")
            ).Message
        );
        Assert.True(
            Failed(
                await InboundMcpFixture.CallAsync(
                    client,
                    "ctl",
                    new JsonObject { ["command"] = "help", ["valuesJson"] = "{}" }
                )
            )
        );
        Assert.True(Failed(await Ctl(client, "help @x", new JsonObject { ["x"] = 1 })));
    }
}
