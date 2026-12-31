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
            Assert.True(Encoding.UTF8.GetByteCount(t.Text) > 145000);
            Assert.Equal(kind == "stopped-after-parallel-reads" ? 8 : 1, t.Pruned);
            Assert.Contains("historical tool response pruned", t.Text);
        }
    }

    [Theory]
    [InlineData("chat", 100, 1500, 3000)]
    [InlineData("coordinator", 60, 3500, 2000)]
    [InlineData("reports", 60, 3500, 1500)]
    [InlineData("pasted-log", 12, 800, 3000)]
    public async Task Switch_keeps_recent_work_before_older_human_requests(string kind, int turns, int user, int answer)
    {
        await using var f = await NativeFixture();
        f.Owner.Entry.WithState(s => s.AuthorityEnvelope["compactThresholdTokens"] = 190000);
        var rows = new List<JsonObject>();
        for (var i = 0; i < turns; i++)
        {
            var input = $"USER-{i} " + new string('u', kind == "pasted-log" && i == 1 ? 130000 : user);
            if (kind == "reports" && i != 0)
                input = $"<foxwarm-message type=\"inter-agent\" sourceSessionId=\"main/worker\" time=\"2026-01-01 10:00:00 +0800\">\n{input}\n</foxwarm-message>";
            rows.Add(InputRow(input));
            if (kind != "chat")
                for (var k = 0; k < 3; k++)
                {
                    rows.Add(CallRow($"t{i}-{k}"));
                    rows.Add(ResultRow($"t{i}-{k}", 4000));
                }
            rows.Add(TranscriptRow("model", new JsonObject { ["text"] = $"ANSWER-{i} " + new string('a', answer) }));
        }
        await AppendAsync(f, rows);
        var snapshot = f.Owner.Entry.Snapshot();
        var t = RuntimeTransfer.ForExternal(snapshot, f.Owner.Archive, f.Main.Manager.Models.Capture(),
            RuntimeTransfer.Boundary(snapshot), RuntimeTransfer.PromptBytes, true);
        Assert.True(Encoding.UTF8.GetByteCount(t.Text) <= RuntimeTransfer.PromptBytes);
        var recent = kind switch { "chat" => 16, "reports" => 10, _ => 4 };
        for (var i = turns - recent; i < turns; i++)
        {
            Assert.Contains($"USER-{i} " + new string('u', user), t.Text);
            Assert.Contains($"ANSWER-{i} " + new string('a', answer), t.Text);
            if (kind != "chat")
                for (var k = 0; k < 3; k++)
                    Assert.Contains($"result t{i}-{k} ", t.Text);
        }
        if (kind == "chat")
        {
            // A gap belongs between the quoted messages it separates.
            var next = 1;
            foreach (var line in t.Text.Split('\n'))
            {
                var match = System.Text.RegularExpressions.Regex.Match(line, @"^(?:\[msg#|Earlier .*?msg#)(\d+)(?:-(\d+))?");
                if (!match.Success)
                    continue;
                Assert.Equal(next, int.Parse(match.Groups[1].Value));
                next = (match.Groups[2].Success ? int.Parse(match.Groups[2].Value) : next) + 1;
            }
            Assert.Equal(rows.Count + 1, next);
        }
        if (kind == "reports")
            Assert.Contains("USER-0 ", t.Text);
        if (kind == "pasted-log")
            Assert.Contains("ctl history recall msg#9", t.Text);
    }

    [Theory]
    [InlineData(20, 8, 2500)]
    [InlineData(12, 8, 6000)]
    [InlineData(14, 8, 6000)]
    [InlineData(1, 100, 5000)]
    public async Task Switch_keeps_recent_tool_exchanges_intact_before_shortening_older_results(int turns, int calls, int size)
    {
        await using var f = await NativeFixture();
        var rows = new List<JsonObject>();
        for (var i = 0; i < turns; i++)
        {
            rows.Add(InputRow($"USER-{i} " + new string('u', 500)));
            for (var k = 0; k < calls; k++)
            {
                rows.Add(CallRow($"t{i}-{k}"));
                rows.Add(ResultRow($"t{i}-{k}", size));
            }
            rows.Add(TranscriptRow("model", new JsonObject { ["text"] = $"ANSWER-{i} " + new string('a', 1500) }));
        }
        await AppendAsync(f, rows);
        var snapshot = f.Owner.Entry.Snapshot();
        var t = RuntimeTransfer.ForExternal(snapshot, f.Owner.Archive, f.Main.Manager.Models.Capture(),
            RuntimeTransfer.Boundary(snapshot), RuntimeTransfer.PromptBytes, true);
        Assert.True(Encoding.UTF8.GetByteCount(t.Text) <= RuntimeTransfer.PromptBytes);
        for (var i = 0; i < turns; i++)
            Assert.Contains($"USER-{i} ", t.Text);
        var quoted = Code(size).TrimEnd('\n').Replace("\n", "\n> ", StringComparison.Ordinal);
        for (var k = calls - (turns == 1 ? 12 : 8); k < calls; k++)
            Assert.Contains($"result t{turns - 1}-{k} exec: " + quoted, t.Text);
        Assert.True(t.Pruned > 0);
        Assert.Equal(t.Text.Split("] > call t").Length, t.Text.Split("] > result t").Length);
    }

    [Fact]
    public async Task Switch_stops_shortening_tool_results_as_soon_as_the_copy_fits()
    {
        await using var f = await NativeFixture();
        await AppendAsync(f, [InputRow("read"), .. Enumerable.Range(0, 8)
            .SelectMany(i => new[] { CallRow($"r{i}"), ResultRow($"r{i}", 20000) })]);
        var transfer = await Switch(f, preview: true);
        Assert.Equal(1, transfer["pruned"]!.GetValue<int>());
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

    [Fact]
    public async Task Switch_corrects_external_placement_when_returning_to_the_original_directory()
    {
        await using var f = await NativeFixture();
        void Cwd(string cwd) => f.Owner.Entry.WithState(s => s.AuthorityEnvelope["cwd"] = cwd);
        Cwd("/old");
        var original = new EffectiveRequestSelection("local/wire", "master", "medium", Cwd: "/old");
        await AppendAsync(f, [InputRow("work")]);
        await f.Owner.Entry.SaveLane.AdoptEffectiveSelectionAsync(original, false);
        await Switch(f);
        await f.RunAsync("one", async peer => await Play(peer, "s", "answer"));
        Cwd("/new");
        await f.RunAsync("two", async peer => await Play(peer, "s", "answer", false));
        Cwd("/old");
        await Switch(f, "foxwarm");
        Assert.True(await f.Owner.Entry.SaveLane.AdoptEffectiveSelectionAsync(original, false));
        var notices = f.Owner.Entry.Snapshot().History.Where(row => row.ToJsonString().Contains("session-settings-changed"));
        Assert.Equal(2, notices.Count());
        Assert.Contains("/old", notices.Last().ToJsonString());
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
        var result = await RuntimeTool(f, child.Id, "peer", false, entry);
        Assert.Contains("no-external", result);
        Assert.Null(ExternalRuntimeState.RuntimeName(child.Entry.Snapshot().AuthorityEnvelope));
    }

    [Theory]
    [InlineData("with: {kind: child, runtime: peer}", false)]
    [InlineData("targetAgent: {id: main}, with: {runtime: peer}", false)]
    [InlineData("with: {kind: child}", true)]
    [InlineData("targetAgent: {id: main}", true)]
    [InlineData("node: master, parent: {id: target}", true)]
    public async Task Switch_authorizes_the_actual_external_destination(string selector, bool allow)
    {
        await using var f = await NativeFixture();
        var child = await f.Main.Manager.CreateNamedAsync("main", "kid", null, null, parentSessionId: f.Owner.Id);
        child.Registry.TriggerOverride = _ => Task.CompletedTask;
        await f.Main.PolicyAsync($"version: 1\ndefaultAction: {(allow ? "deny" : "allow")}\nrules:\n"
            + "- {id: settings, op: session.control, action: allow}\n"
            + $"- {{id: destination, op: session.create, {selector}, action: {(allow ? "allow" : "deny")}}}\n");
        foreach (var preview in new[] { true, false })
        {
            var result = await RuntimeTool(f, child.Id, "peer", preview);
            Assert.Contains(allow ? "\"to\":\"peer\"" : "destination", result);
        }
        Assert.Equal(allow ? "peer" : null, ExternalRuntimeState.RuntimeName(child.Entry.Snapshot().AuthorityEnvelope));
    }

    [Fact]
    public async Task Switch_preview_of_a_top_level_session_uses_the_session_creation_kind()
    {
        await using var f = await NativeFixture();
        await f.Main.PolicyAsync("version: 1\ndefaultAction: deny\nrules:\n"
            + "- {id: settings, op: session.control, action: allow}\n"
            + "- {id: top, op: session.create, with: {kind: session, runtime: peer}, action: allow}\n");
        Assert.Contains("\"to\":\"peer\"", await RuntimeTool(f, f.Owner.Id, "peer", true));
    }

    [Fact]
    public async Task Switch_back_only_requires_settings_permission()
    {
        await using var f = await NativeFixture();
        var child = await f.Main.Manager.CreateNamedAsync("main", "kid", null, null, parentSessionId: f.Owner.Id, runtime: "peer");
        child.Registry.TriggerOverride = _ => Task.CompletedTask;
        await f.Main.PolicyAsync("version: 1\ndefaultAction: deny\nrules:\n- {id: settings, op: session.control, action: allow}\n");
        foreach (var preview in new[] { true, false })
            Assert.Contains("\"to\":\"foxwarm\"", await RuntimeTool(f, child.Id, "foxwarm", preview));
        Assert.Null(ExternalRuntimeState.RuntimeName(child.Entry.Snapshot().AuthorityEnvelope));
    }

    private static async Task<string> RuntimeTool(AcpRuntimeFixture f, string id, string runtime, bool preview,
        string entry = "builtin")
    {
        var manager = f.Main.Manager;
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
        var target = new JsonObject { ["sessionId"] = id, ["runtime"] = runtime, ["preview"] = preview };
        return entry switch
        {
            "command" => await Try("ctl", new JsonObject { ["command"] = $"session runtime {runtime} --session-id {id}" }),
            "unified" => await Try("ctl", new JsonObject
            {
                ["command"] = "tool call builtin:set_session_runtime --args @a",
                ["values"] = new JsonObject { ["a"] = target },
            }),
            _ => await Try("set_session_runtime", target),
        };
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
