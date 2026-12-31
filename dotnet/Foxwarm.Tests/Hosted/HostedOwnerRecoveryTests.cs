using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class HostedOwnerRecoveryTests
{
    private static async Task Settle(SessionManager manager)
    {
        await Task.Delay(750);
        foreach (var owner in manager.Owners())
            await owner.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(10));
    }

    private sealed class Peer : IAsyncDisposable
    {
        private readonly HttpListener listener = new();
        private readonly Task loop;
        private readonly CancellationTokenSource stop = new();
        internal readonly ConcurrentQueue<string> Requests = new();
        internal ResponsesClientOptions Options { get; }

        internal Peer()
        {
            var reserve = new TcpListener(IPAddress.Loopback, 0);
            reserve.Start();
            var port = ((IPEndPoint)reserve.LocalEndpoint).Port;
            reserve.Stop();
            var uri = new Uri("http://127.0.0.1:" + port);
            Options = new(uri, "wire", "a/wire", "", "", 713);
            listener.Prefixes.Add(uri + "/");
            listener.Start();
            loop = Serve();
        }

        private async Task Serve()
        {
            try
            {
                while (!stop.IsCancellationRequested)
                {
                    var context = await listener.GetContextAsync().WaitAsync(stop.Token);
                    Requests.Enqueue(
                        await new StreamReader(context.Request.InputStream).ReadToEndAsync()
                    );
                    var payload =
                        """{"type":"response.completed","response":{"id":"synthetic-startup","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Synthetic work received."}]}],"usage":{"input_tokens":10,"output_tokens":3}}}""";
                    context.Response.ContentType = "text/event-stream";
                    try
                    {
                        await context.Response.OutputStream.WriteAsync(
                            Encoding.UTF8.GetBytes("data: " + payload + "\n\n")
                        );
                        context.Response.Close();
                    }
                    catch (HttpListenerException)
                    {
                        // This client left, as a finished test's manager does; others may still come.
                    }
                }
            }
            catch (Exception error)
                when (stop.IsCancellationRequested
                    && error
                        is OperationCanceledException
                            or HttpListenerException
                            or ObjectDisposedException
                ) { }
        }

        public async ValueTask DisposeAsync()
        {
            stop.Cancel();
            listener.Stop();
            await loop;
            listener.Close();
            stop.Dispose();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task LostWaitCleanupReacquiresItsOwnerBeforeWriting(bool deferred)
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        await using var peer = new Peer();
        await using (var seed = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options)))
        {
            await seed.LoadAsync();
            var owner = await seed.CreateNamedAsync("main", "lost", null, null);
            await owner.Entry.SaveLane.StartWaitAsync(new JsonObject
            {
                ["id"] = "wait", ["declarationVersion"] = 1, ["startedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ["waitExecIds"] = new JsonArray("transfer_lost"),
            });
            Assert.NotNull(owner.WaitSnapshot());
        }
        await using var manager = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options),
            capabilities: RuntimeCapabilities.File with { Limits = Foxwarm.Limits.TenantLimits.Defaults with { HotOwnerBytes = 450000 } })
        { PressureGraceForTest = TimeSpan.Zero, IdleReleaseDelay = TimeSpan.Zero };
        using var pinned = deferred ? await manager.Admission!.HotOwners.ReserveAsync(450000) : null;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(8));
        var retired = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        manager.OwnerLookupReturned = owner =>
        {
            manager.OwnerLookupReturned = null;
            Assert.True(SpinWait.SpinUntil(() => manager.ReleaseIdleOwners() == 1, TimeSpan.FromSeconds(2)));
            retired.SetResult();
        };
        await manager.LoadAsync().WaitAsync(deadline.Token);
        pinned?.Dispose();
        await retired.Task.WaitAsync(deadline.Token);
        while (manager.CatalogMetadata("lost")?.Wait is not null)
            await Task.Delay(20, deadline.Token);
        Assert.Null((await manager.GetExistingAsync("lost"))!.WaitSnapshot());
    }

    [Fact]
    public async Task PinnedRecoveryBacklogDoesNotRereadOwnersBetweenCapacityChanges()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        await using var peer = new Peer();
        await using (var seed = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options)))
        {
            await seed.LoadAsync();
            await seed.CreateNamedAsync("main", "resident", null, null);
            foreach (var id in new[] { "cold-a", "cold-b" })
            {
                var owner = await seed.CreateNamedAsync("main", id, null, null);
                owner.Registry.TriggerOverride = _ => Task.CompletedTask;
                await owner.Registry.Ingress.EnqueueAsync(id, QueueItem.UserText(id));
            }
        }
        await using var manager = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options),
            capabilities: RuntimeCapabilities.File with { Limits = Foxwarm.Limits.TenantLimits.Defaults with { HotOwnerBytes = 450000 } })
        { PressureGraceForTest = TimeSpan.Zero };
        var resident = (await manager.GetExistingAsync("resident"))!;
        var subscription = resident.Subscribe();
        int reads = 0;
        var deferredPass = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        manager.AdmissionReadObserved = id =>
        {
            // Each owner is tried during startup, then once at the start of deferred recovery.
            if (id.StartsWith("cold-", StringComparison.Ordinal) && Interlocked.Increment(ref reads) == 4)
                deferredPass.TrySetResult();
        };
        try
        {
            await manager.LoadAsync();
            await deferredPass.Task.WaitAsync(TimeSpan.FromSeconds(6));
            var afterPass = Volatile.Read(ref reads);
            // More than two grace/eligibility rechecks. Uses of the same subscribed owner
            // also signal a possible change, but neither wake should reread the deferred IDs.
            using (await manager.UseRequiredAsync(resident.Id)) { }
            await Task.Delay(TimeSpan.FromMilliseconds(2300));
            Assert.Equal(afterPass, Volatile.Read(ref reads));
        }
        finally { resident.Unsubscribe(subscription.Id); }
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(6));
        while (peer.Requests.Count < 2) await Task.Delay(20, deadline.Token);
    }

    [Fact]
    public async Task ASmallerDeferredOwnerRunsWhileTheFirstStillCannotFit()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        await using var peer = new Peer();
        var bytes = new Dictionary<string, long>();
        await using (var seed = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options)))
        {
            await seed.LoadAsync();
            foreach (var id in new[] { "a-large", "b-small" })
            {
                var owner = await seed.CreateNamedAsync("main", id, null, null);
                owner.Registry.TriggerOverride = _ => Task.CompletedTask;
                await ForkClearLifecycleTests.AppendAsync(owner, new JsonObject { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = id == "a-large" ? new string('x', 50000) : "small" }) });
                await owner.Registry.Ingress.EnqueueAsync(id, QueueItem.UserText(id));
                bytes[id] = Foxwarm.Limits.HotOwnerBudget.Estimate(await owner.AuthorityStore.PersistedHistoryBytesAsync(default) ?? 0);
            }
            Assert.Equal(new[] { "a-large", "b-small" }, seed.Catalog.RestartIds());
        }
        var small = bytes["b-small"];
        var large = bytes["a-large"];
        Assert.True(large > small);
        await using var manager = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options),
            capabilities: RuntimeCapabilities.File with { Limits = Foxwarm.Limits.TenantLimits.Defaults with { HotOwnerBytes = large + small } });
        using var pinned = await manager.Admission!.HotOwners.ReserveAsync(large + small);
        await manager.LoadAsync().WaitAsync(TimeSpan.FromSeconds(4));
        Assert.Empty(manager.Owners());
        pinned.Resize(large); // Room for the smaller persisted owner, still too little for the first.
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        while (peer.Requests.IsEmpty) await Task.Delay(20, deadline.Token);
        Assert.Contains("small", peer.Requests.First());
        Assert.DoesNotContain(manager.Owners(), owner => owner.Id == "a-large");
    }

    [Fact]
    public async Task ACompletedExecCanWaitForOwnerSpaceOffTheStartupBarrier()
    {
        if (!OperatingSystem.IsLinux()) return;
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        var release = Path.Combine(temp.Path, "release");
        await using var peer = new Peer();
        try
        {
            await using (var seed = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options)))
            {
                await seed.LoadAsync();
                var owner = await seed.CreateNamedAsync("main", "exec-owner", null, null);
                var started = await owner.Executor.ExecuteAsync(owner.Id, new JsonObject {
                    ["command"] = $"while [ ! -f '{release}' ]; do sleep .05; done; printf completed", ["timeout"] = 1 }, default);
                ExecReceipt.Header(started["output"]!.GetValue<string>());
            }
            await File.WriteAllTextAsync(release, "finish");
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(20));
            while (!Directory.EnumerateFiles(temp.Path, "*.exit.json", SearchOption.AllDirectories).Any())
                await Task.Delay(25, deadline.Token);
            await using var manager = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options),
                capabilities: RuntimeCapabilities.File with { Limits = Foxwarm.Limits.TenantLimits.Defaults with { HotOwnerBytes = 400000 } });
            using var pinned = await manager.Admission!.HotOwners.ReserveAsync(400000);
            await manager.LoadMainHostAsync().WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Empty(manager.Owners());
            pinned.Dispose();
            while (peer.Requests.IsEmpty) await Task.Delay(25, deadline.Token);
            Assert.Contains("background-process-finished", peer.Requests.First());
        }
        finally { await File.WriteAllTextAsync(release, "finish"); }
    }

    [Fact]
    public async Task LimitedStartupRunsMoreDurableQueuesThanFitTogether()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        await using var peer = new Peer();
        await using (var seed = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options)))
        {
            await seed.LoadAsync();
            foreach (var id in new[] { "queued-a", "queued-b", "queued-c" })
            {
                var owner = await seed.CreateNamedAsync("main", id, null, null);
                owner.Registry.TriggerOverride = _ => Task.CompletedTask;
                await owner.Registry.Ingress.EnqueueAsync(id, QueueItem.UserText(id));
            }
        }
        await using var manager = new SessionManager(data, work, peer.Options, HostModels.ForTest(peer.Options),
            capabilities: RuntimeCapabilities.File with { Limits = Foxwarm.Limits.TenantLimits.Defaults with { HotOwnerBytes = 400_000 } })
        { PressureGraceForTest = TimeSpan.Zero };
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await manager.LoadAsync().WaitAsync(deadline.Token);
        while (peer.Requests.Count < 3)
            await Task.Delay(20, deadline.Token);
        await Settle(manager);
        Assert.Empty(manager.Catalog.RestartIds());
        Assert.Single(manager.Owners());
    }
}
