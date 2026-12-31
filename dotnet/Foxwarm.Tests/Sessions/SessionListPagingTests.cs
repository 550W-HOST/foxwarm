using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SessionListPagingTests
{
    [Theory]
    [InlineData("roots")]
    [InlineData("partial")]
    [InlineData("children")]
    [InlineData("group")]
    [InlineData("scoped")]
    [InlineData("flat-time")]
    [InlineData("agent")]
    public async Task A_newer_local_row_does_not_end_paging_at_its_old_catalog_position(string view)
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path, temp.Path, options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var parent = view == "children" ? (await manager.CreateNamedAsync("main", "parent", null, null)).Id : null;
        var tail = await manager.CreateNamedAsync("main", "tail", null, null, parentSessionId: parent);
        var owner = await manager.CreateNamedAsync("main", "first", null, null, parentSessionId: parent);
        var catalog = manager.Catalog.File();
        // Keep another local row beyond the missing one. Emitting it to fill a hole
        // before reaching the intervening catalog row would skip that row.
        var tailTime = SessionCatalog.Number(catalog.Get(tail.Id)!["meta"]!["lastMessageTime"])!.Value;
        var middle = SessionCatalogTests.Row("middle", 0, parent);
        middle["meta"]!["lastMessageTime"] = tailTime;
        var nextMiddle = SessionCatalogTests.Row("next", 0, parent);
        nextMiddle["meta"]!["lastMessageTime"] = tailTime;
        catalog.Upsert([middle, nextMiddle]);
        if (view == "partial")
            await tail.Registry.Ingress.EnqueueAsync(
                tail.Id,
                new QueueItem(QueueItemType.Background, [new JsonObject { ["system"] = "later" }], Trigger: false),
                QueueDelivery.NoWake
            );
        var before = SessionCatalog.Number(catalog.Get(owner.Id)!["meta"]!["lastMessageTime"])!.Value;
        while (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() <= before)
            await Task.Delay(1);
        // The authority commit succeeds but its catalog projection fails. The local row
        // is now ahead of its persisted key, which the next one-row seek will encounter.
        catalog.BeforeAuthorityProjection = _ => throw new IOException("Projection failed");
        await Assert.ThrowsAsync<AuthorityCommittedException>(() => manager.ClearAsync(owner));
        catalog.BeforeAuthorityProjection = null;
        var list = new SessionListQueries(new SessionRuntime(manager));
        if (view == "scoped")
            await list.RestrictAsync(_ => true, _ => true, _ => { });
        var seen = new List<string>();
        string? cursor = null;
        do
        {
            var page = view switch
            {
                "children" => (await list.ChildPagesAsync([(parent!, cursor)], "time", 1)).Single(),
                "group" => (await list.GroupPagesAsync([("main", cursor)], "agent", "time", 1))["groups"]![0]!.AsObject(),
                "partial" when cursor is not null => await list.PageAsync("time", 2, cursor),
                "flat-time" => await list.PageAsync("flat-time", 1, cursor),
                "agent" => await list.PageAsync("time", 1, cursor, agent: "main"),
                _ => await list.PageAsync("time", 1, cursor),
            };
            var rows = page["sessions"]!.AsArray();
            if (cursor is null)
                Assert.True(SessionCatalog.Number(Assert.Single(rows)!["lastMessageTime"]) > before);
            seen.AddRange(rows.Select(row => row!["id"]!.GetValue<string>()));
            var next = page["nextCursor"]?.GetValue<string>();
            if (next is not null)
                Assert.NotEqual(cursor, next);
            cursor = next;
        } while (cursor is not null);
        Assert.Equal([owner.Id, "middle", "next", tail.Id], seen);
    }
}
