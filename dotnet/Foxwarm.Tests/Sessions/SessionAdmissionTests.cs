using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class SessionAdmissionTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    private static async Task Seed(string data, params string[] ids)
    {
        using var catalog = new SessionCatalog(data);
        catalog.Initialize();
        foreach (var id in ids)
            await SessionCatalogMigrationTests.Authority(data, id);
        catalog.Upsert(ids.Select(id => SessionCatalogTests.Row(id, 0)));
    }

    [Fact]
    public async Task Dormant_missing_stopping_and_busy_recovery_preserve_retryable_membership()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        await Seed(data, "missing", "busy");
        var missing = Path.Combine(data, "state", "sessions", "missing.json");
        var original = await File.ReadAllTextAsync(missing);
        File.Delete(missing);
        var busy = Path.Combine(data, "state", "sessions", "busy.json");
        var raw = JsonNode.Parse(await File.ReadAllTextAsync(busy))!.AsObject();
        raw["busy"] = true;
        raw["busyStartedAt"] = 1;
        raw["stopping"] = true;
        await File.WriteAllTextAsync(busy, raw.ToJsonString());
        await using var manager = new SessionManager(
            data,
            work,
            Options,
            HostModels.ForTest(Options)
        );
        await Assert.ThrowsAsync<SessionAuthorityUnavailableException>(() =>
            manager.RequiredAsync("missing")
        );
        var recovered = await manager.RequiredAsync("busy");
        Assert.False(recovered.Metadata().Busy);
        Assert.False(recovered.Entry.Snapshot().Stopping);
        var resume = Assert.Single(recovered.Entry.Snapshot().Queue);
        Assert.Equal(QueueItemType.Background, resume.Type);
        Assert.Matches(
            "^<foxwarm-system kind=\"event\" type=\"session-resumed\" hint=\"[^\"]+\" time=\"[^\"]+\" />$",
            SessionWait.Text(Assert.Single(resume.Parts!)["system"])!
        );
        var recoveredJson = JsonNode.Parse(await File.ReadAllTextAsync(busy))!.AsObject();
        Assert.False(recoveredJson["busy"]!.GetValue<bool>());
        Assert.False(recoveredJson["stopping"]!.GetValue<bool>());
        Assert.Equal("exact", manager.Catalog.Resolve("missing")["kind"]!.GetValue<string>());
        Assert.Null(await manager.GetExistingAsync("unknown"));
        Assert.Single(manager.Owners());
        await File.WriteAllTextAsync(missing, original);
        Assert.Equal("missing", (await manager.RequiredAsync("missing")).Id);
        Assert.Collection(manager.Owners(), _ => { }, _ => { });
    }
}
