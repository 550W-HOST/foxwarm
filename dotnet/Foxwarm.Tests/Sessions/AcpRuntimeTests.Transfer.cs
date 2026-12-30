using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    private static JsonObject CallRow(string id, string name = "exec") => TranscriptRow("model", new JsonObject
    {
        ["functionCall"] = new JsonObject { ["id"] = id, ["name"] = name, ["args"] = new JsonObject { ["command"] = "rg -n symbol src/" + id } },
    });
    private static JsonObject ResultRow(string id, int size, string name = "exec") => TranscriptRow("tool", new JsonObject
    {
        ["functionResponse"] = new JsonObject
        {
            ["tool_use_id"] = id, ["name"] = name,
            ["response"] = new JsonObject { ["output"] = Code(size) },
        },
    });
    private static string Code(int size)
    {
        var text = new StringBuilder();
        for (var i = 0; text.Length < size; i++)
            text.Append($"src/module/file{i % 17}.cs:{i}:    var value{i} = await service.LoadAsync(key, token);\n");
        return text.ToString(0, size);
    }

    private static async Task Blocks(AcpRuntimeFixture f, int per, int summary)
    {
        // Three ordinary L1 blocks replace the first 3*per rows; the last one keeps an override.
        var snapshot = f.Owner.Entry.Snapshot();
        var rows = snapshot.History.Materialize();
        var blocks = Enumerable.Range(0, 3).Select(i => new ArchiveBlockRecord(f.Owner.Id, "main", i + 1, 1, "message",
            i * per + 1, (i + 1) * per, null, i * per + 1, (i + 1) * per, 1000, 1000, $"summary-{i} " + new string('s', summary), null, 1000)).ToList();
        var kept = (JsonObject)rows[3 * per - 2].DeepClone();
        kept["__meta"]!["preservedFromBlockId"] = 3;
        var history = SessionHistory.FromJson(blocks.Select(b => b.ToMessage(null)).Append(kept).Concat(rows.Skip(3 * per)));
        await f.Owner.Entry.SaveLane.CommitCompactionAsync(state =>
        {
            var latest = state.Snapshot();
            latest.AuthorityEnvelope["nextBlockId"] = 4;
            return new CompactionPreparation(latest with { History = history, HistoryVersion = latest.HistoryVersion + 1 }, blocks, [], live =>
            {
                live.PublishCommittedHistoryRewrite(history, latest.HistoryVersion, latest.NextMessageSeq, latest.NextMessageSeq);
                live.AuthorityEnvelope["nextBlockId"] = 4;
            });
        });
    }

    [Theory]
    [InlineData(1, false)]
    [InlineData(2, false)]
    [InlineData(3, false)]
    [InlineData(1, true)]
    public async Task Switch_keeps_requests_and_whole_exchanges_within_the_byte_budget(int seed, bool longAnswer)
    {
        await using var f = await NativeFixture();
        f.Owner.Entry.WithState(s => s.AuthorityEnvelope["compactThresholdTokens"] = 190000);
        await AppendAsync(f, Enumerable.Range(1, 90).Select(i => i % 2 == 1 ? InputRow("old request " + i) : TranscriptRow("model", new JsonObject { ["text"] = "old answer " + i })));
        await Blocks(f, 30, 6000);
        var random = new Random(seed);
        var rows = new List<JsonObject>();
        const int turn = 20;
        for (var i = 0; rows.Count < 80; i++)
        {
            if (rows.Count % turn == 0)
                rows.Add(InputRow($"user request {rows.Count / turn}: please change the behaviour of module {i}. " + new string('u', 600)));
            else if (rows.Count % turn == turn - 1)
                rows.Add(TranscriptRow("model", new JsonObject { ["text"] = $"final answer {i} " + new string('a', longAnswer && rows.Count == 59 ? 170000 : 1500) }));
            else
            {
                var size = (int)(2048 * Math.Pow(20, random.NextDouble()));
                rows.Add(CallRow("c" + i));
                rows.Add(ResultRow("c" + i, size));
            }
        }
        await AppendAsync(f, rows);
        var snapshot = f.Owner.Entry.Snapshot();
        var catalog = f.Main.Manager.Models.Capture();
        var transfer = RuntimeTransfer.ForExternal(snapshot, f.Owner.Archive, catalog, RuntimeTransfer.Boundary(snapshot), 160000, true);
        var preview = await Switch(f, preview: true);
        Assert.Equal(81, transfer.Messages);
        Assert.Equal(3, transfer.Summaries);
        Assert.Equal(0, transfer.Omitted);
        Assert.Equal(transfer.Messages, preview["messages"]!.GetValue<int>());
        Assert.Equal(Encoding.UTF8.GetByteCount(transfer.Text), preview["textBytes"]!.GetValue<int>());
        Assert.True(Encoding.UTF8.GetByteCount(transfer.Text) <= RuntimeTransfer.PromptBytes);
        Assert.Equal(transfer.Pruned, transfer.Text.Split("historical tool response pruned").Length - 1);
        for (var i = 0; i < 4; i++)
            Assert.Contains($"user request {i}:", transfer.Text);
        if (longAnswer)
            Assert.Contains("ctl history recall msg#150", transfer.Text);
    }

    [Theory]
    [InlineData("older-long-answer")]
    [InlineData("stopped-after-big-result")]
    [InlineData("stopped-after-parallel-reads")]
    public async Task Switch_keeps_the_latest_exchange_and_shortens_oversized_text(string kind)
    {
        await using var f = await NativeFixture();
        f.Owner.Entry.WithState(s => s.AuthorityEnvelope["compactThresholdTokens"] = 190000);
        JsonObject Text(string t) => TranscriptRow("model", new JsonObject { ["text"] = t });
        await AppendAsync(f, Enumerable.Range(1, 20).Select(i => i % 2 == 1 ? InputRow("request " + i) : Text("answer " + i)));
        await AppendAsync(f, kind == "older-long-answer"
            ? [InputRow("write the report"), Text(new string('r', 170000)), InputRow("thanks"), Text("done")]
            : kind == "stopped-after-parallel-reads"
            ? [InputRow("read these files"), TranscriptRow("model", Enumerable.Range(0, 8).Select(i => (JsonObject)CallRow("p" + i, "read")["parts"]![0]!.DeepClone()).ToArray()), .. Enumerable.Range(0, 8).Select(i => ResultRow("p" + i, 25000, "read"))]
            : [InputRow("inspect the log"), CallRow("big"), ResultRow("big", 170000)]);
        var snapshot = f.Owner.Entry.Snapshot();
        var t = RuntimeTransfer.ForExternal(snapshot, f.Owner.Archive, f.Main.Manager.Models.Capture(), RuntimeTransfer.Boundary(snapshot), 160000, true);
        Assert.Equal(snapshot.History.Count, t.Messages);
        Assert.Contains("request 1", t.Text);
        Assert.Equal(0, t.Omitted);
        Assert.True(Encoding.UTF8.GetByteCount(t.Text) <= RuntimeTransfer.PromptBytes);
        if (kind == "older-long-answer")
        {
            Assert.Contains("ctl history recall msg#22", t.Text);
            Assert.Contains("done", t.Text);
        }
        else
        {
            Assert.Equal(kind == "stopped-after-parallel-reads" ? 8 : 1, t.Pruned);
            Assert.Contains("historical tool response pruned", t.Text);
        }
    }

    [Fact]
    public async Task Switch_preserves_requests_when_even_shortened_exchanges_do_not_all_fit()
    {
        await using var f = await NativeFixture();
        await AppendAsync(f, [InputRow("original instructions"), .. Enumerable.Range(0, 140)
            .SelectMany(i => new[] { CallRow($"c{i}"), ResultRow($"c{i}", 3000) })]);
        var snapshot = f.Owner.Entry.Snapshot();
        var transfer = RuntimeTransfer.ForExternal(snapshot, f.Owner.Archive, f.Main.Manager.Models.Capture(),
            RuntimeTransfer.Boundary(snapshot), RuntimeTransfer.PromptBytes, true);
        Assert.True(transfer.Omitted > 0);
        Assert.Contains("original instructions", transfer.Text);
        Assert.Contains("result c139 ", transfer.Text);
        Assert.Equal(transfer.Pruned, transfer.Text.Split("historical tool response pruned").Length - 1);
        Assert.Equal(transfer.Messages, 1 + 2 * (transfer.Text.Split("result c").Length - 1));
    }

    [Fact]
    public async Task Switch_retains_the_last_native_placement_for_the_next_request()
    {
        await using var f = await NativeFixture();
        var before = new EffectiveRequestSelection("local/wire", "master", "medium", Cwd: "/old");
        await AppendAsync(f, [InputRow("work in /old")]);
        await f.Owner.Entry.SaveLane.AdoptEffectiveSelectionAsync(before, false);
        await Switch(f);
        f.Owner.Entry.WithState(s => s.AuthorityEnvelope["cwd"] = "/new");
        await f.RunAsync("hello", async peer => await Play(peer, "s", "answer"));
        Assert.Null(f.Failure);
        await Switch(f, "foxwarm");
        await f.Owner.Entry.SaveLane.AdoptEffectiveSelectionAsync(before with { Cwd = "/new" }, false);
        Assert.Contains(f.Owner.Entry.Snapshot().History, row => row.ToJsonString().Contains("/new"));
    }

    [Theory]
    [InlineData("builtin")]
    [InlineData("command")]
    [InlineData("unified")]
    public async Task Switch_checks_creation_runtime_rules_when_starting_a_new_context(string entry)
    {
        await using var f = await NativeFixture();
        var manager = f.Main.Manager;
        var child = await manager.CreateNamedAsync("main", "kid", null, null, parentSessionId: f.Owner.Id);
        child.Registry.TriggerOverride = _ => Task.CompletedTask;
        await f.Main.PolicyAsync("version: 1\nrules:\n- {id: no-external, op: session.create, with: {runtime: peer}, action: deny}\n");
        var definitions = WorkspaceTools.Definitions();
        foreach (var item in UnifiedToolDefinitions.All().Concat(MainLocalToolDefinitions.Definitions()).Concat(AgentToolDefinitions.Definitions()).Concat(SessionSettingsDefinitions.Definitions()))
            definitions.Add(item?.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(definitions, manager.OutboundMcp,
            owner => manager.IdentityWorkspace(owner).ToolDirectory, manager.Nodes);
        async Task<string> Try(string tool, JsonObject args)
        {
            var tools = new SessionToolExecutor(new WorkspaceTools(f.Main.Work), f.Owner, manager, registry);
            tools.BeginTurn();
            var result = await tools.ExecuteAsync(new JsonObject { ["id"] = Guid.NewGuid().ToString("N"), ["name"] = tool, ["args"] = args }, default);
            return result?.ToJsonString() ?? "";
        }
        var target = new JsonObject { ["sessionId"] = child.Id, ["runtime"] = "peer" };
        var result = entry switch
        {
            "command" => await Try("ctl", new JsonObject { ["command"] = $"session runtime peer --session-id {child.Id}" }),
            "unified" => await Try("ctl", new JsonObject
            {
                ["command"] = "tool call builtin:set_session_runtime --args @a",
                ["values"] = new JsonObject { ["a"] = target },
            }),
            _ => await Try("set_session_runtime", target),
        };
        Assert.Contains("no-external", result);
        Assert.Null(ExternalRuntimeState.RuntimeName(child.Entry.Snapshot().AuthorityEnvelope));
    }

    [Fact]
    public async Task Switch_reserves_native_tools_and_space_for_followup_turns()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        const int threshold = 32000;
        f.Owner.Entry.WithState(s => s.AuthorityEnvelope["compactThresholdTokens"] = threshold);
        await AppendAsync(f, Enumerable.Range(1, 200).Select(i => InputRow($"row-{i}:" + new string('x', 900))));
        await f.RunAsync("last question", async peer => await Play(peer, "s", "answer"));
        Assert.Null(f.Failure);
        await Switch(f, "foxwarm");
        var snapshot = f.Owner.Entry.Snapshot();
        var tools = f.Main.Manager.ModelDefinitions(f.Owner);
        var memory = SessionWait.Text(snapshot.AuthorityEnvelope["persistentMemorySnapshot"])!;
        var used = CompactCandidateBuilder.Tokens(tools.ToJsonText()) + CompactCandidateBuilder.Tokens(memory)
            + snapshot.History.Sum(row => CompactPlannerHistory.EstimatedTokens(row.ToJson(), 0));
        Assert.True(used <= threshold * .95, $"Estimated {used} of {threshold} tokens");
    }
}
