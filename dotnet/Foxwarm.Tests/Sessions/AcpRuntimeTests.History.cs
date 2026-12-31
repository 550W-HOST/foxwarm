using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    private static JsonObject TranscriptRow(string role, params JsonObject[] parts) =>
        new() { ["role"] = role, ["parts"] = new JsonArray(parts.Cast<JsonNode>().ToArray()) };

    private static Task AppendAsync(AcpRuntimeFixture fixture, IEnumerable<JsonObject> rows) =>
        fixture.Owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
            LocalSessionTurnHost.PrepareCanonicalAppend(
                state,
                rows.ToArray(),
                [],
                true,
                false,
                () => 1000
            )
        );

    private static JsonObject[] VisibleRows(AcpRuntimeFixture fixture)
    {
        var snapshot = fixture.Owner.Entry.Snapshot();
        var result = new List<JsonObject>();
        long? before = null;
        // Find in Chat reads exactly the rows Chat pages through.
        var examined = 0;
        do
        {
            var found = WebUiSessionFind.Find(fixture.Owner.Archive, snapshot, "x", false, before, default, 150);
            examined += found["examined"]!.GetValue<int>();
            before = found["nextBeforeSeq"]?.GetValue<long>();
        } while (before is not null);
        while (true)
        {
            var page = WebUiContinuousHistory.ReadAcp(
                fixture.Owner.Archive,
                snapshot,
                before,
                null
            );
            var messages = page["messages"]!.AsArray().OfType<JsonObject>().ToArray();
            Assert.InRange(messages.Length, 0, 100);
            result.InsertRange(0, messages);
            if (!page["hasMore"]!.GetValue<bool>())
                break;
            before = Seq(messages[0]);
        }
        Assert.Equal(result.Count, examined);
        var source = new WebUiHistorySource(fixture.Owner.Archive, snapshot);
        Assert.Equal(result.Select(Seq), source.Rows(1, snapshot.NextMessageSeq - 1, false, default).Select(item => item.Seq));
        var pageRows = new ConversationHistory(fixture.Owner.Archive, snapshot).Page(new(), new())!["rows"]!.AsArray();
        var visible = result.Select(Seq).ToHashSet();
        Assert.All(pageRows, row => Assert.Contains(row!["seq"]!.GetValue<long>(), visible));
        return result.ToArray();
    }

    [Fact]
    public async Task A_single_tool_turn_rolls_past_the_input_frontier_without_replaying_steering()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var file = Path.Combine(f.Main.Manager.AgentDirectory("main"), "effect.txt");
        await f.RunAsync(
            "first input",
            async peer =>
            {
                var (_, mcp) = await peer.OpenAsync("s");
                await peer.NextAsync("session/prompt");
                var renderer = new ContextPreviewRenderer(new(), 1000);
                var cursor = f.Owner.ViewPage(new(), renderer, secrets: null);
                // A long tool-heavy span within the open prompt. The next live MCP call crosses
                // the retention boundary; a mid-turn user row follows its complete result.
                await AppendAsync(
                    f,
                    Enumerable
                        .Range(0, 160)
                        .SelectMany(i =>
                            new[]
                            {
                                TranscriptRow(
                                    "model",
                                    new JsonObject
                                    {
                                        ["functionCall"] = new JsonObject
                                        {
                                            ["name"] = "read",
                                            ["id"] = "r" + i,
                                            ["args"] = new JsonObject(),
                                        },
                                    }
                                ),
                                TranscriptRow(
                                    "tool",
                                    new JsonObject
                                    {
                                        ["functionResponse"] = new JsonObject
                                        {
                                            ["name"] = "read",
                                            ["tool_use_id"] = "r" + i,
                                            ["response"] = new JsonObject { ["output"] = "ok" },
                                        },
                                    }
                                ),
                            }
                        )
                );
                await EnqueueAsync(f, "steer here");
                var result = await InboundMcpFixture.CallAsync(mcp, "ctl", WriteCall(file, "once"));
                Assert.Equal("steer here", Texts(result)[^1]);
                var hot = f.Owner.Entry.Snapshot();
                Assert.InRange(hot.History.Count, 200, 232);
                Assert.Equal("model", hot.History[0].Role);
                Assert.True(
                    f.Owner.ViewPage(
                        new JsonObject
                        {
                            ["before"] = cursor.End,
                            ["historyVersion"] = cursor.HistoryVersion,
                        },
                        renderer,
                        secrets: null
                    ).Stale
                );
                Assert.Equal(
                    Enumerable.Range(1, 324).Select(i => (long)i),
                    VisibleRows(f).Select(Seq)
                );
                Assert.Equal("tool", hot.History[^2].Role);
                Assert.Equal(
                    hot.History[^1].Sequence,
                    (long)SessionWait.Number(f.Checkpoint["submittedThroughSeq"])!
                );
                Assert.Empty(hot.Queue);
                await peer.DisposeAsync();
            }
        );
        Assert.Contains("ended without a result", f.Failure);
        Assert.Equal("once", await File.ReadAllTextAsync(file));
        await f.RunAsync(
            null,
            async peer =>
            {
                await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                var text = prompt["params"]!["prompt"]!.ToJsonString();
                Assert.Contains("may already have been processed", text);
                Assert.DoesNotContain("first input", text);
                Assert.DoesNotContain("steer here", text);
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
    }

    [Fact]
    public async Task Unsubmitted_input_survives_an_oversized_tail_until_the_prompt_is_submitted()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await AppendAsync(
            f,
            [TranscriptRow("user", new JsonObject { ["text"] = "waiting input" })]
        );
        await AppendAsync(
            f,
            Enumerable
                .Range(1, 320)
                .Select(i => TranscriptRow("model", new JsonObject { ["text"] = "step " + i }))
        );
        await f.Owner.Entry.SaveLane.SaveStrictAsync();
        Assert.Equal(1, Seq(UserRow(f, "waiting input")));
        await f.RunAsync(
            null,
            async peer =>
            {
                await peer.OpenAsync();
                var prompt = await peer.NextAsync("session/prompt");
                Assert.Contains("waiting input", prompt["params"]!["prompt"]!.ToJsonString());
                Assert.DoesNotContain("step ", prompt["params"]!["prompt"]!.ToJsonString());
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.True(f.Owner.Entry.Snapshot().History[0].Sequence > 1);
    }

    [Theory]
    [InlineData(AtomicJsonWriteStage.BeforeRename, false)]
    [InlineData(AtomicJsonWriteStage.AfterRenameBeforeDirectorySync, true)]
    public async Task Prefix_and_tail_publish_together_at_the_existing_commit_point(
        AtomicJsonWriteStage stage,
        bool committed
    )
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var rows = Enumerable
            .Range(1, 300)
            .Select(i => TranscriptRow("model", new JsonObject { ["text"] = "step " + i }));
        await AppendAsync(f, rows);
        f.Main.WriteStage = (id, current) =>
        {
            if (f.Owner.Id == id && current == stage)
                throw new IOException("injected write failure");
        };
        var error = await Record.ExceptionAsync(() => f.Owner.Entry.SaveLane.SaveStrictAsync());
        f.Main.WriteStage = null;
        Assert.NotNull(error);
        Assert.Equal(committed, error is AuthorityCommittedException);
        var snapshot = f.Owner.Entry.Snapshot();
        Assert.Equal(committed ? 200 : 300, snapshot.History.Count);
        Assert.Equal(committed ? 100 : 0, AcpHistory.Read(snapshot.AuthorityEnvelope).Count);
        Assert.Equal(Enumerable.Range(1, 300).Select(i => (long)i), VisibleRows(f).Select(Seq));
    }

    [Fact]
    public async Task Reasoning_only_gaps_from_cleanup_before_the_first_roll_coalesce()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await AppendAsync(
            f,
            Enumerable
                .Range(1, 1200)
                .Select(i =>
                    TranscriptRow(
                        "model",
                        i % 2 == 0
                            ? new JsonObject { ["thinking"] = "omit" }
                            : new JsonObject { ["text"] = "visible " + i }
                    )
                )
        );
        var lane = f.Owner.Entry.SaveLane;
        Assert.Equal(600, (await lane.ClearReasoningAsync()).Dropped);
        await lane.SaveStrictAsync();
        var snapshot = f.Owner.Entry.Snapshot();
        Assert.Equal(200, snapshot.History.Count);
        Assert.InRange(
            snapshot.AuthorityEnvelope[AcpHistory.Key]!["ranges"]!.AsArray().Count,
            1,
            2
        );
        Assert.Equal(Enumerable.Range(1, 600).Select(i => 2L * i - 1), VisibleRows(f).Select(Seq));
    }

    [Fact]
    public async Task Both_edges_and_reasoning_cleanup_apply_across_the_storage_boundary()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var lane = f.Owner.Entry.SaveLane;
        var rows = Enumerable
            .Range(1, 900)
            .Select(i =>
            {
                var row = TranscriptRow("model", new JsonObject { ["thinking"] = "reason " + i });
                if (i % 3 != 0)
                    row["parts"]!.AsArray().Add(new JsonObject { ["text"] = "body " + i });
                return row;
            });
        await AppendAsync(f, rows);
        await lane.SaveStrictAsync();
        var result = await lane.ClearReasoningAsync();
        Assert.Equal(900, result.Messages);
        Assert.Equal(300, result.Dropped);
        Assert.Equal(600, result.Remaining);
        Assert.Single(
            f.Owner.Entry.Snapshot().AuthorityEnvelope[AcpHistory.Key]!["ranges"]!.AsArray()
        );
        var visible = VisibleRows(f);
        Assert.DoesNotContain(visible, row => row.ToJsonString().Contains("thinking"));
        Assert.Equal(
            Enumerable.Range(1, 900).Where(i => i % 3 != 0).Select(i => (long)i),
            visible.Select(Seq)
        );
        Assert.Equal((101, 499), await lane.DeleteMessagesAsync(101));
        Assert.Equal((200, 299), await lane.DeleteMessagesAsync(-200));
        Assert.Empty(f.Owner.Entry.Snapshot().History);
        Assert.Equal(visible.Skip(101).Take(299).Select(Seq), VisibleRows(f).Select(Seq));
        await AppendAsync(
            f,
            Enumerable
                .Range(1, 250)
                .Select(i => TranscriptRow("model", new JsonObject { ["text"] = "fresh " + i }))
        );
        await lane.SaveStrictAsync();
        var extended = VisibleRows(f);
        Assert.Equal(549, extended.Length);
        Assert.Equal(901, Seq(extended[299]));
        Assert.DoesNotContain(extended, row => row.ToJsonString().Contains("thinking"));
        Assert.Equal(
            2,
            f.Owner.Entry.Snapshot().AuthorityEnvelope[AcpHistory.Key]!["ranges"]!.AsArray().Count
        );
        Assert.Equal(0, (await lane.ClearReasoningAsync()).Messages);
        Assert.True((await f.Main.Manager.ClearAsync(f.Owner)).Cleared);
        Assert.Empty(VisibleRows(f));
        Assert.Equal(1150, f.Owner.Archive.ReadMessages().Count);
        Assert.Contains("thinking", f.Owner.Archive.ReadMessageBySeq(1)!.MessageJson);
    }
}
