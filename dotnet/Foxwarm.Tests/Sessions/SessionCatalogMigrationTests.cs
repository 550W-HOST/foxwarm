using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SessionCatalogMigrationTests
{
    [Fact]
    public async Task Source_migration_uses_current_authority_semantics_and_exact_catalog_membership_then_retires_candidates()
    {
        using var temp = new TempDirectory();
        var root = Path.Combine(temp.Path, "data");
        await Authority(root, "one");
        await Authority(root, "orphan");
        var path = Path.Combine(root, "state", "sessions", "one.json");
        var current = JsonNode.Parse(await File.ReadAllTextAsync(path))!.AsObject();
        current["model"] = "current";
        current["displayName"] = "old-context-copy";
        await File.WriteAllTextAsync(path, current.ToJsonString());
        var row = SessionCatalogTests.Row("one", 100);
        row["displayName"] = "Catalog name";
        row["model"] = "stale";
        row["queue"] = new JsonArray("stale catalog queue");
        row["promptCacheKey"] = "stale cache";
        var legacy = new JsonObject { ["sessions"] = new JsonObject { ["one"] = row } };
        var selected = Path.Combine(root, "state", "sessions.json");
        var bytes = legacy.ToJsonString();
        await File.WriteAllTextAsync(selected, bytes);
        await File.WriteAllTextAsync(selected + ".1.bak", "invalid old backup");
        using var catalog = new SessionCatalog(root);
        catalog.Initialize();
        Assert.Single(catalog.List());
        Assert.Equal("current", catalog.Get("one")!["model"]!.GetValue<string>());
        Assert.Equal("Catalog name", catalog.Get("one")!["displayName"]!.GetValue<string>());
        Assert.Equal(bytes, await File.ReadAllTextAsync(selected + ".pre-catalog-sqlite-v1.bak"));
        Assert.False(File.Exists(selected));
        Assert.False(File.Exists(selected + ".1.bak"));
        Assert.Equal(current.ToJsonString(), await File.ReadAllTextAsync(path));
        Assert.Equal("missing", catalog.Resolve("orphan")["kind"]!.GetValue<string>());
        Assert.DoesNotContain("cache", catalog.Get("one")!.ToJsonString());
        catalog.Dispose();
        await File.WriteAllTextAsync(selected, "do-not-replay");
        using var reopened = new SessionCatalog(root);
        reopened.Initialize();
        Assert.Single(reopened.List());
        Assert.Equal("do-not-replay", await File.ReadAllTextAsync(selected));
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("corrupt")]
    [InlineData("version")]
    [InlineData("unsupported")]
    public async Task A_selected_authority_failure_never_falls_back_to_an_older_catalog(string kind)
    {
        using var temp = new TempDirectory();
        var root = temp.Path;
        await Authority(root, "bad");
        await Authority(root, "good");
        var file = Path.Combine(root, "state", "sessions", "bad.json");
        if (kind == "missing")
            File.Delete(file);
        else if (kind == "corrupt")
            await File.WriteAllTextAsync(file, "{bad");
        else
        {
            var raw = JsonNode.Parse(await File.ReadAllTextAsync(file))!.AsObject();
            if (kind == "version")
                raw["sessionStateVersion"] = 2;
            else
                raw["lastAppliedMailboxId"] = -1;
            await File.WriteAllTextAsync(file, raw.ToJsonString());
        }
        await WriteCandidate(root, "bad");
        await WriteCandidate(root, "good", ".1.bak");
        using var catalog = new SessionCatalog(root);
        catalog.Initialize();
        Assert.NotNull(catalog.Get("bad"));
        Assert.Null(catalog.Get("good"));
        Assert.True(File.Exists(catalog.FilePath));
        Assert.True(
            File.Exists(Path.Combine(root, "state", "sessions.json.pre-catalog-sqlite-v1.bak"))
        );
    }

    internal static async Task Authority(string root, string id)
    {
        var store = new PersistentSessionAuthorityStore(root, id);
        var registry = new SessionRegistry(store, new ControlledChat());
        var entry = registry.Add(id);
        await entry.SaveLane.SaveStrictAsync();
    }

    private static Task WriteCandidate(string root, string id, string suffix = "") =>
        WriteCandidate(root, SessionCatalogTests.Row(id, 0), suffix);

    private static Task WriteCandidate(string root, JsonObject row, string suffix = "") =>
        File.WriteAllTextAsync(
            Path.Combine(root, "state", "sessions.json" + suffix),
            new JsonObject
            {
                ["sessions"] = new JsonObject { [row["id"]!.GetValue<string>()] = row },
            }.ToJsonString()
        );
}
