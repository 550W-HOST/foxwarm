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
        using (var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = f.Database,
            Pooling = false,
        }.ToString()))
        {
            connection.Open();
            using var command = connection.CreateCommand();
            command.CommandText = "ALTER TABLE archive_checkpoints DROP COLUMN last_fact_block_id";
            command.ExecuteNonQuery();
        }
        Assert.Equal(17, archive.VectorCheckpoint().LastIndexedBlockId);
        Assert.Equal(0, archive.VectorCheckpoint().CompleteBlockId);
        archive.Initialize();
        using (var table = new VectorTable())
        {
            await table.OpenAsync(f.Dense);
            var row = Assert.Single(VectorRows.Facts(blocks[0]));
            row["vector"] = new JsonArray(VectorEmbeddingPeer.Embedding("violet")
                .Select(value => (JsonNode?)JsonValue.Create((double)value)).ToArray());
            await table.AddAsync([row], merge: true);
        }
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
