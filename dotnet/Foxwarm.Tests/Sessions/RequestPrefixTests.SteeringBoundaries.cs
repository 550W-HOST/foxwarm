using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class RequestPrefixTests
{
    // Simulate elapsed time while a queued ACK is processed. Kestrel and the transport
    // still use real sockets; an accidentally restarted timeout would hang this test.
    private sealed class SteeringClock : TimeProvider
    {
        internal long Elapsed;
        public override long TimestampFrequency => TimeSpan.TicksPerSecond;

        public override long GetTimestamp() => Interlocked.Read(ref Elapsed);
    }

    private sealed class SteeringAcknowledgementLog(SteeringClock? clock) : StringWriter
    {
        internal readonly TaskCompletionSource<string> Ack = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );

        public override void WriteLine(string? line)
        {
            if (line is not null && line.Contains("\"cause\":\"accepted\""))
            {
                if (clock is not null)
                    Interlocked.Add(ref clock.Elapsed, TimeSpan.FromSeconds(61).Ticks);
                Ack.TrySetResult((string)JsonNode.Parse(line)!["parentRequestId"]!);
            }
            base.WriteLine(line);
        }
    }

    [Theory]
    [InlineData("stop")]
    [InlineData("run-queued")]
    [InlineData("late-ack")]
    public async Task Confirmed_parent_settles_even_when_successor_wait_ends(string mode)
    {
        using var tmp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        var clock = mode == "late-ack" ? new SteeringClock() : null;
        await using var manager = await CreateManager(
            tmp.Path,
            peer.Uri,
            websocket: true,
            steering: true,
            clock: clock
        );
        var owner = await manager.CreateNamedAsync("main", "settlement", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        JsonObject E(string type, JsonObject response) =>
            new() { ["type"] = type, ["response"] = response };
        var parent = ResponsesWsTests.Response(1);
        parent["output"]![0]!["content"]![0]!["text"] = "PARENT_COMPLETE";
        parent["usage"] = new JsonObject { ["input_tokens"] = 11, ["output_tokens"] = 7 };
        peer.Exchange = async (wire, n, send) =>
        {
            if (n == 1)
            {
                await send(E("response.created", new JsonObject { ["id"] = "response-1" }));
                ready.TrySetResult();
            }
            else if ((string?)wire["type"] == "response.steer")
            {
                await send(E("response.completed", parent));
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.steer.accepted",
                        ["steer"] = new JsonObject
                        {
                            ["id"] = "s",
                            ["previous_response_id"] = "response-1",
                        },
                    }
                );
            }
            else
            {
                await send(E("response.completed", ResponsesWsTests.Response(2)));
            }
        };
        var prev = Console.Error;
        using var capture = new SteeringAcknowledgementLog(clock);
        Console.SetError(capture);
        try
        {
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("first"));
            var turn = owner.StartProcessing();
            await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await owner.Registry.Ingress.EnqueueAsync(
                owner.Id,
                QueueItem.UserText("correction", clientMessageId: "U"),
                QueueDelivery.NoWake
            );
            var id = await capture.Ack.Task.WaitAsync(TimeSpan.FromSeconds(20)); // ACK is after terminal in wire order.
            if (mode == "stop")
                await owner.Registry.Control.StopAsync(owner.Id);
            if (mode == "run-queued")
                await owner.Registry.Control.DequeueAsync(owner.Id);
            await turn.WaitAsync(TimeSpan.FromSeconds(10));
            var record = await manager.Journal.ReconstructAsync(id);
            var result = record["attempts"]![0]!["result"]!;
            Assert.Equal("success", (string?)result["outcome"]);
            Assert.Equal(7, (double?)result["result"]?["usage"]?["outputTokens"]);
            var history = owner.History();
            Assert.Contains(history, r => r["parts"]!.ToJsonString().Contains("PARENT_COMPLETE"));
            Assert.Single(history, r => (string?)r["__meta"]?["clientMessageId"] == "U");
            Assert.Equal(
                7,
                (double?)owner.Entry.Snapshot().AuthorityEnvelope["stats"]?["totalOutputTokens"]
            );
            Assert.Equal(mode == "stop" ? 2 : 3, peer.Requests.Count);
            if (mode != "stop")
                Assert.Contains("PARENT_COMPLETE", peer.Requests[2]["input"]!.ToJsonString());
        }
        finally
        {
            Console.SetError(prev);
        }
    }

    [Theory]
    [InlineData("snapshot")]
    [InlineData("snapshot-after-created")]
    [InlineData("limit")]
    [InlineData("maintenance")]
    public async Task Steering_falls_back_when_the_next_step_requires_fresh_context(string mode)
    {
        using var tmp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(
            tmp.Path,
            peer.Uri,
            websocket: true,
            steering: true
        );
        var owner = await manager.CreateNamedAsync("main", "settings", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var refresh = mode is "snapshot" or "snapshot-after-created";
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var advance = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        JsonObject E(string type, JsonObject r) => new() { ["type"] = type, ["response"] = r };
        peer.Exchange = async (wire, n, send) =>
        {
            if (n == 1)
            {
                // Before created, and while already streaming: a refreshed snapshot must
                // defeat steering in either window. R1 completes without requiring a steer.
                if (mode == "snapshot-after-created")
                    await send(E("response.created", new JsonObject { ["id"] = "response-1" }));
                ready.TrySetResult();
                if (refresh)
                    await advance.Task.WaitAsync(TimeSpan.FromSeconds(10));
                if (mode != "snapshot-after-created")
                    await send(E("response.created", new JsonObject { ["id"] = "response-1" }));
                if (refresh)
                    await send(E("response.completed", ResponsesWsTests.Response(1)));
            }
            else if ((string?)wire["type"] == "response.steer")
            {
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.steer.accepted",
                        ["steer"] = new JsonObject
                        {
                            ["id"] = "s",
                            ["previous_response_id"] = "response-1",
                        },
                    }
                );
                var parent = ResponsesWsTests.Response(1);
                parent["usage"] = new JsonObject
                {
                    ["input_tokens"] = mode == "maintenance" ? 174000 : 199000,
                    ["output_tokens"] = mode == "maintenance" ? 1000 : 21000,
                };
                await send(E("response.completed", parent));
                await send(
                    E(
                        "response.created",
                        new JsonObject
                        {
                            ["id"] = "response-2",
                            ["previous_response_id"] = "response-1",
                        }
                    )
                );
                await send(E("response.completed", ResponsesWsTests.Response(2)));
            }
            else
                await send(E("response.completed", ResponsesWsTests.Response(n)));
        };
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("first"));
        var turn = owner.StartProcessing();
        await ready.Task.WaitAsync(TimeSpan.FromSeconds(10));
        if (refresh)
        {
            await File.WriteAllTextAsync(
                Path.Combine(tmp.Path, "work", "memory", "prefix.md"),
                "Newest committed memory."
            );
            await manager.RefreshSnapshotAsync(owner);
            Assert.Contains(
                "Newest committed memory.",
                owner.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"]!.ToString()
            );
        }
        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("correction", clientMessageId: "U")
        );
        advance.TrySetResult();
        await turn.WaitAsync(TimeSpan.FromSeconds(20));
        var models = owner.History().Where(r => r["__meta"]?["llmRequestId"] != null).ToArray();
        Assert.Single(owner.History(), row => (string?)row["__meta"]?["clientMessageId"] == "U");
        if (mode == "limit")
        {
            // This short fixture has no eligible compact range. Mandatory maintenance stops the
            // turn; it may neither adopt the unsolicited response nor dispatch a fresh create.
            Assert.Single(models);
            Assert.Equal(2, peer.Requests.Count);
        }
        else
        {
            Assert.Equal(2, models.Length);
            var child = await manager.Journal.ReconstructAsync(
                (string)models[1]["__meta"]!["llmRequestId"]!
            );
            Assert.Null(child["attempts"]![0]!["start"]!["origin"]);
            if (refresh)
            {
                Assert.Contains("Newest committed memory.", (string)child["systemPrompt"]!);
                Assert.All(peer.Requests, w => Assert.Equal("response.create", (string?)w["type"]));
                Assert.Contains("Newest committed memory.", Instructions(peer.Requests[1]));
            }
            else
                Assert.Equal("response.create", (string?)peer.Requests[2]["type"]);
        }
    }

    [Fact]
    public async Task Ready_compaction_between_parent_terminal_and_successor_precedes_the_correction()
    {
        using var tmp = new TempDirectory();
        await using var peer = await WsPeer.StartAsync();
        await using var manager = await CreateManager(
            tmp.Path,
            peer.Uri,
            websocket: true,
            background: true,
            steering: true
        );
        var owner = await manager.CreateNamedAsync("main", "post-terminal-compact", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        for (int i = 0; i < 8; i++)
            await Append(
                owner,
                Text(
                    "prior" + i + " " + new string((char)('a' + i), 2500),
                    i % 2 == 0 ? "user" : "model"
                )
            );
        var created = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var queued = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var observer = owner.Entry.Committed;
        owner.Entry.Committed = snap =>
        {
            observer?.Invoke(snap);
            if (snap.Queue.Any(x => x.Type == QueueItemType.CompactCommit))
                queued.TrySetResult();
        };
        JsonObject E(string t, JsonObject r) => new() { ["type"] = t, ["response"] = r };
        peer.Exchange = async (w, n, send) =>
        {
            if (n == 1)
            {
                await send(E("response.created", new JsonObject { ["id"] = "response-1" }));
                created.SetResult();
            }
            else if ((string?)w["type"] == "response.steer")
            {
                await send(E("response.completed", ResponsesWsTests.Response(1)));
                await send(
                    new JsonObject
                    {
                        ["type"] = "response.steer.accepted",
                        ["steer"] = new JsonObject
                        {
                            ["id"] = "s",
                            ["previous_response_id"] = "response-1",
                        },
                    }
                );
                await release.Task.WaitAsync(TimeSpan.FromSeconds(15));
                await send(
                    E(
                        "response.created",
                        new JsonObject
                        {
                            ["id"] = "response-2",
                            ["previous_response_id"] = "response-1",
                        }
                    )
                );
                await send(E("response.completed", ResponsesWsTests.Response(2)));
            }
            else
            {
                var candidates = System.Text.RegularExpressions.Regex.Matches(
                    w.ToJsonString().Replace("\\n", "\n"),
                    "^- M#(\\d+)(?:-#(\\d+))?\\s",
                    System.Text.RegularExpressions.RegexOptions.Multiline
                );
                if (candidates.Count == 0)
                {
                    await send(E("response.completed", ResponsesWsTests.Response(n)));
                    return;
                }
                var last = candidates[^1];
                var plan = new JsonObject
                {
                    ["replaceAsBlocks"] = new JsonArray(
                        new JsonObject
                        {
                            ["level"] = 1,
                            ["sourceKind"] = "message",
                            ["sourceStart"] = long.Parse(candidates[0].Groups[1].Value),
                            ["sourceEnd"] = long.Parse(
                                last.Groups[2].Success ? last.Groups[2].Value : last.Groups[1].Value
                            ),
                            ["summary"] = "Summary for the pending correction.",
                        }
                    ),
                };
                await send(E("response.completed", ResponseBody(plan)));
            }
        };
        using var diag = new SteeringAcknowledgementLog(null);
        var err = Console.Error;
        Console.SetError(diag);
        try
        {
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("first"));
            var turn = owner.StartProcessing();
            await created.Task.WaitAsync(TimeSpan.FromSeconds(10));
            await owner.Registry.Ingress.EnqueueAsync(
                owner.Id,
                QueueItem.UserText("Use the corrected scope", clientMessageId: "U")
            );
            var parent = await diag.Ack.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True((await owner.Compactor.StartManualAsync(keepPercent: .5)).Started);
            await queued.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.True(owner.Compactor.HasCompletedJob);
            release.SetResult();
            await turn.WaitAsync(TimeSpan.FromSeconds(12));
            var list = await manager.Journal.ListAsync(owner.Id, "normal-turn", null, null, 10);
            Assert.Equal(2, list.Count);
            var successor = Assert.Single(list, row => (string?)row?["requestId"] != parent);
            var ordinary = await manager.Journal.ReconstructAsync((string)successor!["requestId"]!);
            Assert.Null(ordinary["attempts"]![0]!["start"]!["origin"]);
            var correction = Assert.Single(
                owner.History(),
                row => (string?)row["__meta"]?["clientMessageId"] == "U"
            );
            Assert.Null(correction["__meta"]?["wsSteeredModel"]);
            var fullInput = peer.Requests.Last()["input"]!.ToJsonString();
            var compact = fullInput.IndexOf(
                "Summary for the pending correction.",
                StringComparison.Ordinal
            );
            Assert.True(compact >= 0);
            Assert.True(
                fullInput.LastIndexOf("Use the corrected scope", StringComparison.Ordinal) > compact
            );
        }
        finally
        {
            release.TrySetResult();
            Console.SetError(err);
        }
    }
}
