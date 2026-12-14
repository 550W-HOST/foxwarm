using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using SkiaSharp;

namespace Foxwarm.Tests;

// Input that arrives while an external turn runs reaches the agent in the result of its next
// Foxwarm tool call.
public sealed partial class AcpRuntimeTests
{
    private const string Finished =
        "<foxwarm-system kind=\"event\" type=\"background-process-finished\">[job] Finished: exit code 0</foxwarm-system>";

    private static Task EnqueueAsync(
        AcpRuntimeFixture f,
        string text,
        QueueDelivery delivery = QueueDelivery.Now
    ) => f.Owner.Registry.Ingress.EnqueueAsync(f.Owner.Id, QueueItem.UserText(text), delivery);

    private static string[] Texts(JsonObject result) =>
        [
            .. result["content"]!
                .AsArray()
                .Where(block => SessionWait.Text(block?["type"]) == "text")
                .Select(block => block!["text"]!.GetValue<string>()),
        ];

    private static JsonObject[] Rows(AcpRuntimeFixture f) =>
        [.. f.Owner.Entry.Snapshot().History.Materialize()];

    private static long Seq(JsonObject row) => (long)SessionWait.Number(row["__meta"]!["seq"])!;

    private static JsonObject UserRow(AcpRuntimeFixture f, string marker) =>
        Assert.Single(
            Rows(f),
            row => SessionWait.Text(row["role"]) == "user" && row.ToJsonString().Contains(marker)
        );

    [Fact]
    public async Task Input_queued_mid_turn_reaches_the_next_tool_result_once_and_is_not_resent()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        var published = new List<JsonObject>();
        var notify = f.Owner.Entry.QueueHistoryAppended;
        f.Owner.Entry.QueueHistoryAppended = (snapshot, rows) =>
        {
            lock (published)
                published.AddRange(rows);
            notify?.Invoke(snapshot, rows);
        };
        JsonObject? steered = null;
        JsonObject? later = null;
        var queued = -1;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await peer.ChunkAsync("s", "Writing.");
                await peer.ToolCallAsync("s", "c1", "mcp_foxwarm_ctl", "pending");
                await EnqueueAsync(f, "steer now");
                await f.Owner.Registry.Ingress.EnqueueAsync(
                    f.Owner.Id,
                    new QueueItem(
                        QueueItemType.Background,
                        [new JsonObject { ["system"] = Finished }]
                    )
                );
                steered = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                queued = f.Owner.Entry.Snapshot().Queue.Count;
                await peer.ToolCallAsync("s", "c1", "mcp_foxwarm_ctl", "completed", update: true);
                later = await InboundMcpFixture.CallAsync(
                    mcp,
                    "ctl",
                    WriteCall(output + ".2", "two")
                );
                await peer.ChunkAsync("s", "Done.");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal("one", await File.ReadAllTextAsync(output));
        Assert.Equal("two", await File.ReadAllTextAsync(output + ".2"));

        // The tool's own content first, then each input as the prompt would carry it, envelope
        // and native queued-input hint included.
        Assert.NotEqual(true, steered!["isError"]?.GetValue<bool>());
        // agy reads the blocks, so the agy result keeps structuredContent.
        Assert.NotNull(steered["structuredContent"]);
        var texts = Texts(steered);
        Assert.Equal(3, texts.Length);
        Assert.DoesNotContain("steer now", texts[0]);
        Assert.Equal("steer now", texts[1]);
        Assert.StartsWith(
            "<foxwarm-system kind=\"event\" type=\"background-process-finished\" queueInputHint=\"Queued input:",
            texts[2]
        );
        Assert.EndsWith("[job] Finished: exit code 0</foxwarm-system>", texts[2]);
        Assert.Equal(0, queued);
        Assert.Single(Texts(later!));
        Assert.NotNull(later!["structuredContent"]);

        // Recorded once, right after the tool exchange that carried it.
        var history = Rows(f);
        var tool = history.First(row => SessionWait.Text(row["role"]) == "tool");
        var steer = UserRow(f, "steer now");
        var finished = UserRow(f, "background-process-finished");
        Assert.Equal(Seq(tool) + 1, Seq(steer));
        Assert.Equal(Seq(tool) + 2, Seq(finished));
        Assert.Equal(
            "model",
            SessionWait.Text(history.First(row => Seq(row) == Seq(finished) + 1)["role"])
        );
        lock (published)
            Assert.Equal(
                [Seq(steer), Seq(finished)],
                published.Where(row => SessionWait.Text(row["role"]) == "user").Select(Seq).Skip(1)
            );

        // The frontier covers it, so the next prompt carries only new input.
        var checkpoint = f.Checkpoint;
        Assert.Equal("complete", checkpoint["status"]!.GetValue<string>());
        Assert.True(SessionWait.Number(checkpoint["submittedThroughSeq"]) >= Seq(finished));
        Assert.False(ExternalRuntimeState.CanContinue(f.Owner.Entry.Snapshot().AuthorityEnvelope));
        JsonObject? next = null;
        await f.RunAsync(
            "second input",
            async peer =>
            {
                await peer.OpenAsync();
                next = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(next, AcpPeerConnection.EndTurn());
            }
        );
        var input = next!["params"]!["prompt"]!.ToJsonString();
        Assert.Contains("second input", input);
        Assert.DoesNotContain("steer now", input);
        Assert.DoesNotContain("background-process-finished", input);
    }

    [Fact]
    public async Task Input_waits_while_it_would_push_a_result_past_the_agents_inline_text_limit()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var directory = f.Main.Manager.AgentDirectory("main");
        var big = Path.Combine(directory, "big.txt");
        // agy offloads a result over 10,240 bytes; this one is just under the bridge's margin.
        await File.WriteAllTextAsync(big, new string('x', 9_700));
        var first = new string('a', 3_000);
        var second = new string('b', 8_000);
        var results = new List<JsonObject>();
        var queued = new List<int>();
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await EnqueueAsync(f, first);
                await EnqueueAsync(f, second);
                JsonObject[] calls =
                [
                    CtlTestArgs.Unified(
                        new JsonObject
                        {
                            ["toolId"] = "node:master/read",
                            ["args"] = new JsonObject { ["filePath"] = big },
                        }
                    ),
                    WriteCall(Path.Combine(directory, "one.txt"), "one"),
                    WriteCall(Path.Combine(directory, "two.txt"), "two"),
                ];
                foreach (var call in calls)
                {
                    results.Add(await InboundMcpFixture.CallAsync(mcp, "ctl", call));
                    queued.Add(f.Owner.Entry.Snapshot().Queue.Count);
                }
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal([2, 1, 0], queued);
        Assert.Single(Texts(results[0]));
        Assert.Equal(first, Texts(results[1])[^1]);
        Assert.Equal(2, Texts(results[1]).Length);
        Assert.Equal(second, Texts(results[2])[^1]);
        Assert.All(
            results.Skip(1),
            result =>
                Assert.True(
                    Foxwarm.Sessions.RuntimeMcpService.TextBytes(result["content"]!.AsArray())
                        <= 10_240
                )
        );
    }

    [Fact]
    public async Task No_wake_input_is_read_mid_turn_and_when_idle_input_waits_for_the_idle_end()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        JsonObject? result = null;
        string? next = null;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await EnqueueAsync(f, "quiet", QueueDelivery.NoWake);
                await EnqueueAsync(f, "held", QueueDelivery.WhenIdle);
                result = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            },
            async peer =>
            {
                await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                next = prompt["params"]!["prompt"]!.ToJsonString();
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        // A running Session reads no-wake input at its next step, like a native one.
        Assert.Equal(["quiet"], Texts(result!).Skip(1));
        Assert.Equal("no-wake", UserRow(f, "quiet")["__meta"]!["delivery"]!.GetValue<string>());
        // Held when-idle input opens the next turn only once this one ends idle.
        Assert.Contains("held", next);
        Assert.DoesNotContain("quiet", next);
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);

        // No-wake input after the last tool call is read past the final answer, as a native
        // running Session reads it: the busy processor opens the next turn with it.
        string? continued = null;
        await f.RunAsync(
            "third input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "two"));
                await EnqueueAsync(f, "late quiet", QueueDelivery.NoWake);
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            },
            async peer =>
            {
                await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                continued = prompt["params"]!["prompt"]!.ToJsonString();
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Contains("late quiet", continued);

        // No-wake input to an idle Session opens no turn on its own.
        var triggers = 0;
        var trigger = f.Owner.Registry.TriggerOverride;
        f.Owner.Registry.TriggerOverride = id =>
        {
            Interlocked.Increment(ref triggers);
            return trigger?.Invoke(id) ?? Task.CompletedTask;
        };
        await EnqueueAsync(f, "idle quiet", QueueDelivery.NoWake);
        Assert.Equal(0, Volatile.Read(ref triggers));
        Assert.Equal(QueueDelivery.NoWake, Assert.Single(f.Owner.Entry.Snapshot().Queue).Delivery);
        Assert.False(f.Owner.Entry.Snapshot().Busy);
    }

    [Fact]
    public async Task Input_without_a_later_tool_call_opens_the_next_turn()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        JsonObject? next = null;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                await EnqueueAsync(f, "late input");
                await peer.ChunkAsync("s", "Final answer.");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            },
            async peer =>
            {
                await peer.OpenAsync();
                next = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(next, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Contains("late input", next!["params"]!["prompt"]!.ToJsonString());
        var answer = Rows(f).First(row => row.ToJsonString().Contains("Final answer."));
        Assert.True(Seq(UserRow(f, "late input")) > Seq(answer));
    }

    [Fact]
    public async Task Agent_exit_after_delivery_keeps_the_frontier_and_Continue_does_not_resend()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        JsonObject? steered = null;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                await peer.NextAsync("session/prompt");
                await EnqueueAsync(f, "steer now");
                steered = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                await peer.DisposeAsync();
            }
        );
        Assert.Contains("ended without a result", f.Failure);
        Assert.Equal("steer now", Texts(steered!)[^1]);
        Assert.Equal("interrupted", f.Checkpoint["status"]!.GetValue<string>());
        Assert.True(
            SessionWait.Number(f.Checkpoint["submittedThroughSeq"]) >= Seq(UserRow(f, "steer now"))
        );
        JsonObject? resumed = null;
        await f.RunAsync(
            null,
            async peer =>
            {
                await peer.OpenAsync();
                resumed = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(resumed, AcpPeerConnection.EndTurn());
            }
        );
        var text = resumed!["params"]!["prompt"]!.ToJsonString();
        Assert.Contains("may already have been processed", text);
        Assert.DoesNotContain("steer now", text);
        UserRow(f, "steer now");
    }

    [Fact]
    public async Task A_Main_crash_after_delivery_recovers_with_the_input_recorded_once_and_unqueued()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var output = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        var authority = Path.Combine(f.Main.Data, "state", "sessions", f.Owner.Id + ".json");
        string? crashed = null;
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await EnqueueAsync(f, "steer now");
                await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(output, "one"));
                // What a crash right after the delivery leaves on disk.
                crashed = await File.ReadAllTextAsync(authority);
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        await f.Main.Manager.ShutdownAsync();
        await File.WriteAllTextAsync(authority, crashed);

        await using var reopened = new SessionManager(
            f.Main.Data,
            f.Main.Work,
            new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "", "", "", 100),
            new ModelConfiguration(f.Main.Data).Models
        );
        await reopened.LoadMainHostAsync();
        var owner = await reopened.RequiredAsync(f.Owner.Id);
        var snapshot = owner.Entry.Snapshot();
        var envelope = snapshot.AuthorityEnvelope;
        Assert.Equal("interrupted", envelope["externalRuntime"]!["status"]!.GetValue<string>());
        Assert.Empty(snapshot.Queue);
        var rows = snapshot.History.Materialize();
        var steer = Assert.Single(rows, row => row.ToJsonString().Contains("steer now"));
        Assert.Equal("user", SessionWait.Text(steer["role"]));
        // Continue submits only rows after the frontier: none of them is user input.
        var frontier = SessionWait.Number(envelope["externalRuntime"]!["submittedThroughSeq"]);
        Assert.True(frontier >= Seq(steer));
        Assert.DoesNotContain(
            rows,
            row => SessionWait.Text(row["role"]) == "user" && Seq(row) > frontier
        );
        await reopened.ShutdownAsync();
    }

    [Fact]
    public async Task Error_and_image_results_carry_the_input_after_their_own_content()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var picture = Path.Combine(f.Main.Manager.AgentDirectory("main"), "picture.png");
        await File.WriteAllBytesAsync(picture, ImageCodecTests.Raster(SKEncodedImageFormat.Png));
        var attached = Convert.ToBase64String(ImageCodecTests.Raster(SKEncodedImageFormat.Png));
        JsonObject? failed = null;
        JsonObject? image = null;
        static JsonObject Read(string path) =>
            CtlTestArgs.Unified(
                new JsonObject
                {
                    ["toolId"] = "node:master/read",
                    ["args"] = new JsonObject { ["filePath"] = path },
                }
            );
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                await EnqueueAsync(f, "steer error");
                failed = await InboundMcpFixture.CallAsync(mcp, "ctl", Read(picture + ".missing"));
                await f.Owner.Registry.Ingress.EnqueueAsync(
                    f.Owner.Id,
                    new QueueItem(
                        QueueItemType.User,
                        [
                            new JsonObject { ["text"] = "steer image" },
                            new JsonObject
                            {
                                ["inlineData"] = new JsonObject
                                {
                                    ["mimeType"] = "image/png",
                                    ["data"] = attached,
                                },
                            },
                        ]
                    )
                );
                image = await InboundMcpFixture.CallAsync(mcp, "ctl", Read(picture));
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.True(failed!["isError"]!.GetValue<bool>());
        Assert.Equal("steer error", Texts(failed)[^1]);

        var content = image!["content"]!.AsArray();
        Assert.Equal(
            ["text", "image", "text", "image"],
            content.Select(block => block!["type"]!.GetValue<string>())
        );
        Assert.Equal("steer image", content[2]!["text"]!.GetValue<string>());
        Assert.Equal("image/png", content[3]!["mimeType"]!.GetValue<string>());
        Assert.False(string.IsNullOrEmpty(content[3]!["data"]!.GetValue<string>()));
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
    }
}
