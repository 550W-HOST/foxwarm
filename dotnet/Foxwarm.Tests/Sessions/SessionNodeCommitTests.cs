using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SessionNodeCommitTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Node_selection_and_cwd_clear_publish_together_at_the_actual_authority_commit(
        bool renamed
    )
    {
        await AssertPlacementCommitAsync(renamed, clearCwd: true);
    }

    private static async Task AssertPlacementCommitAsync(bool renamed, bool clearCwd)
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Action<string, AtomicJsonWriteStage>? writeStage = null;
        await using var manager = new SessionManager(
            data,
            work,
            Options,
            HostModels.ForTest(Options),
            authorityStageHook: (id, stage) => writeStage?.Invoke(id, stage)
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "placement", null, null);
        await owner.UpdateCwdAsync("old-directory");
        var before = owner.Entry.Snapshot();
        writeStage = (_, stage) =>
        {
            if (
                stage
                == (
                    renamed
                        ? AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                        : AtomicJsonWriteStage.BeforeRename
                )
            )
            {
                writeStage = null;
                throw new IOException("Owned placement commit failure.");
            }
        };
        await Assert.ThrowsAnyAsync<Exception>(() =>
            owner.Entry.SaveLane.CommitNodeAsync("approved-node", clearCwd)
        );
        var persisted = JsonNode.Parse(
            await File.ReadAllTextAsync(Path.Combine(data, "state", "sessions", owner.Id + ".json"))
        )!;
        Assert.Equal(
            renamed ? "approved-node" : "master",
            persisted["currentNode"]!.GetValue<string>()
        );
        Assert.Equal(
            renamed && clearCwd ? null : "old-directory",
            persisted["cwd"]?.GetValue<string>()
        );
        var current = owner.Entry.Snapshot();
        Assert.True(
            JsonNode.DeepEquals(persisted["currentNode"], current.AuthorityEnvelope["currentNode"])
        );
        Assert.True(JsonNode.DeepEquals(persisted["cwd"], current.AuthorityEnvelope["cwd"]));
        Assert.True(
            JsonNode.DeepEquals(
                before.AuthorityEnvelope["promptCacheKey"],
                current.AuthorityEnvelope["promptCacheKey"]
            )
        );
        Assert.True(
            JsonNode.DeepEquals(
                before.AuthorityEnvelope["persistentMemorySnapshot"],
                current.AuthorityEnvelope["persistentMemorySnapshot"]
            )
        );
    }
}
