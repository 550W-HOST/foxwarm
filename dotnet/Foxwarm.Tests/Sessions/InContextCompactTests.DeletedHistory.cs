using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class InContextCompactTests
{
    private static HashSet<long> Ids(params long[] ids) => [.. ids];

    private static string? Deleted(SessionOwner owner) =>
        owner.Entry.Snapshot().AuthorityEnvelope[DeletedHistory.Key]?.ToJsonString();

    private static long[] Shown(SessionOwner owner) =>
        [.. new WebUiHistorySource(owner.Archive, owner.Entry.Snapshot())
            .Rows(1, long.MaxValue, false, CancellationToken.None).Select(row => row.Seq)];

    private static long[] Turns(SessionOwner owner) =>
        [.. WebUiTurnIndex.Read(owner.Archive, 0, deleted: DeletedHistory.Read(owner.Entry.Snapshot().AuthorityEnvelope))
            ["turns"]!.AsArray().Select(turn => turn!["seq"]!.GetValue<long>())];

    private static Task<SelectedDeletion> Delete(Fixture f, long[] messages, params long[] blocks) =>
        f.Manager.DeleteSelectedAsync(f.Owner, Ids(messages), Ids(blocks), f.Owner.Entry.Snapshot().HistoryVersion);

    [Fact]
    public async Task A_deleted_message_stays_out_of_a_conversation_compacted_across_its_gap()
    {
        await using var f = await Fixture.CreateAsync(
            4,
            (_, i, _) => Task.FromResult(i % 2 == 0
                ? new JsonArray(Call("span" + i, "submit_compact_plan", i == 0 ? Plan(2, 4) : Plan(5)))
                : Final())
        );
        await f.AppendAsync(Text("After the gap."));
        Assert.Equal(new SelectedDeletion(null, 1, 3), await Delete(f, [3]));
        Assert.Equal("[[3,3]]", Deleted(f.Owner));
        await f.RunAsync();

        var block = f.Owner.Archive.ReadEffectiveBlocksRange(1, 1).Single();
        Assert.Equal((2, 4), (block.SourceStart, block.SourceEnd));
        Assert.DoesNotContain(3L, Shown(f.Owner));
        Assert.Contains(2L, Shown(f.Owner));
        Assert.Contains(4L, Shown(f.Owner));
        Assert.DoesNotContain(3L, Turns(f.Owner));
        Assert.Contains(2L, Turns(f.Owner));
        Assert.Contains("Completed", f.Owner.Archive.ReadEffectiveMessagesRange(2, 2).Single().Message.ToJsonString());
        Assert.NotEmpty(f.Owner.Archive.ReadEffectiveMessagesRange(3, 3));
        // The record is display state: no request carries it.
        Assert.All(f.Requests, request => Assert.DoesNotContain(DeletedHistory.Key, request.ToJsonString()));

        var fork = await f.Manager.ForkAsync(f.Owner);
        Assert.Equal("[[3,3]]", Deleted(fork));
        Assert.DoesNotContain(3L, Shown(fork));

        // A deleted summary takes the originals only it stood for; the kept message 1 stays.
        var before = Shown(f.Owner);
        Assert.Null((await Delete(f, [], 1)).Refused);
        Assert.Equal("[[2,4]]", Deleted(f.Owner));
        Assert.Equal(before.Except([2L, 4L]), Shown(f.Owner));

        await f.Manager.ClearAsync(f.Owner);
        Assert.Null(Deleted(f.Owner));
    }

    [Fact]
    public async Task Selected_deletion_takes_whole_tool_exchanges_and_refuses_a_changed_or_running_history()
    {
        await using var f = await Fixture.CreateAsync(
            2,
            (_, i, _) => Task.FromResult(i == 0
                ? new JsonArray(Call("look", "read", new JsonObject { ["filePath"] = "missing.txt" }))
                : Final())
        );
        await f.RunAsync();
        var history = f.Owner.History();
        var call = history.Single(row => row["parts"]!.ToJsonString().Contains("functionCall"))["__meta"]!["seq"]!.GetValue<long>();
        var result = history.Single(row => row["role"]!.GetValue<string>() == "tool")["__meta"]!["seq"]!.GetValue<long>();
        var version = f.Owner.Entry.Snapshot().HistoryVersion;

        Assert.Equal("changed", (await f.Manager.DeleteSelectedAsync(f.Owner, Ids(result), Ids(), version - 1)).Refused);
        Assert.Equal("changed", (await f.Manager.DeleteSelectedAsync(f.Owner, Ids(result, 900), Ids(), version)).Refused);
        Assert.True(f.Owner.Entry.TryClaimProcessor());
        Assert.Equal("running", (await f.Manager.DeleteSelectedAsync(f.Owner, Ids(result), Ids(), version)).Refused);
        f.Owner.Entry.ReleaseProcessor();
        Assert.Equal(history.Count(), f.Owner.History().Count());

        Assert.Equal("partial", (await Delete(f, [result])).Refused);
        Assert.Equal("partial", (await Delete(f, [1, call])).Refused);
        Assert.Equal(history.Count(), f.Owner.History().Count());
        Assert.Equal(2, (await Delete(f, [call, result])).Deleted);
        Assert.DoesNotContain(call, Shown(f.Owner));
        Assert.DoesNotContain(result, Shown(f.Owner));
        Assert.Equal($"[[{call},{result}]]", Deleted(f.Owner));
    }

    // The browser's grouping runs the same cases (messageSelection.test.mjs).
    [Fact]
    public void Tool_exchanges_match_the_cases_shared_with_the_browser()
    {
        var path = Path.Combine(VectorFixture.Repository(), "packages", "webui", "test", "fixtures", "toolExchanges.json");
        foreach (var item in JsonNode.Parse(File.ReadAllText(path))!.AsArray())
            Assert.Equal(
                item!["exchanges"]!.ToJsonString(),
                new JsonArray(CompactCandidateBuilder.Exchanges([.. item["rows"]!.AsArray().OfType<JsonObject>()])
                    .Where(range => range.End > range.Start)
                    .Select(range => (JsonNode)new JsonArray(range.Start, range.End)).ToArray()).ToJsonString()
            );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_kept_message_loses_its_summary_mark_with_the_last_summary_that_stands_for_it(bool command)
    {
        await using var f = await Fixture.CreateAsync(3, (_, i, _) =>
        {
            var plan = i == 0 ? Plan(2, 4) : Plan(1);
            if (i == 0)
                plan["preserveMessages"] = new JsonArray(3);
            else
            {
                plan["replaceAsBlocks"]![0]!["level"] = 2;
                plan["replaceAsBlocks"]![0]!["sourceKind"] = "block";
            }
            return Task.FromResult(i == 2 ? Final() : new JsonArray(Call("plan" + i, "submit_compact_plan", plan)));
        });
        await f.AppendAsync(Text("Later context."));
        await f.RunAsync();
        JsonNode? Mark() => f.Owner.History().Single(row => row["__meta"]!["seq"]?.GetValue<long>() == 3)["__meta"]!["preservedFromBlockId"];
        bool Spare() => CompactCandidateBuilder.Build([.. f.Owner.History()], inContext: true).Preserved.Any(item => item.Seq == 3);
        Assert.Equal(2, f.Owner.History().Select(row => row["__meta"]!["contextBlock"]?["id"]?.GetValue<long>()).Single(id => id is not null));
        Assert.Equal(1, Mark()!.GetValue<long>());

        // The summary above the one that is named still stands for it.
        if (command)
            await f.Owner.Entry.SaveLane.DeleteMessagesAsync(1);
        else
            Assert.Null((await Delete(f, [1])).Refused);
        Assert.Equal(1, Mark()!.GetValue<long>());
        Assert.True(Spare());

        if (command)
            await f.Owner.Entry.SaveLane.DeleteMessagesAsync(1);
        else
            Assert.Null((await Delete(f, [], 2)).Refused);
        Assert.Null(Mark());
        Assert.False(Spare());
        Assert.Contains(3L, Shown(f.Owner));
        var saved = f.Manager.Storage.Authority;
        Assert.NotNull(await saved.ReadEnvelopeAsync(f.Owner.Id, f.Owner.Agent));
    }

    [Fact]
    public async Task Deletion_while_waiting_discards_a_background_compaction_planned_before_it()
    {
        var planning = new TaskCompletionSource();
        var release = new TaskCompletionSource();
        await using var f = await Fixture.CreateAsync(
            1,
            async (_, _, _) =>
            {
                planning.TrySetResult();
                await release.Task;
                var plan = Plan(1, 11);
                plan.Remove("inContext");
                return new JsonArray(Call("plan", "submit_compact_plan", plan));
            },
            background: true
        );
        for (var i = 0; i < 8; i++)
            await f.AppendAsync(Text($"Long row {i} " + new string('x', 5000)));
        f.Owner.Registry.TriggerOverride = id => { _ = f.Owner.StartProcessing(); return Task.CompletedTask; };
        f.Owner.Entry.WithState(state => state.Meta["wait"] = new JsonObject
        {
            ["id"] = "wait-1", ["startedAt"] = 1, ["waitForInput"] = true,
        });
        var compaction = await f.Owner.Compactor.StartManualAsync(keepPercent: 0);
        Assert.True(compaction.Started && compaction.Background);
        await planning.Task.WaitAsync(TimeSpan.FromSeconds(15));
        Assert.Equal(new SelectedDeletion(null, 1, 10), await Delete(f, [2]));
        release.SetResult();
        await compaction.Completion!.WaitAsync(TimeSpan.FromSeconds(15));

        Assert.Equal([1L, 3, 4, 5, 6, 7, 8, 9, 10, 11], Shown(f.Owner));
        Assert.DoesNotContain(f.Owner.History(), row => row["__meta"]!["contextBlock"] is not null);
        Assert.NotNull(f.Owner.Entry.Snapshot().Meta["wait"]);
        var saved = await f.Manager.Storage.Authority.ReadEnvelopeAsync(f.Owner.Id, f.Owner.Agent);
        Assert.Equal("[[2,2]]", saved![DeletedHistory.Key]!.ToJsonString());
    }

    [Fact]
    public async Task Deleted_ranges_join_only_where_nothing_between_them_is_left()
    {
        await using var f = await Fixture.CreateAsync(1, (_, _, _) => Task.FromResult(Final()));
        for (var i = 0; i < 7; i++)
            await f.AppendAsync(Text("Row " + i));
        await Delete(f, [3]);
        await Delete(f, [5, 7]);
        Assert.Equal("[[3,3],[5,5],[7,7]]", Deleted(f.Owner));
        await f.Owner.Entry.SaveLane.DeleteMessagesAsync(2);
        Assert.Equal("[[1,3],[5,5],[7,7]]", Deleted(f.Owner));
        await Delete(f, [4]);
        Assert.Equal("[[1,5],[7,7]]", Deleted(f.Owner));
        await f.Owner.Entry.SaveLane.DeleteMessagesAsync(-3);
        Assert.Equal("[[1,5],[7,10]]", Deleted(f.Owner));
        Assert.Equal([6L], Shown(f.Owner));
    }

    [Fact]
    public void The_earlier_editor_list_reads_as_ranges_and_is_rewritten()
    {
        var envelope = new JsonObject
        {
            ["acpBinding"] = new JsonObject { ["projectPath"] = "/project", ["deletedSeqs"] = new JsonArray(4, 3, 9) },
            [DeletedHistory.Key] = new JsonArray(new JsonArray(5, 6)),
        };
        envelope = JsonNode.Parse(envelope.ToJsonString())!.AsObject();
        var deleted = DeletedHistory.Read(envelope);
        Assert.Equal([3L, 4, 5, 6, 9], Enumerable.Range(1, 12).Select(seq => (long)seq).Where(deleted.Contains));
        deleted.Write(envelope);
        Assert.Equal("[[3,6],[9,9]]", envelope[DeletedHistory.Key]!.ToJsonString());
        Assert.Equal("""{"projectPath":"/project"}""", envelope["acpBinding"]!.ToJsonString());
    }
}
