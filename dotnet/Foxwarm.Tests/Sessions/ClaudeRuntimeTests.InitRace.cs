using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Claude Code reports its tool surface on stdio and makes Foxwarm tool calls over HTTP. These
// tests deliver the HTTP call before the driver has read the report.
public sealed partial class ClaudeRuntimeTests
{
    private static string Bearer(JsonObject session) =>
        session["params"]!["mcpServers"]![0]!["headers"]![0]!["value"]!.GetValue<string>();

    // Wraps the run's tool callback. Each call whose callback is still pending when it returns
    // (it waits inside Foxwarm for admission) releases the semaphore once, so a test knows the
    // HTTP call has reached the server before it sends the report the call waits for.
    private static SemaphoreSlim WaitingCalls(AcpRuntimeFixture f, JsonObject session)
    {
        var run = f.Main.Manager.RuntimeCredentials.Authenticate(
            Bearer(session)["Bearer ".Length..]
        )!;
        var original = run.Call!;
        var waiting = new SemaphoreSlim(0);
        run.Call = (name, args, token) =>
        {
            var pending = original(name, args, token);
            if (!pending.IsCompleted)
                waiting.Release();
            return pending;
        };
        return waiting;
    }

    private static async Task WaitingAsync(SemaphoreSlim waiting, int count = 1)
    {
        for (var i = 0; i < count; i++)
            Assert.True(
                await waiting.WaitAsync(TimeSpan.FromSeconds(5)),
                "The tool call was decided without waiting for the init report."
            );
    }

    [Fact]
    public async Task Concurrent_calls_waiting_for_a_repeated_init_report_each_run_once()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var files = Enumerable
            .Range(0, 3)
            .Select(i => Path.Combine(f.Main.Manager.AgentDirectory("main"), $"effect-{i}.txt"))
            .ToArray();
        await f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                var (session, mcp) = await peer.OpenAsync(id, "0.115.1");
                var prompt = await peer.NextAsync("session/prompt");
                var waiting = WaitingCalls(f, session);
                var calls = files
                    .Select(path =>
                        InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(path, "once"))
                    )
                    .ToArray();
                await WaitingAsync(waiting, files.Length);
                Assert.All(files, path => Assert.False(File.Exists(path)));
                await peer.ClaudeInitAsync(id);
                await peer.ClaudeInitAsync(id);
                foreach (var result in await Task.WhenAll(calls).WaitAsync(TimeSpan.FromSeconds(5)))
                    Assert.NotEqual(true, result["isError"]?.GetValue<bool>());
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        Assert.Equal(
            3,
            f.Owner.Entry.Snapshot()
                .History.Materialize()
                .Count(row => row["role"]!.GetValue<string>() == "tool")
        );
        foreach (var path in files)
            Assert.Equal("once", await File.ReadAllTextAsync(path));
    }

    [Fact]
    public async Task A_refused_call_interrupts_a_turn_that_then_ends_without_output()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "no-effect.txt");
        JsonObject? refused = null;
        var previous = AcpSessionDriver.ToolSurfaceWait;
        AcpSessionDriver.ToolSurfaceWait = TimeSpan.FromMilliseconds(300);
        try
        {
            await f.RunAsync(
                "input",
                async peer =>
                {
                    var (_, mcp) = await peer.OpenAsync(ContextName(peer), "0.115.1");
                    var prompt = await peer.NextAsync("session/prompt");
                    refused = await InboundMcpFixture.CallAsync(
                        mcp,
                        "ctl",
                        WriteCall(output, "no")
                    );
                    await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
                }
            );
        }
        finally
        {
            AcpSessionDriver.ToolSurfaceWait = previous;
        }
        Assert.True(refused!["isError"]?.GetValue<bool>());
        Assert.Contains("before reporting its tool configuration", refused.ToJsonString());
        Assert.False(File.Exists(output));
        Assert.Contains("did not report its tool configuration", f.Failure);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
    }

    [Fact]
    public async Task An_aborted_request_and_Stop_each_end_a_waiting_call()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(claude: true);
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "absent.txt");
        var stopReady = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var stopped = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var running = f.RunAsync(
            "input",
            async peer =>
            {
                var id = ContextName(peer);
                var (session, mcp) = await peer.OpenAsync(id, "0.115.1");
                await peer.NextAsync("session/prompt");
                var server = session["params"]!["mcpServers"]![0]!;
                var run = f.Main.Manager.RuntimeCredentials.Authenticate(
                    Bearer(session)["Bearer ".Length..]
                )!;
                var original = run.Call!;
                var entered = new TaskCompletionSource(
                    TaskCreationOptions.RunContinuationsAsynchronously
                );
                var aborted = new TaskCompletionSource(
                    TaskCreationOptions.RunContinuationsAsynchronously
                );
                var count = 0;
                run.Call = async (name, args, token) =>
                {
                    var number = Interlocked.Increment(ref count);
                    var pending = original(name, args, token);
                    if (!pending.IsCompleted)
                        (number == 1 ? entered : stopReady).TrySetResult();
                    try
                    {
                        return await pending;
                    }
                    catch (OperationCanceledException) when (token.IsCancellationRequested)
                    {
                        (number == 1 ? aborted : stopped).TrySetResult();
                        throw;
                    }
                };
                using var client = new HttpClient();
                client.DefaultRequestHeaders.Authorization = AuthenticationHeaderValue.Parse(
                    Bearer(session)
                );
                client.DefaultRequestHeaders.Accept.ParseAdd("application/json, text/event-stream");
                var message = new JsonObject
                {
                    ["jsonrpc"] = "2.0",
                    ["method"] = "tools/call",
                    ["id"] = "aborted",
                    ["params"] = new JsonObject
                    {
                        ["name"] = "ctl",
                        ["arguments"] = WriteCall(output, "no"),
                    },
                };
                using var abort = new CancellationTokenSource();
                var request = client.PostAsync(
                    server["url"]!.GetValue<string>(),
                    new StringContent(message.ToJsonString(), Encoding.UTF8, "application/json"),
                    abort.Token
                );
                await entered.Task.WaitAsync(TimeSpan.FromSeconds(5));
                abort.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(async () => await request);
                await aborted.Task.WaitAsync(TimeSpan.FromSeconds(5));
                try
                {
                    await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "no"));
                }
                catch (Exception) when (stopped.Task.IsCompleted) { }
            }
        );
        await stopReady.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await new SessionRuntime(f.Main.Manager).StopAsync(f.Owner.Id);
        await stopped.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await running;
        Assert.False(File.Exists(output));
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
    }
}
