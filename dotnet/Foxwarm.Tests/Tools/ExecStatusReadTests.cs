using System.Text.Json.Nodes;
using Foxwarm.CliNode;

namespace Foxwarm.Tests;

public sealed class ExecStatusReadTests
{
    // Windows only shows the difference: there the rename that publishes the status holds the
    // file with delete access, which a reader must share. DeleteOnClose takes the same access.
    [Fact]
    public async Task StatusIsReadableWhileAnotherHandleHoldsDeleteAccess()
    {
        var path = Path.Combine(Path.GetTempPath(), Path.GetRandomFileName() + ".exit.json");
        await File.WriteAllTextAsync(
            path,
            """{"exitCode":3,"finishedAt":"2026-01-01T00:00:00.000Z"}"""
        );
        await using var renaming = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete,
            1,
            FileOptions.DeleteOnClose
        );
        var manager = new NodeExecManager(null!, "unused", (_, _, _) => Task.CompletedTask);

        var status = await manager.Status(new JsonObject { ["statusPath"] = path });

        Assert.Equal(3, status!["exitCode"]!.GetValue<int>());
    }
}
