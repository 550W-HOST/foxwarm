using System.Net;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Hosted;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Runtimes;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Npgsql;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedChaosTests
{
    [Fact]
    public async Task PartitionStopsAdmissionAndAnUnacknowledgedNodeCallDoesNotReplay()
    {
        const string slug = PostgresServer.Tenant;
        using var temp = new TempDirectory();
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        await database.ExecuteOwnerAsync($"INSERT INTO tenant_hostnames(tenant_id,hostname,kind) SELECT tenant_id,'{slug}.test','primary' FROM tenants");
        await database.CreateTenantTableAsync("partition_receipts");
        await using var wire = PgTcpProxy.For(database.AppConnectionString);
        var routed = wire.Route(database.AppConnectionString);
        var kek = Path.Combine(temp.Path, "kek");
        InstanceKeys.OpenOrCreate(kek);
        var mesh = RandomNumberGenerator.GetBytes(32);
        var timings = new LeaseTimings(TimeSpan.FromSeconds(10), TimeSpan.FromMilliseconds(500), TimeSpan.FromSeconds(4));
        var endpoint = new IPEndPoint(IPAddress.Loopback, 0);
        var deployment = DeploymentConfiguration.Parse("health: {port: 3081}\nblobs: {backend: postgres}\n");
        using var bound = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        var ct = bound.Token;
        using var stop = new CancellationTokenSource();
        TenantReplica Build(string name, string control, Action<TenantRuntimeContext, MainHostRuntime> capture)
        {
            var bootstrap = new HostedBootstrap(null, null, slug, PostgresServer.AppRole, ScratchRoot: Path.Combine(temp.Path, name), KekFile: kek);
            return new(new(name, null, endpoint, endpoint, _ => $"http://{slug}.test", timings, TimeSpan.FromSeconds(4), AgentCatalog.ReaderVersion)
            {
                Mesh = new(endpoint, "127.0.0.1", mesh)
            }, database.OpenApp(), control, async (context, cancel) =>
            {
                var runtime = (MainHostRuntime)await HostedEntry.CreateTenantRuntimeAsync(context, bootstrap, deployment, cancel);
                capture(context, runtime);
                return runtime;
            }, _ => { }, _ => { });
        }
        TenantRuntimeContext old = null!;
        MainHostRuntime first = null!, second = null!;
        var owner = Build("first", routed, (ctx, runtime) => (old, first) = (ctx, runtime));
        var successor = Build("second", database.AppConnectionString, (_, runtime) => second = runtime);
        var running = owner.RunAsync(stop.Token);
        Task? replacement = null;
        try
        {
            await owner.Serving.WaitAsync(ct);
            var active = await owner.Activations!.ActivateAsync(slug).WaitAsync(ct);
            var sessions = first.Host.Sessions;
            var session = await sessions.CreateNamedAsync("main", "partition", null, null);
            var timer = await sessions.Timers.CreateAsync(new JsonObject
            {
                ["sessionId"] = session.Id, ["message"] = "future", ["at"] = DateTimeOffset.UtcNow.AddHours(1).ToUnixTimeMilliseconds()
            }, ct);
            Assert.NotNull(Assert.Single(sessions.Timers.List(session.Id))!["nextRunAt"]);
            var credential = (string)sessions.Nodes.Registry.Create("peer")["authToken"]!;
            async Task<ClientWebSocket> Connect(TenantReplica replica)
            {
                var ws = new ClientWebSocket();
                ws.Options.SetRequestHeader("Host", slug + ".test");
                await ws.ConnectAsync(new Uri($"ws://127.0.0.1:{replica.FrontPort}/node_ws?id=peer&auth={Uri.EscapeDataString(credential)}"), ct);
                await ws.SendAsync("""{"type":"node_register","nodeType":"test","nodeProtocol":{"min":1,"max":3},"capabilities":{"tools":[{"name":"write"}]}}"""u8.ToArray(), WebSocketMessageType.Text, true, ct);
                Assert.Equal("registered", (string?)(await Frame(ws))["type"]);
                return ws;
            }
            async Task<JsonNode> Frame(ClientWebSocket ws)
            {
                var bytes = new byte[8192];
                var read = await ws.ReceiveAsync(bytes, ct);
                Assert.True(read.EndOfMessage);
                return JsonNode.Parse(bytes.AsSpan(0, read.Count))!;
            }
            Task<JsonNode?> Dispatch(SessionManager manager, string value) => manager.Nodes.ExecuteAsync("peer", "write",
                new JsonObject { ["filePath"] = Path.Combine(temp.Path, value), ["content"] = value }, session.Id, session.Agent, "peer", null, false, ct);
            using var node = await Connect(owner);
            var uncertain = Dispatch(sessions, "before");
            var files = new NodeFileTools(new NodePaths(temp.Path));
            var original = await Frame(node);
            await files.Execute((string)original["tool"]!, original["args"]!.AsObject(), session.Agent, temp.Path, false);
            Assert.Equal("before", File.ReadAllText(Path.Combine(temp.Path, "before")));
            // The Node performed the write. Withhold its reply as the control network is lost.
            // A second, already authenticated socket carries a stale write delayed before its first fence.
            await using var delayed = new NpgsqlConnection(routed);
            await delayed.OpenAsync(ct);
            await using var txn = await delayed.BeginTransactionAsync(ct);
            await using (var bind = new NpgsqlCommand($"SET LOCAL foxwarm.tenant='{active.Id.TenantId}'; SET LOCAL foxwarm.epoch='{active.Id.Epoch}'", delayed, txn))
                await bind.ExecuteNonQueryAsync(ct);
            wire.Partition();
            await using var insert = new NpgsqlCommand("INSERT INTO partition_receipts(key) VALUES('late')", delayed, txn);
            var pending = insert.ExecuteNonQueryAsync(ct);
            while (!active.IsFenced || !old.Activation.Fence.IsClosed) await Task.Delay(10, ct);
            Assert.Equal(true, await database.ScalarAsync("SELECT expires_at>clock_timestamp() FROM tenant_leases"));
            Assert.Null(active.Gate.TryEnter());
            Assert.Null(active.Gate.TryEnterProducer());
            Assert.Throws<TenantFencedException>(() => old.Database.Write(tx => tx.Execute("INSERT INTO partition_receipts(key) VALUES('refused')")));
            var stopped = await Record.ExceptionAsync(() => uncertain.WaitAsync(ct));
            Assert.IsAssignableFrom<IOException>(stopped);
            Assert.False(sessions.Accepting);
            Assert.Throws<InvalidOperationException>(() => sessions.Timers.List(session.Id));
            Assert.Equal(true, await database.ScalarAsync("SELECT expires_at>clock_timestamp() FROM tenant_leases"));
            while (await database.ScalarAsync("SELECT expires_at>clock_timestamp() FROM tenant_leases") is true) await Task.Delay(50, ct);
            replacement = successor.RunAsync(stop.Token);
            await successor.Serving.WaitAsync(ct);
            var next = await successor.Activations!.ActivateAsync(slug).WaitAsync(ct);
            Assert.True(next.Id.Epoch > active.Id.Epoch);
            Assert.False(pending.IsCompleted);
            wire.Heal();
            var stale = await Assert.ThrowsAsync<PostgresException>(() => pending);
            Assert.Equal(TenantDb.FenceSqlState, stale.SqlState);
            Assert.Equal(0L, await database.ScalarAsync("SELECT count(*) FROM partition_receipts"));
            using var reconnected = await Connect(successor);
            var restored = second.Host.Sessions;
            Assert.Equal(session.Id, (await restored.RequiredAsync(session.Id)).Id);
            Assert.Equal((string?)timer["id"], (string?)Assert.Single(restored.Timers.List(session.Id))!["id"]);
            var accepted = Dispatch(restored, "after");
            var request = await Frame(reconnected);
            Assert.Equal("after", (string?)request["args"]!["content"]);
            var receipt = await files.Execute((string)request["tool"]!, request["args"]!.AsObject(), session.Agent, temp.Path, false);
            var reply = new JsonObject { ["type"] = "tool_call_response", ["callId"] = request["callId"]!.DeepClone(), ["result"] = receipt };
            await reconnected.SendAsync(Encoding.UTF8.GetBytes(reply.ToJsonString()), WebSocketMessageType.Text, true, ct);
            Assert.Equal((string?)receipt["output"], (string?)(await accepted.WaitAsync(ct))?["output"]);
            Assert.Equal("after", File.ReadAllText(Path.Combine(temp.Path, "after")));
        }
        finally
        {
            wire.Heal();
            stop.Cancel();
            await Task.WhenAll(running, replacement ?? Task.CompletedTask).WaitAsync(TimeSpan.FromSeconds(20));
        }
    }
}
