using System.Text.Json.Nodes;
using Foxwarm.CliNode;

namespace Foxwarm.Tests;

// The activity observer, the local Stop and the base environment, through real detached
// commands of an in-process client.
public sealed class NodeCoreActivityTests
{
    internal static JsonObject ExecCall(
        string callId,
        string execId,
        string command,
        double timeout = 60
    ) =>
        new()
        {
            ["type"] = "tool_call",
            ["callId"] = callId,
            ["tool"] = "exec",
            ["sessionId"] = "main/one",
            ["agentName"] = "main",
            ["backgroundExecId"] = execId,
            ["completionCapability"] = "synthetic-grant-" + execId,
            ["args"] = new JsonObject { ["command"] = command, ["timeout"] = timeout },
        };

    internal static string Output(JsonObject response) =>
        response["result"] is JsonObject result
            ? result["output"]?.ToString() ?? result.ToJsonString()
            : response["result"]!.ToString();

    [Fact]
    public async Task Activity_lists_calls_and_execs_and_a_local_stop_says_stopped_on_this_computer()
    {
        if (!OperatingSystem.IsLinux())
            return; // The test host starts detached commands with util-linux setsid.
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var host = new NodeCoreClient(peer.Url, temp.Path).Start();
        var socket = await peer.Accept();
        await socket.Register();
        Assert.Empty(host.Client.Activity().Execs);

        await socket.Send(ExecCall("call-fg", "brisk-heron", "\n  sleep 30\necho never"));
        var exec = await host.Until(() =>
            host.Client.Activity().Execs.FirstOrDefault(row => row.ExecId == "brisk-heron")
        );
        Assert.Equal("sleep 30", exec.Command);
        Assert.Equal("main", exec.AgentName);
        Assert.Equal("main/one", exec.SessionId);
        Assert.Null(exec.ExternalId);
        Assert.False(exec.Background);
        Assert.False(exec.StopRequested);
        Assert.True(exec.Pid > 0);
        Assert.True(DateTimeOffset.UtcNow - exec.StartedAt < TimeSpan.FromMinutes(1));
        var call = Assert.Single(host.Client.Activity().Calls);
        Assert.Equal(("call-fg", "exec"), (call.CallId, call.Tool));

        Assert.Equal("stopped", await host.Client.StopLocally(exec));
        var response = await socket.Next("tool_call_response");
        Assert.Equal("call-fg", response["callId"]!.ToString());
        Assert.Matches("\nDuration: [^\n]+\nStopped on this computer\\.", Output(response));
        await host.Until(() => host.Client.Activity().Execs.Count == 0 && host.Client.Activity().Calls.Count == 0 ? "" : null);
        Assert.Equal("not-found", await host.Client.StopLocally(exec));
    }

    [Fact]
    public async Task Local_stop_of_a_background_command_completes_as_stopped_on_this_computer()
    {
        if (!OperatingSystem.IsLinux())
            return;
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var host = new NodeCoreClient(peer.Url, temp.Path).Start();
        var socket = await peer.Accept();
        await socket.Register();
        await socket.Send(ExecCall("call-bg", "quiet-otter", "sleep 30", timeout: 1));
        Assert.Equal("quiet-otter", (await socket.Next("remote_exec_background"))["execId"]!.ToString());
        Assert.Contains("Still running after", Output(await socket.Next("tool_call_response")));
        var exec = Assert.Single(host.Client.Activity().Execs);
        Assert.True(exec.Background);

        Assert.Equal("stopped", await host.Client.StopLocally(exec));
        var completion = await socket.Next("session_event", 15);
        await socket.Accept(completion);
        Assert.Equal("remote-exec-completion:quiet-otter", completion["eventId"]!.ToString());
        Assert.StartsWith(
            "[quiet-otter] Stopped on this computer: exit code 143",
            completion["message"]!.ToString()
        );
        await host.Until(() => host.Client.Activity().Execs.Count == 0 ? "" : null, 15);
    }

    [Fact]
    public async Task A_finished_command_awaiting_delivery_is_not_running()
    {
        if (!OperatingSystem.IsLinux())
            return;
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var host = new NodeCoreClient(peer.Url, temp.Path).Start();
        var socket = await peer.Accept();
        await socket.Register();
        await socket.Send(ExecCall("call-done", "tidy-wren", "sleep 5; echo done", timeout: 1));
        await socket.Next("tool_call_response");
        Assert.Single(host.Client.Activity().Execs);
        // The completion is sent but never accepted, so the command stays tracked.
        await socket.Next("session_event", 20);
        Assert.Empty(host.Client.Activity().Execs);
    }

    [Fact]
    public async Task Base_environment_replaces_the_process_environment_for_exec()
    {
        if (!OperatingSystem.IsLinux())
            return;
        using var temp = new TempDirectory();
        Environment.SetEnvironmentVariable("FOXWARM_NODE_CORE_PROCESS_ONLY", "process");
        await using var peer = await NodeCorePeer.Start();
        var reads = 0;
        await using var host = new NodeCoreClient(
            peer.Url,
            temp.Path,
            options =>
                options with
                {
                    BaseEnvironment = () =>
                    {
                        Interlocked.Increment(ref reads);
                        return new Dictionary<string, string>
                        {
                            ["PATH"] = Environment.GetEnvironmentVariable("PATH") ?? "/usr/bin:/bin",
                            ["FOXWARM_NODE_CORE_BASE"] = "base",
                        };
                    },
                }
        ).Start();
        var socket = await peer.Accept();
        await socket.Register();
        await socket.Send(
            ExecCall(
                "call-env",
                "tidy-wren",
                "printf '%s|%s|%s\\n' \"$FOXWARM_NODE_CORE_BASE\" \"${FOXWARM_NODE_CORE_PROCESS_ONLY-unset}\" \"$fw_agentdir\""
            )
        );
        var output = Output(await socket.Next("tool_call_response"));
        Assert.StartsWith("base|unset|" + Path.Combine(temp.Path, "agents", "main") + "\n", output);
        Assert.Equal(1, reads);
    }
}
