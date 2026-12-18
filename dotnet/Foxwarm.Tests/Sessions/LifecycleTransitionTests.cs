using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Runs against the file and the hosted stores (Hosted/Fixtures/HostedTestBackend.cs).
[Trait("Backend", "neutral")]
public sealed class LifecycleTransitionTests
{
    [Fact]
    public async Task Committed_clear_then_move_fork_and_delete_never_resurrects_captured_input_on_reopen()
    {
        using var fixture = new Fixture();
        string forkId;
        await using (var manager = fixture.Manager())
        {
            await manager.LoadAsync();
            var parent = await manager.CreateNamedAsync("main", "parent", null, null);
            var source = await manager.CreateNamedAsync("main", "source", null, null);
            await ForkClearLifecycleTests.AppendAsync(parent, Text("retained old audit"));
            await manager.SendAsync(source, parent.Id, "discarded accepted input", trigger: false);
            fixture.WriteStage = (id, stage) =>
            {
                if (id != parent.Id || stage != AtomicJsonWriteStage.AfterRenameBeforeDirectorySync)
                    return;
                fixture.WriteStage = null;
                throw new IOException("Owned committed clear failure.");
            };
            await Assert.ThrowsAsync<AuthorityCommittedException>(() => manager.ClearAsync(parent));
            Assert.Empty(parent.Entry.Snapshot().Queue);
            Assert.Empty(parent.Entry.Snapshot().History);
            await manager.SendAsync(source, parent.Id, "retained later input", trigger: false);
            await manager.MoveIdentityAsync(parent, new JsonObject { ["newSessionId"] = "moved" });
            var fork = await manager.ForkAsync(parent, "cut");
            forkId = fork.Id;
            Assert.Empty(fork.Entry.Snapshot().Queue);
            Assert.DoesNotContain(
                fork.Entry.Snapshot().History,
                row => row.ToJsonString().Contains("retained old audit", StringComparison.Ordinal)
            );
            await manager.DeleteAsync(fork.Id);
        }
        await using (var reopened = fixture.Manager())
        {
            await reopened.LoadAsync();
            var parent = await reopened.RequiredAsync("parent");
            Assert.Equal("moved", parent.Id);
            Assert.Empty(parent.Entry.Snapshot().History);
            Assert.Contains(
                "retained later input",
                Assert.Single(parent.Entry.Snapshot().Queue).Parts![0].ToJsonString()
            );
            Assert.Single(parent.Archive.ReadMessages());
            Assert.Null(await reopened.GetExistingAsync(forkId));
            Assert.NotNull(reopened.ArchiveReader(forkId).ReadBranch());
        }
    }

    private static JsonObject Text(string text) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    private sealed class Fixture(Uri? endpoint = null) : IDisposable
    {
        private readonly TempDirectory temp = new();
        private string Data => Path.Combine(temp.Path, "data");
        internal Action<string, AtomicJsonWriteStage>? WriteStage;

        internal SessionManager Manager()
        {
            var options = new ResponsesClientOptions(
                endpoint ?? new Uri("http://127.0.0.1:1"),
                "wire",
                "a",
                "",
                "",
                713
            );
            var manager = new SessionManager(
                Data,
                Path.Combine(temp.Path, "work"),
                options,
                HostModels.ForTest(options),
                authorityStageHook: (id, stage) => WriteStage?.Invoke(id, stage)
            );
            manager.TopologyChanged += () =>
            {
                foreach (var owner in manager.Owners())
                    owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            };
            return manager;
        }

        public void Dispose() => temp.Dispose();
    }
}
