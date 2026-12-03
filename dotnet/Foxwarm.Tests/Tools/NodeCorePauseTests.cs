using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;

namespace Foxwarm.Tests;

// Pause: the admission gate refuses new work before any effect, foreground execs move to the
// background through the existing registration path, Main's stop is still honored, the
// connection closes with 1000 "Paused on this computer", and completions queued while paused
// are delivered after Resume.
public sealed class NodeCorePauseTests
{
    private static async Task<List<JsonObject>> Frames(NodeCoreSocket socket, int count)
    {
        var frames = new List<JsonObject>();
        while (frames.Count < count)
            frames.Add(await socket.Next(15));
        return frames;
    }

    private static string Type(JsonObject frame) => frame["type"]!.ToString();

    [Fact]
    public async Task Pause_drains_refuses_before_effect_closes_and_delivers_queued_completions_after_resume()
    {
        if (!OperatingSystem.IsLinux())
            return; // The test host starts detached commands with util-linux setsid.
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        await using var host = new NodeCoreClient(peer.Url, temp.Path).Start();
        var first = await peer.Accept();
        await first.Register();
        var marker = Path.Combine(temp.Path, "finished-while-paused");
        await first.Send(
            NodeCoreActivityTests.ExecCall(
                "call-calm",
                "calm-bay",
                $"sleep 2; touch '{marker}'; echo finished-while-paused"
            )
        );
        await first.Send(NodeCoreActivityTests.ExecCall("call-bold", "bold-fox", "sleep 30"));
        await host.Until(() => host.Client.Activity().Execs.Count == 2 ? "" : null);

        var hold = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        host.Client.PauseClosing = () => hold.Task;
        var pausing = host.Client.Pause();

        // Both running foreground execs are handed to the background, as at their timeout.
        var handoff = await Frames(first, 4);
        Assert.Equal(
            ["bold-fox", "calm-bay"],
            handoff
                .Where(frame => Type(frame) == "remote_exec_background")
                .Select(frame => frame["execId"]!.ToString())
                .Order(StringComparer.Ordinal)
        );
        var receipts = handoff.Where(frame => Type(frame) == "tool_call_response").ToArray();
        Assert.Equal(2, receipts.Length);
        Assert.All(
            receipts,
            receipt => Assert.Contains("Still running after", NodeCoreActivityTests.Output(receipt))
        );
        Assert.All(host.Client.Activity().Execs, exec => Assert.True(exec.Background));
        Assert.Equal(NodeConnectionState.Paused, (await host.State(NodeConnectionState.Paused)).State);

        // New work is refused before any effect while the connection is still open.
        var never = Path.Combine(temp.Path, "never-written");
        await first.Send(
            new JsonObject
            {
                ["type"] = "tool_call",
                ["callId"] = "call-write",
                ["tool"] = "write",
                ["sessionId"] = "main/one",
                ["agentName"] = "main",
                ["args"] = new JsonObject { ["filePath"] = never, ["content"] = "never" },
            }
        );
        var refusedWrite = await first.Next();
        Assert.Equal("tool_call_error", Type(refusedWrite));
        Assert.Equal("node_paused", refusedWrite["error"]!["code"]!.ToString());
        Assert.Equal("node_paused: Paused on this computer", refusedWrite.FailureMessage());

        var neverRun = Path.Combine(temp.Path, "never-run");
        await first.Send(NodeCoreActivityTests.ExecCall("call-late", "late-hare", $"touch '{neverRun}'"));
        var refusedExec = await first.Next();
        Assert.Equal("tool_call_error", Type(refusedExec));
        Assert.False(refusedExec["execStarted"]!.GetValue<bool>());
        Assert.Equal("node_paused", refusedExec["error"]!["code"]!.ToString());

        await first.Send(
            new JsonObject
            {
                ["type"] = "node_service_request",
                ["requestId"] = "svc-1",
                ["service"] = "vscode-fs",
                ["operation"] = "stat",
                ["args"] = new JsonObject { ["path"] = "/" },
            }
        );
        var refusedService = await first.Next();
        Assert.Equal("node_service_error", Type(refusedService));
        Assert.Equal("Unavailable", refusedService["error"]!["code"]!.ToString());
        Assert.Equal(503, refusedService["error"]!["statusCode"]!.GetValue<int>());
        Assert.StartsWith("node_paused:", refusedService["error"]!["message"]!.ToString());

        var neverTransferred = Path.Combine(temp.Path, "never-transferred");
        await first.Send(
            new JsonObject
            {
                ["type"] = "file_write_request",
                ["transferId"] = "transfer-1",
                ["agentName"] = "main",
                ["filePath"] = neverTransferred,
                ["dataBase64"] = Convert.ToBase64String("never"u8.ToArray()),
            }
        );
        var refusedTransfer = await first.Next();
        Assert.Equal("file_transfer_error", Type(refusedTransfer));
        Assert.Equal("node_paused: Paused on this computer", refusedTransfer["error"]!.ToString());

        // Main's stop is still honored.
        await first.Send(
            new JsonObject
            {
                ["type"] = "exec_control_request",
                ["requestId"] = "stop-1",
                ["action"] = "stop",
                ["sessionId"] = "main/one",
                ["agentName"] = "main",
                ["execId"] = "bold-fox",
                ["completionCapability"] = "synthetic-grant-bold-fox",
            }
        );
        var stopped = await first.Next();
        Assert.Equal("exec_control_response", Type(stopped));
        Assert.Equal("stopped", stopped["result"]!["outcome"]!.ToString());

        hold.SetResult();
        var closed = await first.Closed.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal((WebSocketCloseStatus.NormalClosure, "Paused on this computer"), closed);
        await pausing.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(host.Client.IsPaused);
        Assert.False(File.Exists(never));
        Assert.False(File.Exists(neverRun));
        Assert.False(File.Exists(neverTransferred));

        // Reconnect stays suspended, also against a Kick.
        host.Client.Kick();
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));
        // The first command finishes while paused; its completion waits in the retry queue, and
        // it is no longer listed as running.
        await host.Until(() => File.Exists(marker) ? "" : null, 15);
        await host.Until(() => host.Client.Activity().Execs.Any(exec => exec.ExecId == "calm-bay") ? null : "", 15);
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(200)));

        host.Client.Resume();
        var second = await peer.Accept();
        await second.Register();
        var completions = new Dictionary<string, string>();
        while (completions.Count < 2)
        {
            var completion = await second.Next("session_event", 20);
            await second.Accept(completion);
            completions[completion["execId"]!.ToString()] = completion["message"]!.ToString();
        }
        Assert.StartsWith("[calm-bay] Finished: exit code 0", completions["calm-bay"]);
        Assert.Contains("finished-while-paused", completions["calm-bay"]);
        Assert.StartsWith("[bold-fox] Stopped on request: exit code 143", completions["bold-fox"]);
        await host.State(NodeConnectionState.Resumed);
    }

    [Fact]
    public async Task Pause_while_reconnecting_stays_disconnected_and_the_trigger_answers_503()
    {
        using var temp = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var state = Path.Combine(temp.Path, "state");
        await using var host = new NodeCoreClient(
            peer.Url,
            temp.Path,
            options =>
                options with
                {
                    LocalTrigger = true,
                    ReconnectDelay = _ => Timeout.InfiniteTimeSpan,
                },
            new NodePaths(temp.Path, Path.Combine(temp.Path, "agents"), state)
        ).Start();
        var socket = await peer.Accept();
        await socket.Register();
        await host.State(NodeConnectionState.Registered);
        await socket.Close(WebSocketCloseStatus.NormalClosure, "");
        await host.Line("reconnecting");

        await host.Client.Pause().WaitAsync(TimeSpan.FromSeconds(5));
        host.Client.Kick();
        Assert.True(await peer.NoConnectionWithin(TimeSpan.FromMilliseconds(500)));

        var meta = JsonNode.Parse(
            await File.ReadAllTextAsync(Path.Combine(state, "node_local_trigger.json"))
        )!;
        var token = (await File.ReadAllTextAsync(meta["tokenFile"]!.ToString())).Trim();
        using var http = new HttpClient(new HttpClientHandler { UseProxy = false });
        async Task<HttpResponseMessage> Trigger(string bearer)
        {
            using var request = new HttpRequestMessage(
                HttpMethod.Post,
                $"http://127.0.0.1:{meta["port"]}/trigger"
            );
            request.Headers.TryAddWithoutValidation("Authorization", "Bearer " + bearer);
            request.Content = new StringContent(
                "{\"sessionId\":\"main/one\",\"message\":\"hello\"}",
                Encoding.UTF8,
                "application/json"
            );
            return await http.SendAsync(request);
        }
        using (var unauthorized = await Trigger("wrong"))
            Assert.Equal(HttpStatusCode.Unauthorized, unauthorized.StatusCode);
        using (var paused = await Trigger(token))
        {
            Assert.Equal(HttpStatusCode.ServiceUnavailable, paused.StatusCode);
            Assert.Equal(
                "Paused on this computer",
                JsonNode.Parse(await paused.Content.ReadAsStringAsync())!["error"]!.ToString()
            );
        }

        host.Client.Resume();
        var next = await peer.Accept(5);
        await next.Register();
        await host.State(NodeConnectionState.Resumed);
    }
}
