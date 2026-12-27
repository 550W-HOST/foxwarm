using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Runs against the file and the hosted stores (Hosted/Fixtures/HostedTestBackend.cs).
[Trait("Backend", "neutral")]
public sealed class ForkClearLifecycleTests
{
    [Fact]
    public async Task Fork_inherits_the_image_inclusive_estimate_of_its_pruned_history()
    {
        await using var fixture = new LifecycleFixture();
        var parent = await fixture.Manager.CreateNamedAsync("main", "main", null, null);
        var image = await fixture.Manager.Images.PutAsync(
            "<svg xmlns='http://www.w3.org/2000/svg'/>"u8.ToArray(), "image/svg+xml", "diagram"
        );
        var tail = Text("diagrams");
        for (var i = 0; i < 20; i++)
            tail["parts"]!.AsArray().Add(new JsonObject { ["inlineDataRef"] = image.DeepClone() });
        var tool = JsonNode.Parse("""
            {"role":"tool","parts":[{"functionResponse":{"name":"read","tool_use_id":"r","response":{}}}]}
            """)!.AsObject();
        tool["parts"]![0]!["functionResponse"]!["response"]!["output"] = new string('x', 100000);
        await AppendAsync(
            parent,
            JsonNode.Parse("""{"role":"model","parts":[{"functionCall":{"name":"read","id":"r","args":{}}}]}""")!.AsObject(),
            tool,
            tail,
            Text("recent")
        );
        Assert.True((await parent.Compactor.PruneToolsManuallyAsync(keep: 0)).Committed);
        var fork = await fixture.Manager.ForkAsync(parent, "copy");
        var estimate = fork.Entry.Snapshot().AuthorityEnvelope["pruningEstimate"]!;
        Assert.True(JsonNode.DeepEquals(parent.Entry.Snapshot().AuthorityEnvelope["pruningEstimate"], estimate));
        Assert.True(estimate["after"]!.GetValue<long>() >= 20 * 1600);
        Assert.True(estimate["before"]!.GetValue<long>() > estimate["after"]!.GetValue<long>());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Fork_precommit_compensates_owned_sources_postrename_retains_real_partial_child(
        bool committed
    )
    {
        await using var fixture = new LifecycleFixture();
        var parent = await fixture.Manager.CreateNamedAsync("main", "main", null, null);
        await AppendAsync(parent, Text("prefix"));
        var id = parent.Id + "_fault";
        fixture.FailNextWrite(id, committed);
        if (committed)
        {
            var error = await Assert.ThrowsAsync<CommittedSessionCreationException>(() =>
                fixture.Manager.ForkAsync(parent, "fault")
            );
            Assert.Equal(id, error.SessionId);
            Assert.NotNull(fixture.Manager.Find(id));
            Assert.NotNull(fixture.Manager.Find(id)!.Archive.ReadBranch());
            var next = await fixture.Manager.ForkAsync(parent, "fault");
            Assert.Equal(id + "_2", next.Id);
        }
        else
        {
            await Assert.ThrowsAsync<IOException>(() => fixture.Manager.ForkAsync(parent, "fault"));
            Assert.Null(fixture.Manager.Find(id));
            var archive = new SqliteArchiveMessageStore(fixture.Database, id);
            Assert.Null(archive.ReadBranch());
            Assert.Empty(archive.ReadMessages());
            Assert.False(
                File.Exists(Path.Combine(fixture.Data, "state", "sessions", id + ".json"))
            );
            Assert.Equal(id, (await fixture.Manager.ForkAsync(parent, "fault")).Id);
        }
        Assert.Single(parent.Archive.ReadMessages());
    }

    private static JsonObject Text(string text) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    internal static Task AppendAsync(SessionOwner owner, params JsonObject[] supplied) =>
        owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var seq = state.NextMessageSeq;
            var rows = supplied
                .Select(row =>
                {
                    var copy = (JsonObject)row.DeepClone();
                    copy["__meta"] = new JsonObject { ["seq"] = seq++, ["timestamp"] = 1000 };
                    return copy;
                })
                .ToArray();
            var snapshot = state.Snapshot();
            var meta = (JsonObject)snapshot.Meta.DeepClone();
            meta["messageCount"] = snapshot.History.Count + rows.Length;
            return new CanonicalAppendPreparation(
                snapshot with
                {
                    History = snapshot.History.AppendJson(rows),
                    NextMessageSeq = seq,
                    Meta = meta,
                },
                rows,
                live =>
                {
                    live.History.AddRange(rows);
                    live.NextMessageSeq = seq;
                    live.Meta["messageCount"] = live.History.Count;
                }
            );
        });

    private sealed class LifecycleFixture : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        internal readonly string Data,
            Database;
        internal readonly SessionManager Manager;
        internal Action<string, AtomicJsonWriteStage>? WriteStage;

        internal LifecycleFixture(Action<string>? prepareArchive = null)
        {
            Data = Path.Combine(temp.Path, "data");
            Database = Path.Combine(Data, "state", "archive-store.sqlite");
            prepareArchive?.Invoke(Database);
            var work = Path.Combine(temp.Path, "work");
            Directory.CreateDirectory(work);
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "a/wire",
                "",
                "",
                713
            );
            Manager = new SessionManager(
                Data,
                work,
                options,
                HostModels.ForTest(options),
                Path.Combine(temp.Path, "skills"),
                authorityStageHook: (id, stage) => WriteStage?.Invoke(id, stage)
            );
        }

        internal void FailNextWrite(string id, bool committed)
        {
            WriteStage = (current, stage) =>
            {
                if (
                    current != id
                    || stage
                        != (
                            committed
                                ? AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                                : AtomicJsonWriteStage.BeforeRename
                        )
                )
                    return;
                WriteStage = null;
                throw new IOException("Owned authority write failure.");
            };
        }

        public async ValueTask DisposeAsync()
        {
            await Manager.DisposeAsync();
            temp.Dispose();
        }
    }
}
