using System.Text.Json.Nodes;
using Foxwarm.Vector;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

[Collection("Vector native")]
public sealed class VectorStartupRecoveryTests
{
    [Fact]
    public async Task Corrupt_derived_manifest_stays_unavailable_until_the_owner_reopens_after_repair()
    {
        await using var f = await VectorFixture.CreateAsync();
        const string id = "main/missed";
        var configuration = f.Configuration(child: true);
        await using (var seed = new VectorService(f.Data, configuration))
        {
            await seed.StartAsync();
            await seed.WaitForStartupAsync();
        }

        // Lance v2 inverts version numbers in filenames, so the smallest is the newest.
        var versions = Path.Combine(f.Dense, "messages_v7.lance", "_versions");
        var manifest = Directory.GetFiles(versions, "*.manifest").Order().First();
        var original = await File.ReadAllBytesAsync(manifest);
        await File.WriteAllBytesAsync(manifest, []);
        await using (var broken = new VectorService(f.Data, configuration))
        {
            await Assert.ThrowsAnyAsync<Exception>(() => broken.StartAsync());
            Assert.Equal("worker", broken.Mode);
            var error = await Assert.ThrowsAsync<VectorUnavailableException>(() =>
                broken.SearchAsync("violet", 5)
            );
            Assert.Equal("VECTOR_UNAVAILABLE", error.Code);
            f.Append(id, 1, "violet source");
            f.Archive(id).WriteBlocks([f.Block(id)]);
            await Assert.ThrowsAsync<VectorUnavailableException>(() => broken.ScheduleAsync(id, 1, 0, 1));
            Assert.Empty(f.Peer.Requests);
        }
        Assert.Equal(0, new FileInfo(manifest).Length);

        await File.WriteAllBytesAsync(manifest, original);
        await using var recovered = new VectorService(f.Data, configuration);
        await recovered.StartAsync();
        await recovered.WaitForStartupAsync();
        Assert.True(recovered.Ready);
        Assert.Contains((await recovered.SearchAsync("violet", 5)).Hits,
            hit => hit["matched_facts"] is JsonArray { Count: 1 });
    }

    [Fact]
    public async Task Upgrade_resumes_partial_fact_coverage_without_repeating_stored_embeddings()
    {
        await using var f = await VectorFixture.CreateAsync();
        const string id = "main/upgrade";
        f.Append(id, 1, "violet source");
        var archive = f.Archive(id);
        var blocks = Enumerable.Range(1, 17).Select(i => f.Block(id, i)).ToArray();
        archive.WriteBlocks(blocks);
        // Old summary checkpoint, one successful hook, then lost notifications.
        archive.SetVectorCheckpoint(raw: 1, block: 17);
        Execute(f, "ALTER TABLE archive_checkpoints DROP COLUMN last_fact_block_id");
        Assert.Equal(17, archive.VectorCheckpoint().LastIndexedBlockId);
        Assert.Equal(0, archive.VectorCheckpoint().CompleteBlockId);
        archive.Initialize();
        await SeedFactAsync(f, blocks[0]);
        f.Peer.BeforeResponse = input =>
        {
            f.Peer.Fail = input.Contains("B#17,");
            return Task.CompletedTask;
        };
        await using (var owner = new VectorService(f.Data, f.Configuration()))
        {
            await owner.StartAsync();
            await owner.WaitForStartupAsync();
            Assert.Equal(16, archive.VectorCheckpoint().CompleteBlockId);
            Assert.Equal(17, archive.VectorCheckpoint().LastIndexedBlockId);
            Assert.Equal(16, f.Peer.Requests.Count);
            Assert.All(f.Peer.Requests, r => Assert.StartsWith("Memory fact (", r.Input));
        }
        f.Peer.Requests.Clear();
        f.Peer.BeforeResponse = null;
        f.Peer.Fail = false;
        await using var recovered = new VectorService(f.Data, f.Configuration());
        await recovered.StartAsync();
        await recovered.WaitForStartupAsync();
        Assert.Equal(17, archive.VectorCheckpoint().CompleteBlockId);
        Assert.Contains("B#17,", Assert.Single(f.Peer.Requests).Input);
    }

    private static async Task SeedFactAsync(VectorFixture f, Foxwarm.Sessions.ArchiveBlockRecord block)
    {
        using var table = new VectorTable();
        await table.OpenAsync(f.Dense);
        var row = Assert.Single(VectorRows.Facts(block));
        row["vector"] = new JsonArray(VectorEmbeddingPeer.Embedding("violet")
            .Select(value => (JsonNode?)JsonValue.Create((double)value)).ToArray());
        await table.AddAsync([row], merge: true);
    }

    private static void Execute(VectorFixture f, string sql)
    {
        using var connection = new SqliteConnection(
            new SqliteConnectionStringBuilder { DataSource = f.Database, Pooling = false }.ToString()
        );
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        command.ExecuteNonQuery();
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Fork_from_an_older_writer_batches_short_appends_until_its_first_local_block(
        bool duringDowngrade
    )
    {
        await using var f = await VectorFixture.CreateAsync();
        const string parent = "main/parent", fork = "main/fork";
        var source = f.Archive(parent);
        f.Append(parent, 1, "violet source");
        source.WriteBlocks([f.Block(parent), f.Block(parent, 2)]);
        if (duringDowngrade)
        {
            await using var first = new VectorService(f.Data, f.Configuration());
            await first.StartAsync();
            await first.WaitForStartupAsync();
            Assert.Equal(2, source.VectorCheckpoint().CompleteBlockId);
            f.Peer.Requests.Clear();
        }
        // The older writer advances summaries through block 5; only its last fact hook succeeds.
        source.WriteBlocks([f.Block(parent, 3), f.Block(parent, 4), f.Block(parent, 5)]);
        source.SetVectorCheckpoint(raw: 1, block: 5);
        await SeedFactAsync(f, f.Block(parent, 5));
        var branch = f.Archive(fork);
        branch.EnsureBranch(parent, 1, 5);
        if (duringDowngrade)
        {
            Execute(f, """
                INSERT OR REPLACE INTO archive_checkpoints
                  (session_id, raw_last_indexed_seq, raw_tail_start_seq, last_indexed_block_id, updated_at)
                VALUES ('main/fork', 1, 2, 5, 1)
                """);
        }
        else
        {
            Execute(f, "ALTER TABLE archive_checkpoints DROP COLUMN last_fact_block_id");
            branch.Initialize();
        }
        await using var owner = new VectorService(f.Data, f.Configuration());
        await owner.StartAsync();
        await owner.WaitForStartupAsync();
        await owner.ForceAsync(fork, 1, 5);
        Assert.Equal(5, branch.VectorCheckpoint().CompleteBlockId);
        var missing = duringDowngrade ? new[] { 3, 4 } : new[] { 1, 2, 3, 4 };
        Assert.Equal(missing.Length, f.Peer.Requests.Count);
        foreach (var number in missing)
            Assert.Contains(f.Peer.Requests, r => r.Input.Contains($"B#{number},"));
        f.Peer.Requests.Clear();
        for (var seq = 2; seq <= 13; seq++)
        {
            f.Append(fork, seq, "short reply " + seq);
            await owner.ScheduleAsync(fork, seq, 5, 5);
        }
        var status = await owner.StatusAsync(fork);
        Assert.NotNull(status["maxLatencyDeadline"]);
        Assert.Equal(12, VectorRuntime.Integer(status["pendingMessageCount"]));
        Assert.Empty(f.Peer.Requests);

        branch.WriteBlocks([f.Block(fork, 6, 2, 13)]);
        await owner.ForceAsync(fork, 13, 6);
        Assert.Equal(6, branch.VectorCheckpoint().CompleteBlockId);
        Assert.Contains("B#6,", Assert.Single(f.Peer.Requests, r => r.Input.StartsWith("Memory fact (")).Input);
    }

    [Fact]
    public async Task Deleted_moved_session_recovers_only_missing_facts_under_its_canonical_agent()
    {
        await using var f = await VectorFixture.CreateAsync();
        const string oldId = "alpha/old", id = "beta/arrived";
        await using (var manager = await f.ManagerAsync())
        {
            await manager.Vector.WaitForStartupAsync();
            await manager.CreateAgentAsync("alpha", false);
            await manager.CreateAgentAsync("beta", false);
            var caller = await manager.CreateNamedAsync("alpha", "caller", null, null);
            var source = await manager.CreateNamedAsync("alpha", "old", null, null);
            await ForkClearLifecycleTests.AppendAsync(source, VectorFixture.Message("violet source"));
            var archive = f.Archive(oldId);
            await source.Entry.SaveLane.CommitCompactionAsync(state =>
            {
                var envelope = (JsonObject)state.AuthorityEnvelope.DeepClone();
                envelope["nextBlockId"] = 2;
                return new(
                    state.Snapshot() with { AuthorityEnvelope = envelope },
                    [f.Block(oldId)],
                    [],
                    live => live.AuthorityEnvelope["nextBlockId"] = 2
                );
            });
            await VectorStorageTests.UntilAsync(() => archive.VectorCheckpoint().CompleteBlockId == 1);
            await manager.ForceVectorIndexAsync(source);
            Assert.Single(f.Peer.Requests, r => r.Input.StartsWith("Memory fact ("));
            archive.WriteBlocks([f.Block(oldId, 2)]);
            archive.SetVectorCheckpoint(block: 2, facts: 0);
            await manager.MoveIdentityAsync(caller, new JsonObject
            {
                ["sessionId"] = oldId,
                ["newAgentName"] = "beta",
                ["newSessionId"] = "arrived",
            });
            await manager.DeleteAsync(id);
        }
        f.Peer.Requests.Clear();
        await using var recovered = new VectorService(f.Data, f.Configuration());
        await recovered.StartAsync();
        await recovered.WaitForStartupAsync();
        Assert.Contains("B#2,", Assert.Single(f.Peer.Requests).Input);
        var hits = (await recovered.SearchAsync("violet", 5, new(Agent: "beta"))).Hits;
        Assert.Contains(hits, hit => hit["session_id"]!.ToString() == id && hit["matched_facts"] is JsonArray { Count: 1 });
        Assert.DoesNotContain((await recovered.SearchAsync("violet", 5, new(Agent: "alpha"))).Hits,
            hit => hit["block_id"]?.ToString() == "2");
    }
}
