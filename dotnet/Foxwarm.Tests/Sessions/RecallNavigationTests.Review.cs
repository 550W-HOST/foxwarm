using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Tests;

public sealed partial class RecallNavigationTests
{
    private static Task ReplaceActiveAsync(SessionOwner owner, params JsonObject[] rows) =>
        owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var history = SessionHistory.FromJson(rows);
            return new CanonicalAppendPreparation(
                state.Snapshot() with
                {
                    History = history,
                },
                [],
                live => live.History.Reset(history)
            );
        });

    // 2,125 leaves of 40 messages merged pairwise until at most 12 top-level blocks
    // remain (4,238 blocks): the shape of a long Session after automatic compaction.
    private static List<ArchiveBlockRecord> BalancedTree(string owner)
    {
        const int leaves = 2125;
        var blocks = Enumerable
            .Range(1, leaves)
            .Select(i => new ArchiveBlockRecord(
                owner,
                "main",
                i,
                1,
                "message",
                i * 40 - 39,
                i * 40,
                null,
                i * 40 - 39,
                i * 40,
                1000,
                2000,
                "short summary",
                null,
                3000
            ))
            .ToList();
        var current = blocks.ToList();
        var id = leaves;
        while (current.Count > 12)
        {
            var next = new List<ArchiveBlockRecord>();
            foreach (var pair in current.Chunk(2))
            {
                if (pair.Length < 2)
                    continue;
                var (a, b) = (pair[0], pair[1]);
                var parent = new ArchiveBlockRecord(
                    owner,
                    "main",
                    ++id,
                    a.Level + 1,
                    "block",
                    a.Id,
                    b.Id,
                    new JsonArray(a.Id, b.Id),
                    a.RawStartSeq,
                    b.RawEndSeq,
                    1000,
                    2000,
                    "short summary",
                    null,
                    3000
                );
                blocks.Add(parent);
                next.Add(parent);
            }
            current = next;
        }
        return blocks;
    }

    // n leaves of 40 messages, each rewritten once by a single-child L2 block: n
    // disjoint top-level blocks over an 40·n message span.
    private static ArchiveBlockRecord[] WideTree(string owner, int n)
    {
        ArchiveBlockRecord Row(int id, int level, int leaf, JsonArray? ids) =>
            new(
                owner,
                "main",
                id,
                level,
                level == 1 ? "message" : "block",
                level == 1 ? leaf * 40 - 39 : leaf,
                level == 1 ? leaf * 40 : leaf,
                ids,
                leaf * 40 - 39,
                leaf * 40,
                1000,
                2000,
                "short summary",
                null,
                3000
            );
        return Enumerable
            .Range(1, n)
            .Select(i => Row(i, 1, i, null))
            .Concat(Enumerable.Range(1, n).Select(i => Row(n + i, 2, i, new JsonArray(i))))
            .ToArray();
    }

    private static async Task<IReadOnlyList<ArchiveBlockTopology>> SeedTreeAsync(
        SessionOwner owner,
        IReadOnlyList<ArchiveBlockRecord> blocks
    )
    {
        owner.Archive.WriteBlocks(blocks);
        var reader = new ArchiveContextReader(owner.Archive);
        var roots = new ArchiveTopologyIndex(reader.Topology()).Frontier;
        var byId = blocks.ToDictionary(block => block.Id);
        await ReplaceActiveAsync(owner, roots.Select(row => byId[row.Id].ToMessage()).ToArray());
        return roots;
    }

    [Fact]
    public async Task Default_preview_keeps_message_text_when_coverage_chains_are_long()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            Enumerable
                .Range(1, 240)
                .Select(seq => VectorFixture.Message($"archive detail {seq}"))
                .ToArray()
        );
        var roots = await SeedTreeAsync(owner, BalancedTree(owner.Id));
        Assert.Equal(12, roots.Count);
        // Five seven-message windows, each across two leaves with long parent chains.
        JsonObject Hit(int first) =>
            new()
            {
                ["session_id"] = owner.Id,
                ["kind"] = "raw",
                ["start_seq"] = first,
                ["end_seq"] = first + 6,
                ["chunk_text"] = "archive detail",
            };
        var scope = f.Manager.ResolveVectorScope(owner, new() { ["scope"] = "current-session" });
        var selected = VectorRecall.Reload(
            f.Manager.ArchiveReader,
            [Hit(38), Hit(78), Hit(118), Hit(158), Hit(198)],
            "archive detail",
            5,
            scope.Options,
            scope.SessionId,
            null,
            navigation: new(f.Manager.ArchiveReader, RecallActiveContext.For(owner))
        );
        Assert.Equal(5, selected.Items.Count);
        Assert.True(selected.Items[0].Navigation!.Length > 300);
        var preview = new ContextPreviewRenderer(new(), 1000).RenderItems(
            selected.Items,
            "",
            matched => $"showing {matched}",
            "empty",
            maxItems: 5
        );
        if (Environment.GetEnvironmentVariable("FOXWARM_RECALL_TRANSCRIPTS") is { Length: > 0 } dir)
        {
            Directory.CreateDirectory(dir);
            File.WriteAllText(Path.Combine(dir, "long-chain-preview.txt"), preview);
        }
        Assert.Contains("archive detail 38", preview);
        Assert.Contains(" < … < B#", preview);
        Assert.DoesNotContain("[5 item(s)", preview);
        Assert.True(preview.Length <= 1000);

        // The same through the tool, with the default previewLength.
        var exact = await Recall(f.Manager, owner, new() { ["target"] = "msg#38-43" });
        Assert.Contains("archive detail 38", exact);
    }

    [Fact]
    public async Task Pruned_active_copy_does_not_count_as_in_context()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        var call = JsonNode
            .Parse(
                """{"role":"model","parts":[{"functionCall":{"id":"review-read","name":"read","args":{"filePath":"sample"}}}]}"""
            )!
            .AsObject();
        var result = JsonNode
            .Parse(
                """{"role":"tool","parts":[{"functionResponse":{"tool_use_id":"review-read","name":"read","response":{}}}]}"""
            )!
            .AsObject();
        result["parts"]![0]!["functionResponse"]!["response"]!["output"] =
            new string('a', 4000) + "hidden-middle-needle" + new string('b', 4000);
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            call,
            result,
            VectorFixture.Message(new string('x', 160000)),
            VectorFixture.Message("recent", "model")
        );
        await owner.Compactor.PruneToolsManuallyAsync();
        Assert.DoesNotContain("hidden-middle-needle", owner.History()[1].ToJsonString());

        var lookup = await Recall(
            f.Manager,
            owner,
            new() { ["text_query"] = "hidden-middle-needle" }
        );
        Assert.DoesNotContain("Left out", lookup);
        Assert.Contains("1 matching source record(s)", lookup);
        Assert.Contains("[Matched in omitted tool call/result content]", lookup);
        Assert.Contains("[msg#2 shortened copy in your active context]", lookup);
        // The unchanged rows still count as in context.
        var recent = await Recall(f.Manager, owner, new() { ["text_query"] = "recent" });
        Assert.Contains("[Left out 1 result(s) already in your active context.]", recent);
    }

    [Fact]
    public async Task Long_parent_chains_say_where_they_stop()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            VectorFixture.Message("detail 1"),
            VectorFixture.Message("detail 2")
        );
        // A chain of single-child rewrites, B#2..B#40, above leaf B#1.
        var blocks = new List<ArchiveBlockRecord> { Block(owner.Id, 1, 1, 1, 2, 1, 2, "base") };
        for (var i = 2; i <= 40; i++)
            blocks.Add(Block(owner.Id, i, 2, i - 1, i - 1, 1, 2, "rewrite", new JsonArray(i - 1)));
        owner.Archive.WriteBlocks(blocks);
        await ReplaceActiveAsync(owner, blocks[^1].ToMessage());

        var args = new JsonObject { ["target"] = "msg#1-2" };
        var structured = await ArchiveRecallTool.ExecuteAsync(
            f.Manager,
            owner,
            args,
            programmatic: true
        );
        var coverage = structured["coverage"]!.GetValue<string>();
        Assert.Contains("B#33 (L2) < … (more parents; open B#33)]", coverage);
        Assert.DoesNotContain("B#34", coverage);
        var text = await Recall(f.Manager, owner, (JsonObject)args.DeepClone());
        Assert.Contains("(more parents; open B#33)", text);
        var next = await Recall(f.Manager, owner, new() { ["target"] = "B#33" });
        Assert.Contains("\nParent: B#34 (L2) < ", next);
        Assert.Contains("< B#40 (L2, in context)\n", next);
    }

    [Fact]
    public async Task Wide_frontier_block_list_uses_one_topology_index()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        const int n = 2125;
        var roots = await SeedTreeAsync(owner, WideTree(owner.Id, n));
        Assert.Equal(n, roots.Count);
        var index = new ArchiveTopologyIndex(new ArchiveContextReader(owner.Archive).Topology());
        Assert.All(roots, row => Assert.Empty(index.Interleaved(row)));
        var list = await Recall(f.Manager, owner, new() { ["target"] = "blocks" });
        Assert.Contains($" of {n} top-level blocks:", list);
        Assert.DoesNotContain("interleaved", list);
    }

    // Many items that each just miss the remaining budget: skipping stays linear.
    [Fact]
    public void Skipping_items_that_do_not_fit_is_linear()
    {
        var body = new string('m', 200);
        PreviewItem Item(long seq) =>
            new($"[#{seq}] user:", body, body, null, Sequence: seq, Section: "in no block");
        string Render(int count)
        {
            var items = Enumerable.Range(1, count).Select(seq => Item(seq)).ToArray();
            return new ContextPreviewRenderer(new(), 1000).RenderItems(
                items,
                "",
                matched => $"showing {matched}",
                "empty"
            );
        }
        Render(50);
        var before = GC.GetAllocatedBytesForCurrentThread();
        var output = Render(2000);
        var allocated = GC.GetAllocatedBytesForCurrentThread() - before;
        Assert.Contains("[#1] user:", output);
        Assert.Matches(
            @"\[(\d+) item\(s\) \(#\d+(, #\d+)*(, …)?\) not displayed|\[\d+ item\(s\) \(#\d+–#2000\) not displayed",
            output
        );
        Assert.True(output.Length <= 1000);
        // Quadratic rescanning allocated over 200 MB here.
        Assert.True(allocated < 20_000_000, $"allocated {allocated} B");
    }

    [Fact]
    public async Task Run_labels_merge_only_consecutive_sequence_numbers()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        var owner = f.Owner;
        await ForkClearLifecycleTests.AppendAsync(
            owner,
            VectorFixture.Message("needle one"),
            VectorFixture.Message("plain two", "model"),
            VectorFixture.Message("needle three")
        );
        owner.Archive.WriteBlocks([Block(owner.Id, 1, 1, 2, 2, 2, 2, "middle")]);
        await ClearActiveAsync(owner);

        // Literal hits arrive newest first: #3, then #1; #2 is in B#1 between them.
        var literal = await Recall(f.Manager, owner, new() { ["text_query"] = "needle" });
        Assert.Contains("[msg#3 in no block]", literal);
        Assert.Contains("[msg#1 in no block]", literal);
        Assert.DoesNotContain("msg#1-3", literal);

        var records = owner.Archive.ReadEffectiveMessagesRange(1, 3);
        var summary = new ArchiveCoverage(owner.Archive, null).Summary([records[0], records[2]]);
        Assert.Equal("[msg#1 in no block]\n[msg#3 in no block]", summary!.Full);

        // A consecutive descending run still merges into one label.
        var descending = new ContextPreviewRenderer(new(), 20000).RenderItems(
            new long[] { 5, 4, 3, 1 }
                .Select(seq => new PreviewItem(
                    $"[#{seq}] user:",
                    "text",
                    "text",
                    null,
                    Sequence: seq,
                    Section: "in no block"
                ))
                .ToArray(),
            "",
            matched => $"showing {matched}",
            "empty"
        );
        Assert.Contains("[msg#3-5 in no block]\n[#5] user:", descending);
        Assert.Contains("[msg#1 in no block]\n[#1] user:", descending);
        Assert.DoesNotContain("[#4] user:\ntext\n\n[msg", descending);

        var exact = await Recall(
            f.Manager,
            owner,
            new() { ["target"] = "msg#1-3", ["previewLength"] = 20000 }
        );
        Assert.Contains("[msg#2 in raw span of B#1 (L1)]", exact);
    }

    [Fact]
    public async Task Literal_left_out_count_applies_the_result_filters()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        await ForkClearLifecycleTests.AppendAsync(f.Owner, VectorFixture.Message("active marker"));
        var filtered = await Recall(
            f.Manager,
            f.Owner,
            new() { ["text_query"] = "active marker", ["includeRegex"] = "UNMATCHABLE" }
        );
        Assert.DoesNotContain("Left out", filtered);
        var plain = await Recall(f.Manager, f.Owner, new() { ["text_query"] = "active marker" });
        Assert.Contains("[Left out 1 result(s) already in your active context.]", plain);
    }

    // Writes timings for the reviewer's cost shapes when FOXWARM_RECALL_COST names a
    // file; otherwise does nothing.
    [Fact]
    public async Task Cost_measurements()
    {
        var path = Environment.GetEnvironmentVariable("FOXWARM_RECALL_COST");
        if (string.IsNullOrEmpty(path))
            return;
        var log = new List<string>();
        async Task Measure(MainToolScriptTests.Fixture f, string label, string target)
        {
            var args = new JsonObject { ["target"] = target };
            await ArchiveRecallTool.ExecuteAsync(f.Manager, f.Owner, args);
            var clock = Stopwatch.StartNew();
            var before = GC.GetTotalAllocatedBytes(true);
            var result = await ArchiveRecallTool.ExecuteAsync(f.Manager, f.Owner, args);
            log.Add(
                $"{label} {target}: {clock.Elapsed.TotalMilliseconds:F1} ms, {GC.GetTotalAllocatedBytes(true) - before} B allocated, {result["output"]!.GetValue<string>().Length} chars"
            );
        }
        await using (var f = await MainToolScriptTests.Fixture.Create())
        {
            using (
                var db = new Microsoft.Data.Sqlite.SqliteConnection(
                    $"Data Source={f.Manager.ArchiveDatabase}"
                )
            )
            {
                db.Open();
                using var insert = db.CreateCommand();
                insert.CommandText = """
                    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<85000)
                    INSERT INTO archive_messages(session_id,seq,timestamp,role,message_json)
                    SELECT $s,i,i,'user',json_object('role','user','parts',json_array(json_object('text','archive detail '||i)),'__meta',json_object('seq',i,'timestamp',i)) FROM n
                    """;
                insert.Parameters.AddWithValue("$s", f.Owner.Id);
                insert.ExecuteNonQuery();
            }
            await SeedTreeAsync(f.Owner, BalancedTree(f.Owner.Id));
            foreach (var target in new[] { "msg#38-43", "B#1", "blocks" })
                await Measure(f, "balanced (85,000 messages, 4,238 blocks, 12 top-level)", target);
        }
        await using (var f = await MainToolScriptTests.Fixture.Create())
        {
            var roots = await SeedTreeAsync(f.Owner, WideTree(f.Owner.Id, 2125));
            var index = new ArchiveTopologyIndex(
                new ArchiveContextReader(f.Owner.Archive).Topology()
            );
            var clock = Stopwatch.StartNew();
            var before = GC.GetAllocatedBytesForCurrentThread();
            foreach (var row in roots)
                _ = index.Interleaved(row);
            log.Add(
                $"wide (4,250 blocks, 2,125 top-level) interleaving only: {clock.ElapsedMilliseconds} ms, {GC.GetAllocatedBytesForCurrentThread() - before} B allocated"
            );
            await Measure(f, "wide (4,250 blocks, 2,125 top-level)", "blocks");
        }
        await using (var f = await MainToolScriptTests.Fixture.Create())
        {
            // Plain 207-character messages read at the default budget.
            await ForkClearLifecycleTests.AppendAsync(
                f.Owner,
                Enumerable
                    .Range(1, 2000)
                    .Select(seq => VectorFixture.Message($"{seq:D6} " + new string('p', 200)))
                    .ToArray()
            );
            foreach (var target in new[] { "msg#1-500", "msg#1-1000", "msg#1-2000" })
                await Measure(f, "plain messages", target);
        }
        File.WriteAllLines(path, log);
    }
}
