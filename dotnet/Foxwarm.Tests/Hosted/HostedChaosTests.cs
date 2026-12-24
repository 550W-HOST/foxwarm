using System.Text.Json.Nodes;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Postgres.Archive;
using Foxwarm.Hosted.Postgres.Authority;
using Foxwarm.Hosted.Postgres.Vector;
using Foxwarm.Sessions;
using Foxwarm.Vector;
using static Foxwarm.Tests.SessionAuthorityContractTests;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed partial class HostedChaosTests
{
    [Fact]
    public async Task FenceBetweenFinalAuthorityAndCatalogLeavesTheCommittedSnapshotReadable()
    {
        await using var cluster = await HostedRuntimeHarness.CreateAsync();
        const string slug = "checkpoint";
        const string id = "inbox";
        await using (var old = await cluster.StartAsync(slug))
        {
            var manager = old.Main.Sessions;
            var owner = await manager.CreateNamedAsync("main", id, null, null);
            var backend = Assert.IsType<PostgresSessionAuthorityBackend>(manager.Storage.Authority);
            // Leave a hot change for the final strict save. The generation loses ownership
            // just after that commit, before its separate catalog transaction can start.
            backend.BeforeCommit = _ => throw new IOException("Queue save unavailable.");
            await owner.Entry.SaveLane.AdmitAsync(QueueItem.UserText("pending") with { Trigger = false }, SaveKind.BestEffort);
            backend.BeforeCommit = null;
            backend.Committed = _ => backend.Database.Close();
        }

        await using var next = await cluster.StartAsync(slug);
        var sessions = next.Main.Sessions;
        var recovered = await sessions.RequiredAsync(id);
        Assert.Single(recovered.Entry.Snapshot().Queue);
        await recovered.Entry.SaveLane.SaveStrictAsync();
        Assert.Contains(id, sessions.Catalog.RestartIds());
    }

    // Disconnect after all the statements of the write, either before COMMIT is sent or
    // after PostgreSQL accepted it but before the owner could see the acknowledgement.
    // In both cases the old connection is gone when the successor takes the lease.
    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, false)]
    [InlineData(true, true)]
    public async Task TakeoverAtAuthorityCommit(bool compact, bool committed)
    {
        using var temp = new TempDirectory();
        var (database, direct) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        await using var proxy = PgTcpProxy.For(database.AppConnectionString);
        var oldDb = new TenantDb(database.OpenApp(proxy.Route(database.AppConnectionString)), direct.TenantId, direct.Epoch);
        var backend = new PostgresSessionAuthorityBackend(oldDb, new PgArchiveStore(oldDb).ForSession, temp.Path, null);
        var source = backend.Open("s", "main", new());
        var history = await Append(source, SessionHistory.Empty, Message(1, "one"));
        history = await Append(source, history, Message(2, "two"));
        ArchiveBlockRecord block = new("s", "main", 1, 1, "message", 1, 1, null, 1, 1, 1001, 1001, "one summarized", null, 1001);
        var checkpoint = Snapshot("s", SessionHistory.FromMessages([HistoryMessage.FromJson(block.ToMessage()), history[1]]), 3, version: 1) with
        {
            AuthorityEnvelope = new JsonObject { ["nextBlockId"] = 2 }
        };
        var atCommit = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        backend.BeforeCommit = id =>
        {
            proxy.HoldExisting(toServer: !committed, toClient: true);
            atCommit.SetResult();
        };
        Task Operation(ISessionAuthority owner) => compact ? owner.CommitCompactionAsync(checkpoint, [block], [])
            : Append(owner, history, Message(3, "three"));
        var writing = Operation(source);
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        await atCommit.Task.WaitAsync(bound.Token);
        if (committed)
        {
            var visible = compact ? "SELECT 1 FROM archive_blocks WHERE id=1" : "SELECT 1 FROM archive_messages WHERE seq=3";
            while (await database.ScalarAsync(visible) is null) await Task.Delay(10, bound.Token);
        }
        proxy.SeverAll();
        var successor = new TenantDb(database.OpenApp(), direct.TenantId, await database.TakeLeaseAsync(direct.TenantId, "successor"));
        Assert.True(successor.Epoch > oldDb.Epoch);
        var fault = await Record.ExceptionAsync(() => writing.WaitAsync(bound.Token));
        if (committed) Assert.Null(fault); // Verified by commit ID, without replaying.
        else Assert.IsAssignableFrom<Npgsql.NpgsqlException>(fault);
        await Assert.ThrowsAsync<TenantFencedException>(() => Operation(source));
        var reopened = new PostgresSessionAuthorityBackend(successor, new PgArchiveStore(successor).ForSession, temp.Path, null).Open("s", "main", new());
        var recovered = (await reopened.LoadAsync("s"))!;
        if (!compact || !committed)
            Assert.Equal(committed ? ["one", "two", "three"] : new[] { "one", "two" }, Texts(recovered.History));
        Assert.Equal(committed && !compact ? [1L, 2L, 3L] : new[] { 1L, 2L }, reopened.Archive.ReadMessages().Select(m => m.Seq));
        if (compact && committed)
        {
            Assert.Equal(2, (long?)recovered.AuthorityEnvelope["nextBlockId"]);
            var archived = Assert.Single(reopened.Archive.ReadBlocks());
            Assert.Equal(2, recovered.History.Count);
            Assert.True(JsonNode.DeepEquals(archived.ToMessage(), recovered.History[0].ToJson()));
            Assert.Equal("two", recovered.History[1].ToJson()["parts"]![0]!["text"]!.ToString());
        }
        else Assert.Empty(reopened.Archive.ReadBlocks());
        if (!committed) await Operation(reopened);
        Assert.Equal(compact ? 1 : 0, reopened.Archive.ReadBlocks().Count);
        Assert.Equal(compact ? 2 : 3, reopened.Archive.ReadMessages().Count);
    }

    [Fact]
    public async Task DisconnectBetweenTaskUpdateAndNoteRollsBackBoth()
    {
        var (database, direct) = await PgArchiveRowsTests.OpenAsync();
        await using var _ = database;
        await using var proxy = PgTcpProxy.For(database.AppConnectionString);
        var old = new TenantDb(database.OpenApp(proxy.Route(database.AppConnectionString)), direct.TenantId, direct.Epoch);
        using var tasks = new PgTaskRowStore(old);
        tasks.Run(TaskRowAccess.Write, rows =>
        {
            rows.Insert("id", "record", "title", "original", "status", "open", "createdAt", 1L, "updatedAt", 1L);
            rows.AddNote("record", null, "user", "created", 1);
            return true;
        });
        bool Mutate(ITaskRows rows, bool disconnect)
        {
            rows.Update("record", "title", "accepted", "status", "active");
            if (disconnect) proxy.SeverAll();
            rows.AddNote("record", null, "user", "assigned", 2);
            return true;
        }
        Assert.ThrowsAny<Npgsql.NpgsqlException>(() => tasks.Run(TaskRowAccess.Write, rows => Mutate(rows, true)));
        var epoch = await database.TakeLeaseAsync(direct.TenantId, "successor");
        Assert.True(epoch > old.Epoch);
        using var current = new PgTaskRowStore(new TenantDb(database.OpenApp(), direct.TenantId, epoch));
        Assert.Throws<TenantFencedException>(() => tasks.Run(TaskRowAccess.Write, rows => Mutate(rows, false)));
        void Check(string title, string status, params string[] notes) => current.Run(TaskRowAccess.Read, rows =>
        {
            var task = rows.Read("record")!;
            Assert.Equal(title, (string?)task["title"]);
            Assert.Equal(status, (string?)task["status"]);
            Assert.Equal(notes.Order(), rows.LatestNotes("record", 10).Select(row => (string?)row["text"]).Order());
            return true;
        });
        Check("original", "open", "created");
        current.Run(TaskRowAccess.Write, rows => Mutate(rows, false));
        Check("accepted", "active", "assigned", "created");
    }

    [Theory]
    [InlineData("after-target-persistence", false)]
    [InlineData("before-alias-commit", true)]
    public async Task TakeoverResolvesPersistedMoveAndDerivedIndexes(string stage, bool forward)
    {
        await using var cluster = await HostedRuntimeHarness.CreateAsync();
        const string slug = "identity";
        var originalOut = Console.Out;
        var old = await cluster.StartAsync(slug);
        try
        {
            var manager = old.Main.Sessions;
            var session = await manager.CreateNamedAsync("main", "origin", null, null);
            var db = cluster.Database;
            var id = await db.TenantIdAsync(slug);
            var epoch = (long)(await db.ScalarAsync("SELECT epoch FROM tenant_leases WHERE tenant_id=$1", id))!;
            var tenant = new TenantDb(db.OpenApp(), id, epoch);
            var archive = new PgArchiveStore(tenant);
            var branch = archive.ForSession(session.Id);
            branch.EnsureBranch();
            var first = session.Id;
            branch.WriteMessages([ArchiveMessageRecord.Create(first, "main", 101, 1000, Fixture.Message(101, "retained", 1000)),
                ArchiveMessageRecord.Create(first, "main", 102, 1000, HostedActivityTests.Tool(102).Message)]);
            await using var peer = await VectorFixture.CreateAsync();
            await using var vector = new PgVectorOwner(tenant, archive, peer.Configuration(lexical: true), VectorRuntime.EmbeddingsClient(), null);
            await vector.ForceAsync(first, 102, 0);
            async Task<string[]> Ids(string table) => ((string?)await db.ScalarAsync($"SELECT string_agg(DISTINCT session_id,',') FROM {table} WHERE tenant_id=$1", id) ?? "").Split(',');
            manager.BeforeIdentityStage = async (_, at) =>
            {
                if (at == stage) await db.TakeLeaseAsync(id, "fence");
            };
            await Assert.ThrowsAsync<SessionIdentityMoveException>(() => manager.MoveIdentityAsync(session, new JsonObject { ["newSessionId"] = "destination" }));
            var intent = manager.Storage.Identities.ReadPendingMove()!;
            Assert.Equal(forward ? "finishing" : "rolling-back", intent.Phase);
            Assert.Equal([intent.NewId], await Ids("vector_documents"));
            await using var next = await cluster.StartAsync(slug);
            var current = next.Main.Sessions;
            var expected = forward ? intent.NewId : first;
            var recovered = await current.RequiredAsync(expected);
            Assert.Equal(expected, recovered.Id);
            Assert.Null(current.Storage.Identities.ReadPendingMove());
            Assert.Equal(expected, current.Storage.Archive.ResolveCommittedIdentity(first));
            foreach (var table in new[] { "archive_messages", "archive_tool_effects", "archive_effects_metadata", "vector_documents", "vector_checkpoints" })
                Assert.Equal([expected], await Ids(table));
            Assert.False(current.Storage.Authority.Exists(forward ? first : intent.NewId));
            Assert.Single(((IActivityStore)current.Storage.Archive).ReadActivity(new(Sessions: [expected]), 10));
        }
        finally
        {
            // The retired manager cannot flush an unavailable identity under the old grant.
            try { await old.DisposeAsync(); }
            catch (SessionIdentityUnavailableException)
            {
                // The simulated failed replica would exit. Its shutdown stopped before
                // closing this sink; the rest of the tests share the still-running process.
                old.Main.Log!.Dispose();
            }
        }
        Assert.Same(originalOut, Console.Out);
    }
}
