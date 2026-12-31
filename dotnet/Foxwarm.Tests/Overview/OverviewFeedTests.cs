using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Overview;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class OverviewFeedTests
{
    [Theory]
    [InlineData("{\"questions\":{\"open\":1}}", "waiting", false)]
    [InlineData("{\"questions\":{\"open\":1,\"approvals\":1}}", "waiting", true)]
    [InlineData("{\"wait\":{\"id\":\"w\"}}", "waiting", false)]
    [InlineData("{\"llmFailed\":true}", "llm-failed", false)]
    public void Attention_rows_need_only_catalog_metadata(string meta, string state, bool approval)
    {
        var row = new JsonObject { ["id"] = "overnight", ["meta"] = JsonNode.Parse(meta) };
        row["meta"]!["lastMessageTime"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var projected = OverviewState.Project(row)!;
        Assert.True(projected["active"]!.GetValue<bool>());
        Assert.Equal(state, projected["state"]!.GetValue<string>());
        Assert.Equal(approval, projected["awaitingApproval"]?.GetValue<bool>() ?? false);
        Assert.Equal(row["meta"]!["questions"] is not null && !approval, projected["hasOpenQuestion"]?.GetValue<bool>() ?? false);
    }

    private static JsonObject WaitingRow(string meta, double lastMessageTime, bool live = false)
    {
        var row = new JsonObject { ["id"] = "main/wait", ["agent"] = "main", ["meta"] = JsonNode.Parse(meta) };
        row["meta"]!["lastMessageTime"] = lastMessageTime;
        if (live)
            row["_runtimeState"] = new JsonObject { ["state"] = "waiting" };
        return row;
    }

    [Theory]
    [InlineData("{\"wait\":{\"id\":\"w\",\"startedAt\":1}}", false)]
    [InlineData("{\"wait\":{\"id\":\"w\",\"startedAt\":1,\"timeoutSeconds\":60}}", false)]
    [InlineData("{\"wait\":{\"id\":\"w\",\"startedAt\":1,\"timeoutSeconds\":9000000000}}", true)]
    [InlineData("{\"wait\":{\"id\":\"w\",\"startedAt\":1,\"waitExecIds\":[\"calm-otter\"]}}", true)]
    [InlineData("{\"wait\":{\"id\":\"w\",\"startedAt\":1},\"questions\":{\"open\":1}}", true)]
    [InlineData("{\"questions\":{\"open\":1,\"approvals\":1}}", true)]
    public void Old_waits_show_only_when_they_resume_by_themselves_or_need_the_user(string meta, bool shown)
    {
        var old = DateTimeOffset.UtcNow.AddDays(-4).ToUnixTimeMilliseconds();
        foreach (var live in new[] { false, true })
            Assert.Equal(shown, OverviewState.Project(WaitingRow(meta, old, live))!["active"]!.GetValue<bool>());
    }

    [Fact]
    public void An_old_wait_stays_while_the_Session_runs_commands_or_compacts()
    {
        var old = DateTimeOffset.UtcNow.AddDays(-4).ToUnixTimeMilliseconds();
        var row = WaitingRow("{\"wait\":{\"id\":\"w\",\"startedAt\":1}}", old, live: true);
        row["_runningExecs"] = 1;
        Assert.True(OverviewState.Project(row)!["active"]!.GetValue<bool>());
        row.Remove("_runningExecs");
        row["_compacting"] = true;
        Assert.True(OverviewState.Project(row)!["active"]!.GetValue<bool>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_wait_leaves_when_its_time_passes_and_returns_with_a_new_message(bool live)
    {
        const string meta = "{\"wait\":{\"id\":\"w\",\"startedAt\":1}}";
        double Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var row = WaitingRow(meta, Now() - AttentionWindow.Length.TotalMilliseconds + 1_000, live);
        var reads = 0;
        JsonObject Read(string _)
        {
            reads++;
            return row;
        }
        var state = new OverviewState();
        state.Initialize([row]);
        state.ExpireAttention();
        state.RefreshRows(Read);
        Assert.Equal(0, reads);
        Assert.Single(state.Snapshot(0)["sessions"]!.AsArray());

        await Task.Delay(1_100);
        state.ExpireAttention();
        state.RefreshRows(Read);
        Assert.False(state.TakeDelta(0)["sessions"]![0]!["active"]!.GetValue<bool>());
        Assert.Empty(state.Snapshot(0)["sessions"]!.AsArray());

        row = WaitingRow(meta, Now(), live);
        state.Apply(new OverviewFeed.Dirty("main/wait"));
        state.RefreshRows(Read);
        Assert.Equal("waiting", state.TakeDelta(0)["sessions"]![0]!["state"]!.GetValue<string>());
        reads = 0;
        state.ExpireAttention();
        state.RefreshRows(Read);
        Assert.Equal(0, reads);
    }

    [Fact]
    public async Task A_new_message_before_the_end_keeps_the_wait()
    {
        const string meta = "{\"wait\":{\"id\":\"w\",\"startedAt\":1}}";
        double Now() => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var row = WaitingRow(meta, Now() - AttentionWindow.Length.TotalMilliseconds + 1_000);
        var state = new OverviewState();
        state.Initialize([row]);
        row = WaitingRow(meta, Now());
        state.Apply(new OverviewFeed.Dirty("main/wait"));
        state.RefreshRows(_ => row);
        await Task.Delay(1_100);
        state.ExpireAttention();
        Assert.False(state.Pending);
        Assert.Single(state.Snapshot(0)["sessions"]!.AsArray());
    }

    private static OverviewSources Sources(
        Func<IReadOnlyList<JsonObject>>? rows = null,
        Func<string, JsonObject?>? row = null,
        Func<CancellationToken, Task<JsonObject>>? topology = null
    ) =>
        new(
            topology
                ?? (
                    _ =>
                        Task.FromResult(
                            new JsonObject
                            {
                                ["agents"] = new JsonArray(
                                    new JsonObject { ["agent"] = "main", ["sessions"] = 3 }
                                ),
                            }
                        )
                ),
            rows ?? (() => []),
            row ?? (_ => null),
            () => []
        );

    private static JsonObject ActiveRow(string id) =>
        new()
        {
            ["id"] = id,
            ["agent"] = "main",
            ["displayName"] = "Busy one",
            ["model"] = "fast",
            ["currentNode"] = "master",
            ["_runtimeState"] = new JsonObject
            {
                ["state"] = "running-tool",
                ["since"] = 1000,
                ["queueLength"] = 0,
                ["tool"] = new JsonObject
                {
                    ["id"] = "call-1",
                    ["name"] = "exec",
                    ["source"] = "node",
                    ["executionNode"] = "build/box",
                    ["argsPreview"] = "rm -rf secret-path",
                },
            },
        };

    private static string Kinds(IEnumerable<JsonObject> events) =>
        string.Join(
            " ",
            events.Select(value =>
                value["kind"]!.GetValue<string>()
                + (value["phase"] is { } phase ? "/" + phase.GetValue<string>() : "")
            )
        );

    [Fact]
    public void Rows_place_background_commands_on_the_Nodes_they_run_on()
    {
        // The Session moved to master after starting a command on another Node.
        var row = ActiveRow("main/moved");
        row["_runningExecs"] = 3;
        row["_runningExecNodes"] = new JsonObject { ["build/box"] = 2, ["master"] = 1 };
        var projected = OverviewState.Project(row)!;
        Assert.Equal("master", projected["node"]!.GetValue<string>());
        Assert.Equal(3, projected["execs"]!.GetValue<double>());
        Assert.True(
            JsonNode.DeepEquals(
                new JsonObject { ["build/box"] = 2, ["master"] = 1 },
                projected["execNodes"]
            )
        );
        Assert.Null(OverviewState.Project(ActiveRow("main/plain"))!["execNodes"]);
    }

    [Fact]
    public async Task Snapshot_then_deltas_carry_every_flow_kind_in_order()
    {
        await using var feed = new OverviewFeed(
            Sources(rows: () => [ActiveRow("main/busy")]),
            TimeSpan.FromMilliseconds(50)
        );
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(feed, "ov-1");
        var snapshot = await sink.TypeAsync("overview-snapshot");
        Assert.Equal("ov-1", snapshot["overviewId"]!.GetValue<string>());
        Assert.Equal("main", snapshot["topology"]!["agents"]![0]!["agent"]!.GetValue<string>());
        var busy = Assert.Single(snapshot["sessions"]!.AsArray())!;
        Assert.Equal("main/busy", busy["id"]!.GetValue<string>());
        Assert.Equal("Busy one", busy["name"]!.GetValue<string>());
        Assert.Equal("running-tool", busy["state"]!.GetValue<string>());
        Assert.Equal("exec", busy["tool"]!["name"]!.GetValue<string>());
        Assert.Equal("build/box", busy["tool"]!["node"]!.GetValue<string>());
        // Tool name and target only: never arguments.
        Assert.DoesNotContain("secret-path", snapshot.ToJsonString());

        var model = feed.ModelAttemptStarted(
            "main/busy",
            "normal-turn",
            "fast",
            "fast",
            "p/m",
            "p",
            1
        );
        feed.ModelFirstToken(model);
        var tool = feed.ToolStarted("main/busy", "node", "exec", null, "build/box", false, false);
        feed.ToolEnded(tool, ok: true);
        feed.ToolDenied(
            "main/busy",
            "builtin",
            "send_to_session",
            null,
            "master",
            "agent:main",
            "no-send"
        );
        feed.ApprovalRequested(
            "main/busy",
            "ap-1",
            "node",
            "write",
            null,
            "master",
            "global",
            "confirm"
        );
        feed.ApprovalSettled("main/busy", "ap-1", "approved");
        feed.InputAdmitted("main/quiet", "webhook", "github");
        feed.MessageDelivered("main/quiet", "main/busy", "task_1", "assigned");
        feed.ModelAttemptEnded(model, "ok");

        const string expected =
            "model/start model/first tool/start tool/end deny ask/start ask/end input message model/end";
        var events = await sink.EventsAsync(events => events.Length >= 10);
        Assert.Equal(expected, Kinds(events));
        Assert.Equal("fast", events[0]["route"]!.GetValue<string>());
        Assert.Equal("p/m", events[0]["model"]!.GetValue<string>());
        Assert.Equal("p", events[0]["provider"]!.GetValue<string>());
        Assert.Equal("no-send", events[4]["rule"]!["id"]!.GetValue<string>());
        Assert.Equal("agent:main", events[4]["rule"]!["layer"]!.GetValue<string>());
        Assert.Equal("approved", events[6]["status"]!.GetValue<string>());
        Assert.Equal("github", events[7]["ref"]!.GetValue<string>());
        Assert.Equal("main/busy", events[8]["from"]!.GetValue<string>());
        Assert.Equal("task_1", events[8]["taskId"]!.GetValue<string>());

        // A Session named only by an event gets a row, inactive because it has no overlay row.
        var quiet = sink.Of("overview-delta")
            .SelectMany(frame => (frame["sessions"] as JsonArray ?? []).OfType<JsonObject>())
            .First(row => row["id"]!.GetValue<string>() == "main/quiet");
        Assert.False(quiet["active"]!.GetValue<bool>());
        var counters = sink.Of("overview-delta").Last(frame => frame["counters"] is not null)[
            "counters"
        ]!;
        Assert.Equal(1, counters["modelRequests"]!.GetValue<long>());
        Assert.Equal(1, counters["toolCalls"]!.GetValue<long>());
        Assert.Equal(1, counters["denied"]!.GetValue<long>());
        Assert.Equal(1, counters["asked"]!.GetValue<long>());
        Assert.Equal(1, counters["inputs"]!.GetValue<long>());
        Assert.Equal(1, counters["messages"]!.GetValue<long>());
        Assert.Empty(sink.Models);
        Assert.Empty(sink.Tools);
        Assert.Empty(sink.Asks);

        // A later subscriber starts from a snapshot holding what is still in flight.
        var open = feed.ToolStarted("main/busy", "mcp", "search", "docs", "master", false, true);
        var late = new OverviewSink();
        using (late.Subscribe(feed, "ov-2"))
        {
            var second = await late.TypeAsync("overview-snapshot");
            Assert.Equal("ov-2", second["overviewId"]!.GetValue<string>());
            var flight = Assert.Single(second["inFlight"]!["tools"]!.AsArray())!;
            Assert.Equal(open, flight["id"]!.GetValue<long>());
            Assert.Equal("docs", flight["tool"]!["server"]!.GetValue<string>());
            Assert.True(flight["script"]!.GetValue<bool>());
            Assert.NotEmpty(second["recent"]!.AsArray());
        }
    }

    [Fact]
    public async Task Deltas_are_coalesced_to_the_flush_interval()
    {
        await using var feed = new OverviewFeed(Sources());
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(feed);
        await sink.TypeAsync("overview-snapshot");
        var emitted = 0;
        var clock = Stopwatch.StartNew();
        while (clock.Elapsed < TimeSpan.FromSeconds(1.5))
        {
            feed.InputAdmitted("main/a", "timer", "t-" + emitted);
            emitted++;
            await Task.Delay(5);
        }
        var events = await sink.EventsAsync(events => events.Length >= emitted);
        Assert.Equal(emitted, events.Length);
        var deltas = sink
            .Frames.Where(entry => entry.Frame["type"]!.GetValue<string>() == "overview-delta")
            .Select(entry => entry.At)
            .ToArray();
        // 250 ms between deltas: at most 4 a second, plus the immediate first one.
        Assert.InRange(deltas.Length, 2, 9);
        for (var index = 1; index < deltas.Length; index++)
            Assert.True(
                deltas[index] - deltas[index - 1] >= TimeSpan.FromMilliseconds(200),
                $"Deltas {index - 1} and {index} arrived {(deltas[index] - deltas[index - 1]).TotalMilliseconds} ms apart."
            );
    }

    [Fact]
    public async Task Full_backlog_receives_a_gap_then_a_fresh_snapshot()
    {
        await using var feed = new OverviewFeed(Sources(), TimeSpan.FromMilliseconds(50));
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(feed);
        await sink.TypeAsync("overview-snapshot");
        sink.Room = false;
        var during = feed.ToolStarted("main/a", "node", "exec", null, "master", false, false);
        await Task.Delay(300);
        Assert.Empty(sink.Of("overview-delta"));
        var before = sink.Frames.Length;
        sink.Room = true;
        await sink.TypeAsync("overview-gap", before);
        var fresh = await sink.TypeAsync("overview-snapshot", before);
        var types = sink
            .Frames.Skip(before)
            .Select(entry => entry.Frame["type"]!.GetValue<string>())
            .ToArray();
        Assert.Equal(["overview-gap", "overview-snapshot"], types.Take(2));
        Assert.Equal(during, fresh["inFlight"]!["tools"]![0]!["id"]!.GetValue<long>());
        Assert.Contains(during, sink.Tools);
        feed.ToolEnded(during, ok: false);
        await sink.EventsAsync(events =>
            events.Any(value => value["kind"]!.GetValue<string>() == "tool")
        );
        Assert.Empty(sink.Tools);
    }

    [Fact]
    public async Task Dropped_records_resynchronize_every_subscriber()
    {
        using var stall = new ManualResetEventSlim();
        await using var feed = new OverviewFeed(
            Sources(row: id =>
            {
                if (id == "main/stall")
                    stall.Wait(TimeSpan.FromSeconds(30));
                return null;
            }),
            TimeSpan.FromMilliseconds(20)
        );
        var first = new OverviewSink();
        var second = new OverviewSink();
        using var one = first.Subscribe(feed, "one");
        using var two = second.Subscribe(feed, "two");
        await first.TypeAsync("overview-snapshot");
        await second.TypeAsync("overview-snapshot");
        // The pump stalls reading this row while hooks keep writing.
        feed.SessionChanged("main/stall");
        await Task.Delay(200);
        for (var index = 0; index < OverviewFeed.QueueCapacity + 100; index++)
            feed.InputAdmitted("main/a", "webui");
        Assert.True(feed.Dropped > 0);
        var started = feed.ToolStarted("main/a", "builtin", "task", null, "master", false, false);
        var marks = (first.Frames.Length, second.Frames.Length);
        stall.Set();
        foreach (var (sink, mark) in new[] { (first, marks.Item1), (second, marks.Item2) })
        {
            await sink.TypeAsync("overview-gap", mark);
            var snapshot = await sink.WaitAsync(
                frame =>
                    frame["type"]!.GetValue<string>() == "overview-snapshot"
                    && sink.Frames.Any(entry =>
                        entry.Frame["type"]!.GetValue<string>() == "overview-gap"
                    ),
                mark
            );
            // The records were lost, so the snapshot starts again from overlay rows.
            Assert.Empty(snapshot["inFlight"]!["tools"]!.AsArray());
            Assert.DoesNotContain(started, sink.Tools);
        }
    }

    [Fact]
    public async Task More_events_than_one_delta_forwards_resynchronize_instead()
    {
        using var stall = new ManualResetEventSlim();
        await using var feed = new OverviewFeed(
            Sources(row: id =>
            {
                if (id == "main/stall")
                    stall.Wait(TimeSpan.FromSeconds(30));
                return null;
            }),
            TimeSpan.FromMilliseconds(20)
        );
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(feed);
        await sink.TypeAsync("overview-snapshot");
        feed.SessionChanged("main/stall");
        await Task.Delay(200);
        var open = feed.ToolStarted("main/a", "node", "exec", null, "master", false, false);
        for (var index = 0; index < OverviewFeed.MaxEventsPerDelta + 50; index++)
            feed.InputAdmitted("main/a", "webui");
        Assert.Equal(0, feed.Dropped);
        var mark = sink.Frames.Length;
        stall.Set();
        await sink.TypeAsync("overview-gap", mark);
        var snapshot = await sink.TypeAsync("overview-snapshot", mark);
        Assert.Equal(open, snapshot["inFlight"]!["tools"]![0]!["id"]!.GetValue<long>());
        Assert.All(
            sink.Of("overview-delta"),
            frame =>
                Assert.True(
                    ((frame["events"] as JsonArray)?.Count ?? 0) <= OverviewFeed.MaxEventsPerDelta
                )
        );
    }

    [Fact]
    public async Task A_flight_evicted_at_the_cap_resynchronizes_so_clients_end_with_nothing_in_flight()
    {
        await using var feed = new OverviewFeed(Sources(), TimeSpan.FromMilliseconds(20));
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(feed);
        await sink.TypeAsync("overview-snapshot");
        // Batches stay below one delta's event limit, so only the eviction can resynchronize.
        var ids = new List<long>();
        void Start(int count)
        {
            for (var index = 0; index < count; index++)
                ids.Add(feed.ToolStarted("main/a", "node", "exec", null, "master", false, false));
        }
        Start(300);
        await sink.WaitAsync(_ => sink.Tools.Count == 300);
        var mark = sink.Frames.Length;
        Start(OverviewState.MaxInFlight - 300 + 1);
        await sink.TypeAsync("overview-gap", mark);
        var snapshot = await sink.TypeAsync("overview-snapshot", mark);
        var held = snapshot["inFlight"]!["tools"]!
            .AsArray()
            .Select(value => value!["id"]!.GetValue<long>())
            .ToArray();
        Assert.Equal(OverviewState.MaxInFlight, held.Length);
        Assert.DoesNotContain(ids[0], held);
        // The evicted call's end is unknown to the feed; the others end the flights clients hold.
        foreach (var id in ids.Take(300))
            feed.ToolEnded(id, ok: true);
        await sink.WaitAsync(_ => sink.Tools.Count == OverviewState.MaxInFlight - 299);
        foreach (var id in ids.Skip(300))
            feed.ToolEnded(id, ok: true);
        await sink.WaitAsync(_ => sink.Tools.Count == 0);
    }

    [Fact]
    public async Task Unwatched_hooks_only_count_without_allocating()
    {
        // One minute throughout: the first count of a new minute allocates its bucket.
        await using var feed = new OverviewFeed(Sources(), monotonicClock: () => 0);
        Assert.False(feed.Active);
        // What the tool-path call sites pass: references they already hold.
        var resolved = new ResolvedTool("write", "node", "write", new JsonObject(), null, "master");
        var rules = new JsonArray(new JsonObject { ["layer"] = "global", ["id"] = "ask" });
        JsonNode result = new JsonObject { ["ok"] = true };
        void Round()
        {
            var model = feed.ModelAttemptStarted(
                "main/a",
                "normal-turn",
                "fast",
                null,
                "p/m",
                "p",
                1
            );
            feed.ModelFirstToken(model);
            feed.ModelAttemptEnded(model, "error", "500", "http-error", retry: true);
            var tool = feed.ToolStarted("main/a", "node", "exec", null, "master", false, false);
            feed.ToolEnded(tool, ok: true);
            feed.ToolDenied("main/a", "node", "exec", null, "master", "global", "deny-exec");
            feed.ApprovalRequested(
                "main/a",
                "ap-1",
                "node",
                "write",
                null,
                "master",
                "global",
                "ask"
            );
            feed.ApprovalSettled("main/a", "ap-1", "rejected");
            feed.InputAdmitted("main/a", "webui");
            feed.MessageDelivered("main/b", "main/a", null, null);
            feed.SessionChanged("main/a");
            feed.TopologyChanged();
            feed.ToolDenied("main/a", resolved, null);
            feed.ApprovalRequested("main/a", "ap-2", resolved, rules);
            feed.ToolEnded(0, result);
        }
        for (var index = 0; index < 1000; index++)
            Round();
        const int rounds = 100_000;
        var clock = new Stopwatch();
        var before = GC.GetAllocatedBytesForCurrentThread();
        clock.Start();
        for (var index = 0; index < rounds; index++)
            Round();
        clock.Stop();
        var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
        Assert.Equal(0, allocated);
        Assert.Equal(0, feed.QueuedSignals);
        // Fifteen hooks per round; a generous bound for a loaded test machine.
        var perHook = clock.Elapsed.TotalNanoseconds / (rounds * 15.0);
        Assert.True(perHook < 1000, $"An unwatched hook took {perHook:F1} ns on average.");
        var counts = feed.Counters.Snapshot();
        Assert.Equal(rounds + 1000, counts["modelRequests"]!.GetValue<long>());
        Assert.Equal(rounds + 1000, counts["providerErrors"]!.GetValue<long>());
        Assert.Equal(2 * (rounds + 1000), counts["denied"]!.GetValue<long>());
        Assert.Equal(2 * (rounds + 1000), counts["asked"]!.GetValue<long>());
        Assert.Equal(rounds + 1000, counts["messages"]!.GetValue<long>());
    }

    [Fact]
    public async Task Unsubscribing_stops_recording_and_a_new_subscriber_starts_clean()
    {
        await using var feed = new OverviewFeed(Sources(), TimeSpan.FromMilliseconds(20));
        var sink = new OverviewSink();
        var subscription = sink.Subscribe(feed);
        await sink.TypeAsync("overview-snapshot");
        Assert.True(feed.Active);
        feed.ToolStarted("main/a", "node", "exec", null, "master", false, false);
        await sink.EventsAsync(events => events.Length == 1);
        subscription.Dispose();
        subscription.Dispose();
        Assert.False(feed.Active);
        Assert.Equal(0, feed.ToolStarted("main/a", "node", "exec", null, "master", false, false));
        var next = new OverviewSink();
        using var again = next.Subscribe(feed);
        var snapshot = await next.TypeAsync("overview-snapshot");
        Assert.Empty(snapshot["inFlight"]!["tools"]!.AsArray());
        Assert.Equal(2, snapshot["counters"]!["toolCalls"]!.GetValue<long>());
    }

    [Fact]
    public async Task A_new_subscriber_keeps_its_records_across_the_previous_reset()
    {
        await using var feed = new OverviewFeed(Sources(), TimeSpan.FromMilliseconds(5));
        for (var round = 0; round < 200; round++)
        {
            var first = new OverviewSink();
            var subscription = first.Subscribe(feed, "first-" + round);
            await first.TypeAsync("overview-snapshot");
            subscription.Dispose();
            // The pump may run the reset before or after these records are queued.
            var next = new OverviewSink();
            using var again = next.Subscribe(feed, "next-" + round);
            var tool = feed.ToolStarted("main/a", "node", "exec", null, "master", false, false);
            feed.ToolEnded(tool, ok: true);
            bool Named(JsonNode? value) => value?["id"]?.GetValue<long>() == tool;
            // The call reaches the subscriber either finished in its snapshot's recent flows or
            // as events: never as an end alone.
            var settled = await next.WaitAsync(frame =>
                (frame["recent"] as JsonArray ?? []).Any(Named)
                || (frame["events"] as JsonArray ?? []).Any(value =>
                    Named(value) && value!["phase"]?.GetValue<string>() == "end"
                )
            );
            if (settled["type"]!.GetValue<string>() == "overview-delta")
                Assert.True(
                    next.Of("overview-snapshot")
                        .Any(frame => frame["inFlight"]!["tools"]!.AsArray().Any(Named))
                        || next.Events()
                            .Any(value =>
                                Named(value) && value["phase"]?.GetValue<string>() == "start"
                            ),
                    $"Round {round}: the end arrived without its start."
                );
        }
    }

    [Fact]
    public async Task Ends_and_first_outputs_without_a_known_start_are_dropped()
    {
        await using var feed = new OverviewFeed(Sources(), TimeSpan.FromMilliseconds(20));
        // Started before anyone watched: unwatched starts have no feed ID, so their ends name
        // IDs this view never saw.
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(feed);
        await sink.TypeAsync("overview-snapshot");
        feed.ModelFirstToken(4242);
        feed.ModelAttemptEnded(4242, "ok");
        feed.ToolEnded(4243, ok: true);
        feed.ApprovalSettled("main/a", "never-asked", "approved");
        var marker = feed.ToolStarted("main/a", "node", "exec", null, "master", false, false);
        var events = await sink.EventsAsync(events => events.Length > 0);
        Assert.Equal(["tool/start"], events.Select(value => $"{value["kind"]}/{value["phase"]}"));
        Assert.Equal(marker, events[0]["id"]!.GetValue<long>());
        var late = new OverviewSink();
        using (late.Subscribe(feed, "late"))
            Assert.Empty((await late.TypeAsync("overview-snapshot"))["recent"]!.AsArray());
    }

    [Fact]
    public void Rolling_counters_forget_minutes_older_than_the_window()
    {
        long now = 0;
        var counters = new OverviewCounters(() => now);
        counters.Add(OverviewMetric.ToolCalls);
        now = 5 * 60_000;
        counters.Add(OverviewMetric.ToolCalls);
        counters.Add(OverviewMetric.Inputs);
        Assert.Equal(2, counters.Snapshot()["toolCalls"]!.GetValue<long>());
        now = 15 * 60_000;
        Assert.Equal(1, counters.Snapshot()["toolCalls"]!.GetValue<long>());
        now = 20 * 60_000;
        Assert.Equal(0, counters.Snapshot()["toolCalls"]!.GetValue<long>());
        // A slot reused 16 minutes later starts from zero.
        now = 21 * 60_000;
        counters.Add(OverviewMetric.ToolCalls);
        Assert.Equal(1, counters.Snapshot()["toolCalls"]!.GetValue<long>());
        Assert.Equal(15, counters.Snapshot()["windowMinutes"]!.GetValue<int>());
    }

    [Fact]
    public async Task Busy_load_keeps_a_replaying_client_consistent()
    {
        await using var feed = new OverviewFeed(Sources());
        var sink = new OverviewSink();
        using var subscription = sink.Subscribe(feed);
        await sink.TypeAsync("overview-snapshot");
        var stop = DateTime.UtcNow.AddSeconds(1.5);
        var hookTime = new long[8];
        var hooks = new long[8];
        void Session(int index, bool burst)
        {
            var session = "load/s" + index;
            var cycle = 0;
            var clock = new Stopwatch();
            // A burst stays below the queue capacity: 600 cycles of 8 records.
            while (burst ? cycle < 150 : DateTime.UtcNow < stop)
            {
                clock.Restart();
                var model = feed.ModelAttemptStarted(
                    session,
                    "normal-turn",
                    "fast",
                    null,
                    "p/m",
                    "p",
                    1
                );
                feed.ModelFirstToken(model);
                feed.ModelAttemptEnded(model, "ok");
                var tool = feed.ToolStarted(session, "node", "exec", null, "master", false, false);
                feed.ApprovalRequested(
                    session,
                    $"ap-{index}-{cycle}",
                    "node",
                    "write",
                    null,
                    "master",
                    "global",
                    "ask"
                );
                feed.ApprovalSettled(session, $"ap-{index}-{cycle}", "approved");
                feed.ToolEnded(tool, ok: true);
                feed.SessionChanged(session);
                clock.Stop();
                hookTime[index] += clock.Elapsed.Ticks;
                hooks[index] += 8;
                cycle++;
                if (!burst)
                    Thread.Sleep(25);
            }
        }
        // The producers block between cycles, so they run on their own threads: on pool threads
        // they would hold every worker of a small runner and starve the pump, which measures the
        // pool rather than the feed.
        Task Producer(int index, bool burst) =>
            Task.Factory.StartNew(
                () => Session(index, burst),
                CancellationToken.None,
                TaskCreationOptions.LongRunning,
                TaskScheduler.Default
            );
        // Steady load across several Sessions, then a burst that exceeds one delta.
        await Task.WhenAll(Enumerable.Range(0, 4).Select(index => Producer(index, false)));
        var steadyDeltas = sink.Of("overview-delta").Length;
        await Task.WhenAll(Enumerable.Range(4, 4).Select(index => Producer(index, true)));
        // Let the burst settle, so the marker travels in an ordinary delta.
        while (true)
        {
            var seen = sink.Frames.Length;
            await Task.Delay(600);
            if (sink.Frames.Length == seen)
                break;
        }
        var marker = feed.ToolStarted(
            "load/marker",
            "builtin",
            "task",
            null,
            "master",
            false,
            false
        );
        feed.ToolEnded(marker, ok: true);
        await sink.WaitAsync(frame =>
            frame["type"]!.GetValue<string>() == "overview-delta"
            && (frame["events"] as JsonArray ?? []).Any(value =>
                value!["id"]?.GetValue<long>() == marker
                && value["phase"]!.GetValue<string>() == "end"
            )
        );
        Assert.Equal(0, feed.Dropped);
        Assert.Empty(sink.Models);
        Assert.Empty(sink.Tools);
        Assert.Empty(sink.Asks);
        Assert.True(steadyDeltas >= 3, $"Only {steadyDeltas} deltas under steady load.");
        // The burst was resynchronized rather than forwarded event by event.
        Assert.NotEmpty(sink.Of("overview-gap"));
        var deltaTimes = sink
            .Frames.Where(entry =>
                entry.Frame["type"]!.GetValue<string>() is "overview-delta" or "overview-snapshot"
            )
            .Select(entry => entry.At)
            .ToArray();
        for (var index = 1; index < deltaTimes.Length; index++)
            Assert.True(
                deltaTimes[index] - deltaTimes[index - 1] >= TimeSpan.FromMilliseconds(200)
            );
        var perHook = TimeSpan.FromTicks(hookTime.Sum()).TotalNanoseconds / hooks.Sum();
        Assert.True(perHook < 20_000, $"A watched hook took {perHook:F0} ns on average.");
    }
}
