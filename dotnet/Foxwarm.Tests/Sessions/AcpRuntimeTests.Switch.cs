using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    private static async Task<AcpRuntimeFixture> NativeFixture()
    {
        var f = await AcpRuntimeFixture.CreateAsync();
        f.Owner = f.Main.Target;
        return f;
    }

    private static Task<JsonObject> Switch(AcpRuntimeFixture f, string runtime = "peer", bool preview = false) =>
        f.Main.Manager.SwitchRuntimeAsync(f.Owner, runtime, preview);

    // Limits the next Foxwarm context to this many tokens of history beside the prompt and the tools.
    // Both grow with the framework's own text, so they are measured in the Session, not assumed.
    private static async Task<int> LimitHistory(AcpRuntimeFixture f, int tokens)
    {
        await Switch(f, "foxwarm");
        var prompt = SessionWait.Text(f.Owner.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"])!;
        var tools = f.Main.Manager.ModelDefinitions(f.Owner).ToJsonText();
        await Switch(f);
        var used = CompactCandidateBuilder.Tokens(prompt) + CompactCandidateBuilder.Tokens(tools);
        var threshold = (int)Math.Ceiling((used + tokens) / CompactPlannerHistory.InputFraction);
        f.Owner.Entry.WithState(state => state.AuthorityEnvelope["compactThresholdTokens"] = threshold);
        return threshold;
    }

    private static JsonObject InputRow(string text) => TranscriptRow("user", new JsonObject { ["text"] = text });

    private static async Task<string> Play(AcpPeerConnection peer, string id, string text, bool fresh = true)
    {
        var (open, _) = await peer.OpenAsync(id);
        Assert.Equal(fresh ? "session/new" : "session/resume", SessionWait.Text(open["method"]));
        var prompt = await peer.NextAsync("session/prompt");
        var body = string.Concat(prompt["params"]!["prompt"]!.AsArray().Select(p => SessionWait.Text(p?["text"])));
        await peer.ChunkAsync(id, text);
        await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
        return body;
    }

    [Fact]
    public async Task Switch_preserves_native_settings_and_never_stores_or_resends_a_handoff()
    {
        await using var f = await NativeFixture();
        f.Owner.Entry.WithState(state =>
        {
            state.AuthorityEnvelope["model"] = "local/wire";
            state.AuthorityEnvelope["effort"] = "medium";
        });
        await AppendAsync(f, [InputRow("past-input"), TranscriptRow("model",
            new JsonObject { ["thinking"] = "private-thought" }, new JsonObject { ["text"] = "past-answer" })]);
        var before = f.Owner.Entry.Snapshot();
        var preview = await Switch(f, preview: true);
        Assert.Equal(2, preview["messages"]!.GetValue<int>());
        Assert.Equal(before.NextMessageSeq, f.Owner.Entry.Snapshot().NextMessageSeq);
        for (var cycle = 0; cycle < 2; cycle++)
        {
            await Switch(f);
            Assert.Null(f.Owner.Entry.Snapshot().AuthorityEnvelope["model"]);
            Assert.Contains("Peer-only rule", SessionWait.Text(f.Owner.Entry.Snapshot().AuthorityEnvelope["persistentMemorySnapshot"]));
            string? body = null;
            await f.RunAsync("input-" + cycle, async peer => body = await Play(peer, "s" + cycle, "answer-" + cycle));
            Assert.Null(f.Failure);
            Assert.DoesNotContain("private-thought", body);
            foreach (var label in new[] { "past-input", "past-answer", "input-" + cycle, "<foxwarm-handoff" })
                Assert.Equal(2, body!.Split(label).Length);
            if (cycle > 0)
                Assert.Equal(2, body!.Split("answer-0").Length);
            await f.RunAsync("followup", async peer => body = await Play(peer, "s" + cycle, "followed", false));
            Assert.Equal("followup", body);
            await Switch(f, "foxwarm");
            var current = f.Owner.Entry.Snapshot();
            Assert.Equal("local/wire", SessionWait.Text(current.AuthorityEnvelope["model"]));
            Assert.Equal("medium", SessionWait.Text(current.AuthorityEnvelope["effort"]));
            Assert.DoesNotContain("Peer-only rule", SessionWait.Text(current.AuthorityEnvelope["persistentMemorySnapshot"]));
            Assert.DoesNotContain(current.History, row => row.ToJsonString().Contains("foxwarm-handoff"));
            Assert.Equal(2 * (cycle + 1), current.History.Count(row => row.ToJson()["__meta"]?["runtimeSwitch"] is not null));
        }
    }

    [Fact]
    public async Task Switch_counts_utf8_after_reserving_the_actual_input_and_does_not_change_history()
    {
        await using var f = await NativeFixture();
        var query = "狐狸";
        var large = new string('中', 53000);
        await AppendAsync(f, [InputRow(large), TranscriptRow("model", new JsonObject { ["text"] = "keep-this-answer" })]);
        var preview = await Switch(f, preview: true);
        var exact = RuntimeTransfer.PromptBytes - preview["textBytes"]!.GetValue<int>() - Encoding.UTF8.GetByteCount(query);
        Assert.True(exact > 0);
        await Switch(f);
        var input = query + new string('x', exact);
        string? body = null;
        await f.RunAsync(input, async peer => body = await Play(peer, "first", "reply"));
        Assert.Equal(RuntimeTransfer.PromptBytes, Encoding.UTF8.GetByteCount(body!));
        Assert.EndsWith(input, body);
        Assert.Contains(large, body);
        await Switch(f, "foxwarm");
        await Switch(f);
        await f.RunAsync(input + "!", async peer => body = await Play(peer, "second", "reply"));
        Assert.DoesNotContain(large, body);
        Assert.Contains("keep-this-answer", body);
        Assert.EndsWith(input + "!", body);
        Assert.True(Encoding.UTF8.GetByteCount(body!) <= RuntimeTransfer.PromptBytes);
        Assert.Contains(large, f.Owner.Entry.Snapshot().History[0].ToJson()["parts"]![0]!["text"]!.GetValue<string>());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Switch_recovers_pending_input_only_before_submission(bool submitted)
    {
        await using var f = await NativeFixture();
        await AppendAsync(f, [InputRow("old-input")]);
        await Switch(f);
        var authority = Path.Combine(f.Main.Data, "state", "sessions", f.Owner.Id + ".json");
        string? disk = null;
        await f.RunAsync("unseen-input", async peer =>
        {
            if (submitted)
            {
                await peer.OpenAsync("s");
                await peer.NextAsync("session/prompt");
            }
            else
                await peer.NextAsync("initialize");
            disk = await File.ReadAllTextAsync(authority);
            await peer.DisposeAsync();
        });
        Assert.Equal(!submitted, f.Checkpoint.ContainsKey(RuntimeTransfer.Pending));
        string? body = null;
        await f.RunAsync(null, async peer => body = await Play(peer, "s", "recovered", !submitted));
        Assert.Equal("complete", SessionWait.Text(f.Checkpoint["status"]));
        Assert.Equal(!submitted, body!.Contains("<foxwarm-handoff"));
        Assert.Equal(!submitted, body.Contains("old-input"));
        Assert.Equal(!submitted, body.Contains("unseen-input"));
        await f.Main.Manager.ShutdownAsync();
        await File.WriteAllTextAsync(authority, disk);
        await using var reopened = new SessionManager(f.Main.Data, f.Main.Work,
            new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "", "", "", 100),
            new ModelConfiguration(f.Main.Data).Models);
        await reopened.LoadMainHostAsync();
        var owner = await reopened.RequiredAsync(f.Owner.Id);
        var snapshot = owner.Entry.Snapshot();
        var checkpoint = snapshot.AuthorityEnvelope["externalRuntime"]!.AsObject();
        Assert.Equal(submitted ? "interrupted" : "new", SessionWait.Text(checkpoint["status"]));
        Assert.Equal(!submitted, checkpoint.ContainsKey(RuntimeTransfer.Pending));
        var seq = Assert.Single(snapshot.History, r => r.ToJsonString().Contains("unseen-input")).Sequence;
        Assert.Equal(submitted, RuntimeTransfer.Frontier(checkpoint) >= seq);
        await reopened.ShutdownAsync();
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Switch_frontier_commit_distinguishes_storage_and_projection_failures(bool committed)
    {
        await using var f = await NativeFixture();
        await AppendAsync(f, [InputRow("prior-turn")]);
        await Switch(f);
        var armed = false;
        var failed = false;
        void Inject(string id)
        {
            if (id != f.Owner.Id || !armed || failed)
                return;
            // The session/new result has been published. The next checkpoint submits the input.
            if (SessionWait.Text(f.Checkpoint["sessionId"]) != "s")
                return;
            failed = true;
            throw new IOException("injected frontier failure");
        }
        if (committed)
            f.Main.Manager.Catalog.File().BeforeAuthorityProjection = Inject;
        else
            f.Main.WriteStage = (id, stage) =>
            {
                if (stage == AtomicJsonWriteStage.BeforeRename)
                    Inject(id);
            };
        var run = f.RunAsync("real-input", async peer =>
        {
            armed = true;
            await peer.OpenAsync("s");
            Assert.True(await peer.ClosedAsync());
        });
        if (committed)
            await Assert.ThrowsAsync<AuthorityCommittedException>(() => run);
        else
            await run;
        Assert.True(failed);
        Assert.Equal(!committed, f.Checkpoint.ContainsKey(RuntimeTransfer.Pending));
        Assert.Equal(committed ? "interrupted" : "new", SessionWait.Text(f.Checkpoint["status"]));
        string? body = null;
        await f.RunAsync(null, async peer => body = await Play(peer, "s", "recovered", !committed));
        Assert.Equal("complete", SessionWait.Text(f.Checkpoint["status"]));
        Assert.Equal(!committed, body!.Contains("prior-turn"));
        Assert.Equal(!committed, body.Contains("real-input"));
    }

    [Fact]
    public async Task Switch_preserves_pending_input_across_external_runtimes_and_drops_it_on_delete()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync(secondRuntime: true);
        f.Owner = f.Main.Target;
        await AppendAsync(f, [InputRow("earlier"), TranscriptRow("model", new JsonObject { ["text"] = "earlier answer" })]);
        await Switch(f);
        await f.RunAsync("retained", async peer =>
        {
            await peer.NextAsync("initialize");
            await peer.DisposeAsync();
        });
        await Switch(f, "alternate");
        await Switch(f);
        Assert.True(ExternalRuntimeState.CanContinue(f.Owner.Entry.Snapshot().AuthorityEnvelope));
        string? body = null;
        await f.RunAsync(null, async peer => body = await Play(peer, "new-id", "done"));
        Assert.Equal("complete", SessionWait.Text(f.Checkpoint["status"]));
        Assert.Equal(2, body!.Split("retained").Length);
        Assert.EndsWith("\n</foxwarm-handoff>\n\nretained", body);
        await Switch(f, "alternate");
        await f.RunAsync("to-delete", async peer =>
        {
            await peer.NextAsync("initialize");
            await peer.DisposeAsync();
        });
        var rows = f.Owner.Entry.Snapshot().History.ToArray();
        var input = Array.FindIndex(rows, row => row.ToJsonString().Contains("to-delete"));
        Assert.True(input >= 0);
        await f.Owner.Entry.SaveLane.DeleteMessagesAsync(input - rows.Length);
        Assert.False(ExternalRuntimeState.CanContinue(f.Owner.Entry.Snapshot().AuthorityEnvelope));
    }

    [Fact]
    public async Task Switch_preview_and_execution_share_permissions_and_reject_stale_confirmation()
    {
        await using var f = await NativeFixture();
        var manager = f.Main.Manager;
        var (query, _) = await manager.ExecuteAgentToolAsync(f.Owner, "set_session_runtime", new JsonObject());
        Assert.Equal("foxwarm", SessionWait.Text(query["runtime"]));
        Assert.Contains("peer", query["choices"]!.AsArray().Select(SessionWait.Text));
        var (denied, _) = await manager.ExecuteAgentToolAsync(f.Owner, "set_session_runtime",
            new JsonObject { ["sessionId"] = "external", ["runtime"] = "foxwarm", ["preview"] = true });
        Assert.NotNull(denied["error"]);
        var preview = await Switch(f, preview: true);
        await AppendAsync(f, [InputRow("arrived while reading the preview")]);
        await Assert.ThrowsAsync<InvalidOperationException>(() => manager.SwitchRuntimeAsync(f.Owner, "peer", false,
            "foxwarm", preview["historyVersion"]!.GetValue<long>(), preview["nextMessageSeq"]!.GetValue<long>()));
        f.Owner.Entry.WithState(state => state.Busy = true);
        try
        {
            await Assert.ThrowsAsync<InvalidOperationException>(() => Switch(f));
        }
        finally
        {
            f.Owner.Entry.WithState(state => state.Busy = false);
        }
        Assert.False(ExternalRuntimeState.IsExternal(f.Owner.Entry.Snapshot().AuthorityEnvelope));
    }

    [Fact]
    public async Task Switch_trims_old_tool_output_only_on_the_handoff_and_strips_external_thinking_on_return()
    {
        await using var f = await NativeFixture();
        var output = new string('t', 170000);
        await AppendAsync(f, [
            TranscriptRow("model", new JsonObject { ["functionCall"] = new JsonObject
            {
                ["id"] = "read-1", ["name"] = "read", ["args"] = new JsonObject { ["filePath"] = "notes" },
            } }),
            TranscriptRow("tool", new JsonObject { ["functionResponse"] = new JsonObject
            {
                ["tool_use_id"] = "read-1", ["name"] = "read", ["response"] = new JsonObject { ["output"] = output },
            } }),
            InputRow(new string('a', 100000)),
            TranscriptRow("model", new JsonObject { ["text"] = "ready" }),
        ]);
        var preview = await Switch(f, preview: true);
        Assert.Equal(1, preview["pruned"]!.GetValue<int>());
        await Switch(f);
        string? prompt = null;
        await f.RunAsync("go", async peer =>
        {
            await peer.OpenAsync("target");
            var request = await peer.NextAsync("session/prompt");
            prompt = request["params"]!["prompt"]!.ToJsonString();
            await peer.ChunkAsync("target", "hidden-external", thought: true);
            await peer.ChunkAsync("target", "shown-external");
            await peer.RespondAsync(request, AcpPeerConnection.EndTurn());
        });
        Assert.Contains("historical tool response pruned", prompt);
        Assert.DoesNotContain(output, prompt);
        Assert.Contains(output, f.Owner.Entry.Snapshot().History[1].ToJsonString());
        await Switch(f, "foxwarm");
        var rows = f.Owner.Entry.Snapshot().History.Materialize();
        Assert.Contains(rows, row => row.ToJsonString().Contains("hidden-external"));
        var request = ConcreteRequestHistory.Prepare(rows, "local/wire");
        Assert.DoesNotContain(request, row => row.ToJsonString().Contains("hidden-external"));
        Assert.Contains(request, row => row.ToJsonString().Contains("shown-external"));
        Assert.Contains(request, row => row.ToJsonString().Contains(output));
    }

    [Fact]
    public async Task Switch_hydrates_only_the_three_latest_historical_images_in_order()
    {
        await using var f = await NativeFixture();
        foreach (var width in new[] { 4, 5, 6, 7 })
        {
            var row = TranscriptRow("user", new JsonObject
            {
                ["inlineData"] = new JsonObject
                {
                    ["mimeType"] = "image/png",
                    ["data"] = Convert.ToBase64String(ImageCodecTests.Raster(SkiaSharp.SKEncodedImageFormat.Png, width)),
                },
            });
            await f.Main.Manager.Images.ExternalizeMessageAsync(row);
            await AppendAsync(f, [row]);
        }
        Assert.Equal(3, (await Switch(f))["images"]!.GetValue<int>());
        var widths = new List<int>();
        await f.RunAsync("inspect", async peer =>
        {
            await peer.OpenAsync("s");
            var request = await peer.NextAsync("session/prompt");
            foreach (var part in request["params"]!["prompt"]!.AsArray().OfType<JsonObject>())
            {
                if (SessionWait.Text(part["type"]) != "image")
                    continue;
                using var image = SkiaSharp.SKBitmap.Decode(Convert.FromBase64String(part["data"]!.GetValue<string>()));
                widths.Add(image.Width);
            }
            await peer.ChunkAsync("s", "read");
            await peer.RespondAsync(request, AcpPeerConnection.EndTurn());
        });
        Assert.Equal([5, 6, 7], widths);
    }

    [Fact]
    public async Task Switch_overflow_blocks_survive_rolling_and_restore_without_duplicate_rows()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await LimitHistory(f, 3000);
        await AppendAsync(f, Enumerable.Range(1, 400).Select(i => InputRow($"row-{i}:" + new string('x', 300))));
        await f.RunAsync("tail", async peer => await Play(peer, "first", "answer"));
        var native = await Switch(f, "foxwarm");
        Assert.True(native["omitted"]!.GetValue<int>() > 0);
        var block = f.Owner.Entry.Snapshot().History[0].ToJson();
        Assert.NotNull(block["__meta"]?["contextBlock"]);
        Assert.Contains("ctl history recall msg#1-", SessionWait.Text(block["parts"]?[0]?["text"]));
        await Switch(f);
        await f.RunAsync("another", async peer =>
        {
            var body = await Play(peer, "fresh", "answer");
            Assert.Contains("CTX-BLOCK", body);
            Assert.DoesNotContain("row-1:", body);
        });
        await AppendAsync(f, Enumerable.Range(1, 300).Select(i => TranscriptRow("model", new JsonObject { ["text"] = "later-" + i })));
        var rolled = f.Owner.Entry.Snapshot();
        Assert.True(AcpHistory.Read(rolled.AuthorityEnvelope).Count > 0);
        var visible = VisibleRows(f);
        Assert.Equal(Enumerable.Range(1, (int)rolled.NextMessageSeq - 1).Select(i => (long)i), visible.Select(Seq));
        await Switch(f, "foxwarm");
        var restored = f.Owner.Entry.Snapshot();
        Assert.False(restored.AuthorityEnvelope.ContainsKey(AcpHistory.Key));
        Assert.True(JsonNode.DeepEquals(block, restored.History[0].ToJson()));
        Assert.Single(restored.History, row => row.ToJsonString().Contains("later-300"));
    }
}
