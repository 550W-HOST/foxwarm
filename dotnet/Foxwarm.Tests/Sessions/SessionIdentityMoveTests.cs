using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class SessionIdentityMoveTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    private static SessionManager Manager(string data, string work) =>
        new(data, work, Options, HostModels.ForTest(Options));

    private static JsonObject Text(string text) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Real_fork_retains_original_zero_or_nonzero_inherited_caps_and_bytes_after_parent_move_append_delete_and_restart(
        bool seeded
    )
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        string childId;
        string[] original;
        long cap;
        await using (var manager = Manager(data, work))
        {
            await manager.LoadAsync();
            var parent = await manager.CreateNamedAsync("main", "old", null, null);
            if (seeded)
                await ForkClearLifecycleTests.AppendAsync(parent, Text("Captured prefix."));
            var child = await manager.ForkAsync(parent, "fork");
            childId = child.Id;
            cap = child.Archive.ReadBranch()!.MessageCap;
            Assert.Equal(seeded ? 1 : 0, cap);
            original = child
                .Archive.ReadEffectiveMessagesRange(1, long.MaxValue)
                .Select(row => row.MessageJson)
                .ToArray();
            await manager.MoveIdentityAsync(parent, new JsonObject { ["newSessionId"] = "moved" });
            await ForkClearLifecycleTests.AppendAsync(parent, Text("Later parent row."));
            Assert.Equal("moved", child.Archive.ReadBranch()!.ParentSessionId);
            Assert.Equal(cap, child.Archive.ReadBranch()!.MessageCap);
            Assert.Equal(
                original,
                child
                    .Archive.ReadEffectiveMessagesRange(1, long.MaxValue)
                    .Select(row => row.MessageJson)
            );
            await manager.DeleteAsync("old", source: child);
        }
        await using var restarted = Manager(data, work);
        await restarted.LoadAsync();
        var retained = await restarted.RequiredAsync(childId);
        Assert.Equal(cap, retained.Archive.ReadBranch()!.MessageCap);
        Assert.Equal(
            original,
            retained
                .Archive.ReadEffectiveMessagesRange(1, long.MaxValue)
                .Select(row => row.MessageJson)
        );
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            restarted.CreateNamedAsync("main", "old", null, null)
        );
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            restarted.CreateNamedAsync("main", "moved", null, null)
        );
    }
}
