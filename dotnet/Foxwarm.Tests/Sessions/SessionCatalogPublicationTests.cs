using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Tests;

public sealed class SessionCatalogPublicationTests
{
    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void Final_projections_notify_after_commit_and_salvage_healthy_restart_candidates(bool failMiddle)
    {
        using var temp = new TempDirectory();
        using var catalog = new SessionCatalog(temp.Path);
        var rows = new[] { "one", "two", "three" }.Select(id => SessionCatalogTests.Row(id, 0)).ToArray();
        catalog.Upsert(rows);
        foreach (var row in rows)
            row["queueLength"] = 1;
        if (failMiddle)
        {
            using var db = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = catalog.FilePath,
                Pooling = false,
            }.ToString());
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = """
                CREATE TRIGGER reject_projection BEFORE UPDATE ON session_catalog
                WHEN NEW.session_id = 'two' AND NEW.queue_length = 1
                BEGIN SELECT RAISE(ABORT,'projection rejected'); END;
                """;
            command.ExecuteNonQuery();
        }
        var visible = new List<string[]>();
        catalog.Changed += () => visible.Add(catalog.RestartIds());
        if (failMiddle)
        {
            Assert.Throws<AggregateException>(() => catalog.PublishFinalAuthorities(rows));
            Assert.Equal(2, visible.Count);
            Assert.Equal(new[] { "one", "three" }, catalog.RestartIds().Order());
        }
        else
        {
            catalog.PublishFinalAuthorities(rows);
            Assert.Equal(3, visible.Count);
            Assert.All(visible, ids => Assert.Equal(3, ids.Length));
        }
    }

    [Fact]
    public async Task Idle_committed_settings_failure_keeps_hot_projection_and_cold_newer_JSON_without_catalog_reconstruction()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        var models = HostModels.Parse(
            JsonNode
                .Parse(
                    """{"default":"a","providers":{"a":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["wire"]},"b":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["wire-b"]}}}"""
                )!
                .AsObject(),
            new JsonObject()
        );
        await using var manager = new SessionManager(data, work, options, models);
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "one", null, null);
        var runtime = new SessionRuntime(manager);
        manager.Catalog.File().BeforeAuthorityProjection = _ =>
            throw new IOException("Owned projection fault.");
        await Assert.ThrowsAsync<AuthorityCommittedException>(() =>
            runtime.UpdateSettingsAsync(owner.Id, new JsonObject { ["model"] = "b/wire-b" })
        );
        Assert.Equal(
            "b/wire-b",
            owner.Entry.Snapshot().AuthorityEnvelope["model"]!.GetValue<string>()
        );
        Assert.Null(manager.Catalog.Get(owner.Id)!["model"]);
        Assert.False(owner.Entry.Snapshot().Busy);
        Assert.Equal(
            "b/wire-b",
            new SessionListQueries(runtime).Projection(owner.Id)!["model"]!.GetValue<string>()
        );
        Assert.Single(manager.LocalProjections());
        var root = JsonNode.Parse(
            await File.ReadAllTextAsync(Path.Combine(data, "state", "sessions", owner.Id + ".json"))
        )!;
        Assert.Equal("b/wire-b", root["model"]!.GetValue<string>());
        // A separately instantiated real cold owner reads catalog membership + newer JSON.
        // The source Manager is deliberately kept unchanged: no copy or projection retry is used.
        await using var cold = new SessionManager(data, work, options, models);
        await cold.LoadAsync();
        Assert.Empty(cold.Owners());
        await cold.RequiredAsync(owner.Id);
        Assert.Equal(
            "b/wire-b",
            new SessionListQueries(new SessionRuntime(cold)).Projection(owner.Id)![
                "model"
            ]!.GetValue<string>()
        );
        Assert.Null(cold.Catalog.Get(owner.Id)!["model"]);
        Assert.Single(cold.LocalProjections());
        manager.Catalog.File().BeforeAuthorityProjection = null;
        await owner.Entry.SaveLane.SaveStrictAsync();
        owner.PublishStateChanged();
        Assert.Equal("b/wire-b", manager.Catalog.Get(owner.Id)!["model"]!.GetValue<string>());
        Assert.Empty(manager.LocalProjections());
    }
}
