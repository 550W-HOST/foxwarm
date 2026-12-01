using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using ModelContextProtocol.Client;
using SdkClient = ModelContextProtocol.Client.McpClient;

namespace Foxwarm.Tests;

public sealed class InboundSkillRunGrantTests
{
    [Fact]
    public async Task A_real_Main_runs_the_local_skill_through_Monty_and_a_real_CLI_Node_for_one_MCP_connection()
    {
        if (!MontyWorker.IsSupported || !OperatingSystem.IsLinux())
            return;
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        var state = Path.Combine(data, "state");
        Directory.CreateDirectory(state);
        Directory.CreateDirectory(work);
        await File.WriteAllTextAsync(
            Path.Combine(state, "config.yaml"),
            InboundMcpFixture.App().ToJsonString()
        );
        await File.WriteAllTextAsync(
            Path.Combine(state, "models.yaml"),
            "{\"default\":\"local\",\"providers\":{\"local\":{\"providerType\":\"openai-responses\",\"baseUrl\":\"http://127.0.0.1:1\",\"models\":[\"wire\"]}}}"
        );
        await File.WriteAllTextAsync(
            Path.Combine(state, "tool-authorization.yaml"),
            SkillRunGrantTests.Policy
        );
        var config = new ModelConfiguration(data);
        var settings = new HttpServerSettings(
            0,
            InboundMcpFixture.Admin,
            "127.0.0.1",
            new("http://127.0.0.1", "", "/", false),
            false
        );
        await using var host = await MainHost.CreateAsync([], data, work, config, settings, null);
        await host.App.StartAsync();
        var url = host
            .App.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!
            .Addresses.Single();
        await host.Sessions.CreateAgentAsync("runner", createMainSession: false);
        var runner = await host.Sessions.CreateNamedAsync("runner", "main", null, null);
        var skill = SkillRunGrantTests.InstallSkill(
            host.Sessions,
            runner,
            """
            print('execution-only output')
            result = call_tool('node:grant-cli/exec', {'summary': 'Read a synthetic value', 'command': 'printf node-synthetic-value'})
            print(result['output'])
            success = 'node-synthetic-value' in result['output']
            answer = ask_agent('Continue the probe?')
            return {'probe': success, 'answered': answer == 'yes'}
            """,
            argsSchema: "  args:\n    type: object\n    properties:\n      kind: {type: string, enum: [probe, summary]}\n"
        );
        var credentials = host.Sessions.Nodes.Registry.Create("grant-cli");
        var nodeRoot = Path.Combine(temp.Path, "cli");
        Directory.CreateDirectory(Path.Combine(nodeRoot, "agents", "runner"));
        var cli = new ProcessStartInfo(
            Environment.GetEnvironmentVariable("DOTNET_HOST_PATH") ?? "dotnet"
        )
        {
            UseShellExecute = false,
            WorkingDirectory = nodeRoot,
        };
        foreach (
            var arg in new[]
            {
                typeof(NodeClient).Assembly.Location,
                "--host",
                url,
                "--id",
                "grant-cli",
                "--auth-token",
                credentials["authToken"]!.GetValue<string>(),
                "--credentials-file",
                Path.Combine(nodeRoot, "credentials.json"),
                "--no-local-trigger",
            }
        )
            cli.ArgumentList.Add(arg);
        cli.Environment.Remove("FOXWARM_AGENT_DIR");
        cli.Environment["FOXWARM_AGENTS_DIR"] = Path.Combine(nodeRoot, "agents");
        var online = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void Ready()
        {
            if (host.Sessions.Nodes.Online("grant-cli"))
                online.TrySetResult();
        }
        using var node = Process.Start(cli)!;
        host.Sessions.Nodes.Changed += Ready;
        try
        {
            Ready();
            await online.Task.WaitAsync(TimeSpan.FromSeconds(15));
            await using var client = await Connect();
            await using var other = await Connect();
            var invalid = SkillRunGrantTests.Invocation();
            invalid["args"] = new JsonObject { ["kind"] = "unexpected" };
            var invalidReply = await InboundMcpFixture.ConcreteAsync(
                client,
                "builtin:run_skill",
                invalid
            );
            Assert.True(invalidReply["isError"]!.GetValue<bool>());
            var error = invalidReply["structuredContent"]!.AsObject();
            Assert.Equal("invalid_skill_arguments", error.FailureCode());
            var message = error.FailureMessage();
            Assert.Contains("`args.kind` must be one of \"probe\", \"summary\".", message);
            Assert.Contains("ctl skill run probe --grant probe --help", message);
            Assert.DoesNotContain("execution-only output", invalidReply.ToJsonString());
            var started = await InboundMcpFixture.CallAsync(
                client,
                "ctl",
                new() { ["command"] = "skill run probe --grant probe" }
            );
            var paused = started["structuredContent"]?.AsObject();
            Assert.True(SessionWait.Text(paused?["status"]) == "waiting", started.ToJsonString());
            Assert.Equal("Continue the probe?", SessionWait.Text(paused!["question"]));
            Assert.DoesNotContain("execution-only output", started.ToJsonString());
            var id = SessionWait.Text(paused["runId"])!;
            var reads = new JsonObject { ["runId"] = id };
            var next = new JsonObject
            {
                ["runId"] = id,
                ["continuationId"] = paused["continuationId"]!.DeepClone(),
                ["input"] = "yes",
            };
            foreach (
                var (tool, call) in new[]
                {
                    ("get_toolscript_run", reads),
                    ("continue_script", next),
                }
            )
            {
                var denied = await InboundMcpFixture.ConcreteAsync(
                    other,
                    "builtin:" + tool,
                    (JsonObject)call.DeepClone()
                );
                var missingArgs = (JsonObject)call.DeepClone();
                missingArgs["runId"] = "tsr_grant_0_00000000";
                var missing = await InboundMcpFixture.ConcreteAsync(
                    other,
                    "builtin:" + tool,
                    missingArgs
                );
                Assert.True(denied["isError"]!.GetValue<bool>());
                Assert.True(JsonNode.DeepEquals(denied, missing));
                Assert.Equal(
                    "Granted run is unavailable.",
                    SessionWait.Text(denied["content"]?[0]?["text"])
                );
            }
            var resumed = await InboundMcpFixture.ConcreteAsync(
                client,
                "builtin:continue_script",
                (JsonObject)next.DeepClone()
            );
            var diagnostic = await host.Sessions.ToolScript.Store.ReadAsync(id, default);
            Assert.True(
                resumed["structuredContent"]?["result"]?["probe"]?.GetValue<bool>() == true,
                resumed.ToJsonString() + "\n" + SessionWait.Text(diagnostic?["stdout"])
            );
            Assert.True(
                resumed["structuredContent"]?["result"]?["answered"]?.GetValue<bool>() == true
            );
            var polled = await InboundMcpFixture.ConcreteAsync(
                client,
                "builtin:get_toolscript_run",
                (JsonObject)reads.DeepClone()
            );
            Assert.True(
                JsonNode.DeepEquals(resumed["structuredContent"], polled["structuredContent"])
            );
            var record = await host.Sessions.ToolScript.Store.ReadAsync(id, default);
            Assert.Equal("runner/main", SessionWait.Text(record!["ownerSessionId"]));
            Assert.Equal(
                "alpha",
                SessionWait.Text(record["skillRunGrant"]?["requester"]?["externalId"])
            );
            var binding = SessionWait.Text(record["skillRunGrant"]?["requester"]?["contextId"]);
            Assert.NotNull(binding);
            await host.Sessions.Activity.PendingDirect.WaitAsync(TimeSpan.FromSeconds(10));
            var entries = ActivityIndexTests.Items(
                host.Sessions.Activity.Query(new ActivityQuery(Kind: "all"))
            );
            Assert.DoesNotContain(
                entries,
                row => SessionWait.Text(row["origin"]) == "grant-request"
            );
            foreach (var tool in new[] { "run_skill", "continue_script", "get_toolscript_run" })
            {
                var inbound = Assert.Single(
                    entries,
                    row =>
                        SessionWait.Text(row["origin"]) == "external-mcp"
                        && SessionWait.Text(row["tool"]) == tool
                        && SessionWait.Text(row["outcome"]) == "ok"
                );
                var metadata = inbound["refs"]?["skillRunGrant"];
                Assert.Equal("probe", SessionWait.Text(metadata?["grantId"]));
                Assert.Equal("runner/main", SessionWait.Text(metadata?["runAs"]));
                Assert.Equal(binding, SessionWait.Text(metadata?["requester"]?["contextId"]));
            }
            // The background path outlasts a request's ordinary 15-second waiting period.
            await File.WriteAllTextAsync(
                Path.Combine(skill, "scripts", "run.py"),
                "import time\nprint('private')\ntime.sleep(16)\nreturn 'safe'\n"
            );
            var background = SkillRunGrantTests.Invocation();
            background["mode"] = "background";
            var receipt = (
                await InboundMcpFixture.ConcreteAsync(client, "builtin:run_skill", background)
            )["structuredContent"]!;
            Assert.Equal("running", SessionWait.Text(receipt["status"]));
            var backgroundId = SessionWait.Text(receipt["runId"])!;
            var until = DateTimeOffset.UtcNow.AddSeconds(10);
            while (true)
            {
                var poll = await InboundMcpFixture.ConcreteAsync(
                    client,
                    "builtin:get_toolscript_run",
                    new() { ["runId"] = backgroundId }
                );
                if (SessionWait.Text(poll["structuredContent"]?["status"]) == "completed")
                {
                    Assert.Equal("safe", SessionWait.Text(poll["structuredContent"]?["result"]));
                    Assert.False(poll["structuredContent"]!.AsObject().ContainsKey("stdout"));
                    break;
                }
                Assert.True(DateTimeOffset.UtcNow < until, poll.ToJsonString());
                await Task.Delay(100);
            }
        }
        finally
        {
            host.Sessions.Nodes.Changed -= Ready;
            if (!node.HasExited)
                node.Kill(entireProcessTree: true);
            await node.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(15));
        }

        async Task<SdkClient> Connect() =>
            await SdkClient.CreateAsync(
                new HttpClientTransport(
                    new()
                    {
                        Endpoint = new Uri(url + "/mcp"),
                        TransportMode = HttpTransportMode.StreamableHttp,
                        AdditionalHeaders = new Dictionary<string, string>
                        {
                            ["Authorization"] = "Bearer " + InboundMcpFixture.Alpha,
                        },
                    }
                ),
                new McpClientOptions { ProtocolVersion = "2025-11-25" }
            );
    }
}
