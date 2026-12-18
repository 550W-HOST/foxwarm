using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// The hooks on real Main paths: tool dispatch and its rules, model attempts against a stub
// provider, and Session messages, each reported once to a live Overview subscriber.
public sealed class OverviewHookTests
{
    private static string Kind(JsonObject value) =>
        value["kind"]!.GetValue<string>()
        + (value["phase"] is { } phase ? "/" + phase.GetValue<string>() : "");

    private static Task<TurnToolExecution> Call(
        ScriptFixture f,
        string id,
        string name,
        JsonObject args
    ) =>
        f.Tools.ExecuteAttributedAsync(
            new JsonObject
            {
                ["id"] = id,
                ["name"] = name,
                ["args"] = args,
            },
            CancellationToken.None
        );

    [Fact]
    public async Task Tool_calls_report_dispatch_asks_and_denials_with_their_rules()
    {
        await using var f = await ScriptFixture.Create();
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                """
                version: 1
                rules:
                  - id: confirm-write
                    action: ask
                    tool: {source: node, name: write}
                  - id: no-edit
                    action: deny
                    tool: {source: node, name: edit}
                """
            ),
            CancellationToken.None
        );
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(f.Manager.Overview);
        await sink.TypeAsync("overview-snapshot");

        var write = Call(
            f,
            "call-write",
            "write",
            new JsonObject { ["filePath"] = "note.txt", ["content"] = "payload" }
        );
        var asked = await sink.EventsAsync(events =>
            events.Any(value => Kind(value) == "ask/start")
        );
        var ask = asked.Single(value => Kind(value) == "ask/start");
        Assert.Equal(f.Owner.Id, ask["sessionId"]!.GetValue<string>());
        Assert.Equal("write", ask["tool"]!["name"]!.GetValue<string>());
        Assert.Equal("global", ask["rule"]!["layer"]!.GetValue<string>());
        Assert.Equal("confirm-write", ask["rule"]!["id"]!.GetValue<string>());
        // The pending ask is part of the in-flight state a new subscriber starts from.
        var late = new OverviewSink();
        using (late.Subscribe(f.Manager.Overview, "late"))
            Assert.Equal(
                ask["approvalId"]!.GetValue<string>(),
                (await late.TypeAsync("overview-snapshot"))["inFlight"]!["asks"]![0]![
                    "approvalId"
                ]!.GetValue<string>()
            );
        await f.Manager.DecideToolApprovalAsync(
            f.Owner,
            ask["approvalId"]!.GetValue<string>(),
            approve: true,
            note: null,
            new JsonObject { ["kind"] = "administrator" }
        );
        Assert.Null((await write.WaitAsync(TimeSpan.FromSeconds(30))).Response!["error"]);
        var edit = await Call(
            f,
            "call-edit",
            "edit",
            new JsonObject
            {
                ["filePath"] = "note.txt",
                ["oldText"] = "payload",
                ["newText"] = "changed",
            }
        );
        Assert.NotNull(edit.Response!["error"]);
        var read = await Call(f, "call-read", "read", new JsonObject { ["filePath"] = "note.txt" });
        Assert.Null(read.Response!["error"]);

        var events = await sink.EventsAsync(events =>
            events.Count(value => Kind(value) == "tool/end") == 2
        );
        Assert.Equal(
            "ask/start ask/end tool/start tool/end deny tool/start tool/end",
            string.Join(" ", events.Select(Kind))
        );
        Assert.Equal("approved", events[1]["status"]!.GetValue<string>());
        Assert.True(events[2]["approved"]!.GetValue<bool>());
        Assert.Equal("master", events[2]["tool"]!["node"]!.GetValue<string>());
        Assert.True(events[3]["ok"]!.GetValue<bool>());
        Assert.Equal("edit", events[4]["tool"]!["name"]!.GetValue<string>());
        Assert.Equal("no-edit", events[4]["rule"]!["id"]!.GetValue<string>());
        Assert.Equal("read", events[5]["tool"]!["name"]!.GetValue<string>());
        Assert.Null(events[5]["approved"]);
        // Arguments never reach the feed.
        Assert.DoesNotContain(
            "payload",
            string.Join("", sink.Frames.Select(entry => entry.Frame.ToJsonString()))
        );
        var counters = f.Manager.Overview.Counters.Snapshot();
        Assert.Equal(2, counters["toolCalls"]!.GetValue<long>());
        Assert.Equal(1, counters["asked"]!.GetValue<long>());
        Assert.Equal(1, counters["denied"]!.GetValue<long>());
    }

    [Fact]
    public async Task Unwatched_call_sites_count_without_recording_or_allocating()
    {
        await using var f = await ScriptFixture.Create();
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                """
                version: 1
                rules:
                  - id: no-edit
                    action: deny
                    tool: {source: node, name: edit}
                """
            ),
            CancellationToken.None
        );
        var feed = f.Manager.Overview;
        Assert.False(feed.Active);
        var read = await Call(f, "call-read", "read", new JsonObject { ["filePath"] = "x.txt" });
        var edit = await Call(
            f,
            "call-edit",
            "edit",
            new JsonObject
            {
                ["filePath"] = "x.txt",
                ["oldText"] = "a",
                ["newText"] = "b",
            }
        );
        Assert.NotNull(edit.Response!["error"]);
        Assert.Equal(0, feed.QueuedSignals);
        var counters = feed.Counters.Snapshot();
        Assert.Equal(1, counters["toolCalls"]!.GetValue<long>());
        Assert.Equal(1, counters["denied"]!.GetValue<long>());
        // The dispatch call sites are these calls, with the references they already hold.
        var resolved = new ResolvedTool("read", "node", "read", new JsonObject());
        JsonNode result = read.Response!;
        for (var index = 0; index < 1000; index++)
            feed.ToolEnded(feed.ToolStarted(f.Owner, resolved, false), result);
        var before = GC.GetAllocatedBytesForCurrentThread();
        for (var index = 0; index < 10_000; index++)
        {
            feed.ToolEnded(feed.ToolStarted(f.Owner, resolved, false), result);
            feed.ToolDenied(f.Owner.Id, resolved, null);
        }
        var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
        // A minute boundary during the loop allocates one counter bucket.
        Assert.True(allocated < 256, $"Unwatched call sites allocated {allocated} bytes.");
        Assert.Equal(0, feed.QueuedSignals);
    }

    [Fact]
    public async Task Moved_and_deleted_Sessions_leave_the_active_rows()
    {
        await using var f = await ScriptFixture.Create();
        var peer = await f.Manager.CreateNamedAsync("main", "peer", null, null);
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(f.Manager.Overview);
        await sink.TypeAsync("overview-snapshot");
        bool Row(JsonObject frame, string id, bool active) =>
            (frame["sessions"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Any(row =>
                    row["id"]!.GetValue<string>() == id && row["active"]!.GetValue<bool>() == active
                );
        // Queued input keeps the Session active without running a turn.
        await f.Manager.SendAsync(f.Owner, peer.Id, "queued", trigger: false);
        var original = peer.Id;
        await sink.WaitAsync(frame => Row(frame, original, true));
        await f.Manager.MoveIdentityAsync(peer, new JsonObject { ["newSessionId"] = "moved" });
        Assert.NotEqual(original, peer.Id);
        await sink.WaitAsync(frame => Row(frame, original, false));
        var moved = peer.Id;
        await sink.WaitAsync(frame => Row(frame, moved, true));
        await f.Manager.DeleteAsync(moved);
        await sink.WaitAsync(frame => Row(frame, moved, false));
    }

    [Fact]
    public async Task Session_messages_and_task_notices_report_both_ends()
    {
        await using var f = await ScriptFixture.Create();
        var peer = await f.Manager.CreateNamedAsync("main", "peer", null, null);
        peer.Registry.TriggerOverride = _ => Task.CompletedTask;
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(f.Manager.Overview);
        await sink.TypeAsync("overview-snapshot");
        await f.Manager.SendAsync(f.Owner, peer.Id, "hello peer");
        var events = await sink.EventsAsync(events =>
            events.Any(value => Kind(value) == "message")
        );
        var message = events.Single(value => Kind(value) == "message");
        Assert.Equal(peer.Id, message["sessionId"]!.GetValue<string>());
        Assert.Equal(f.Owner.Id, message["from"]!.GetValue<string>());
        Assert.Null(message["taskId"]);
        Assert.DoesNotContain("hello peer", message.ToJsonString());
        var rows = sink.Of("overview-delta")
            .SelectMany(frame => (frame["sessions"] as JsonArray ?? []).OfType<JsonObject>())
            .ToArray();
        Assert.Contains(
            rows,
            row =>
                row["id"]!.GetValue<string>() == peer.Id
                && row["agent"]!.GetValue<string>() == "main"
        );
    }

    [Fact]
    public async Task Model_attempts_report_start_first_output_failure_retry_and_success()
    {
        using var temp = new TempDirectory();
        var calls = 0;
        // The answer waits until the test has seen the Session's row go active.
        var answering = new TaskCompletionSource(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var builder = WebApplication.CreateSlimBuilder();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        await using var provider = builder.Build();
        provider.MapPost(
            "/v1/responses",
            async (HttpContext context) =>
            {
                if (Interlocked.Increment(ref calls) == 1)
                {
                    context.Response.StatusCode = 500;
                    await context.Response.WriteAsync("{\"error\":{\"message\":\"temporary\"}}");
                    return;
                }
                await answering.Task.WaitAsync(TimeSpan.FromSeconds(30));
                var answer = new JsonObject
                {
                    ["type"] = "message",
                    ["role"] = "assistant",
                    ["phase"] = "final_answer",
                    ["status"] = "completed",
                    ["content"] = new JsonArray(
                        new JsonObject { ["type"] = "output_text", ["text"] = "hello" }
                    ),
                };
                string Sse(JsonObject frame) => "data: " + frame.ToJsonString() + "\n\n";
                context.Response.ContentType = "text/event-stream";
                await context.Response.WriteAsync(
                    Sse(
                        new JsonObject
                        {
                            ["type"] = "response.output_text.delta",
                            ["output_index"] = 0,
                            ["content_index"] = 0,
                            ["delta"] = "hello",
                        }
                    )
                        + Sse(
                            new JsonObject
                            {
                                ["type"] = "response.output_item.done",
                                ["output_index"] = 0,
                                ["item"] = answer.DeepClone(),
                            }
                        )
                        + Sse(ResponsesPrefixCommitTests.Completed(answer))
                );
            }
        );
        await provider.StartAsync();
        var baseUrl = provider.Urls.Single() + "/v1";
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        File.WriteAllText(Path.Combine(temp.Path, "state", "config.yaml"), "{}");
        File.WriteAllText(
            Path.Combine(temp.Path, "state", "models.yaml"),
            new JsonObject
            {
                ["default"] = "stub/m",
                ["providers"] = new JsonObject
                {
                    ["stub"] = new JsonObject
                    {
                        ["providerType"] = "openai-responses",
                        ["baseUrl"] = baseUrl,
                        ["models"] = new JsonArray("m"),
                        ["apiKey"] = "synthetic",
                        ["retryIntervalsMs"] = new JsonArray(10),
                    },
                },
            }.ToJsonString()
        );
        var configuration = new ModelConfiguration(temp.Path);
        await using var manager = new SessionManager(
            temp.Path,
            Path.Combine(temp.Path, "work"),
            new ResponsesClientOptions(new Uri(baseUrl), "m", "stub/m", "", "", 713),
            configuration.Models
        );
        await manager.LoadMainHostAsync();
        var hosted = await manager.CreateNamedAsync("main", "turn", null, null);
        hosted.Registry.TriggerOverride = _ => Task.CompletedTask;
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(manager.Overview);
        var snapshot = await sink.TypeAsync("overview-snapshot");
        var models = snapshot["topology"]!["models"]!;
        Assert.Equal("stub/m", models["default"]!.GetValue<string>());
        Assert.Equal("stub", models["providers"]![0]!["key"]!.GetValue<string>());

        bool Row(JsonObject frame, bool active) =>
            (frame["sessions"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .Any(row =>
                    row["id"]!.GetValue<string>() == hosted.Id
                    && row["active"]!.GetValue<bool>() == active
                );
        await hosted.Registry.Ingress.EnqueueAsync(hosted.Id, QueueItem.UserText("say hello"));
        var processing = hosted.Registry.Runner.ProcessQueueAsync(hosted.Id);
        // Rows are read at each flush, at most every 250 ms, so a turn that ends inside one
        // interval reaches clients only as its events and an idle row. Held, the turn is still
        // running at a flush and its row is delivered active.
        await sink.WaitAsync(frame => Row(frame, active: true));
        var answered = sink.Frames.Length;
        answering.SetResult();
        await processing;
        Assert.Null(hosted.Entry.LastBackgroundProcessorFailure);

        var events = await sink.EventsAsync(events =>
            events.Count(value => Kind(value) == "model/end") >= 2
        );
        var turn = events
            .Where(value => Kind(value) == "model/start")
            .Where(value => value["purpose"]!.GetValue<string>() == "normal-turn")
            .Select(value => value["id"]!.GetValue<long>())
            .ToHashSet();
        var sequence = events
            .Where(value => value["id"] is { } id && turn.Contains(id.GetValue<long>()))
            .ToArray();
        Assert.Equal(
            "model/start model/end model/start model/first model/end",
            string.Join(" ", sequence.Select(Kind))
        );
        Assert.Equal(hosted.Id, sequence[0]["sessionId"]!.GetValue<string>());
        Assert.Equal("stub/m", sequence[0]["model"]!.GetValue<string>());
        Assert.Equal("stub", sequence[0]["provider"]!.GetValue<string>());
        Assert.Equal(1, sequence[0]["attempt"]!.GetValue<int>());
        Assert.Equal("error", sequence[1]["outcome"]!.GetValue<string>());
        Assert.Equal("500", sequence[1]["status"]!.GetValue<string>());
        Assert.True(sequence[1]["retry"]!.GetValue<bool>());
        Assert.Equal(2, sequence[2]["attempt"]!.GetValue<int>());
        Assert.Equal("ok", sequence[4]["outcome"]!.GetValue<string>());
        Assert.DoesNotContain(
            "say hello",
            string.Join("", sink.Frames.Select(entry => entry.Frame.ToJsonString()))
        );
        // After the turn the Session's row goes idle.
        await sink.WaitAsync(frame => Row(frame, active: false), answered);
        var counters = manager.Overview.Counters.Snapshot();
        Assert.Equal(1, counters["providerErrors"]!.GetValue<long>());
        await provider.StopAsync();
    }
}
