using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Runs against the file and the hosted stores (Hosted/Fixtures/HostedTestBackend.cs).
[Trait("Backend", "neutral")]
public sealed partial class CompactLifecycleTests
{
    private sealed class CompactFixture : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        private readonly HttpClient http;
        private readonly SessionManager authorization;
        internal readonly PersistentSessionAuthorityStore Store;
        internal readonly SessionOwner Owner;
        internal readonly HostModels Models;
        internal readonly PlannerProbe Planner = new();
        internal AtomicJsonWriteStage? FailingStage;
        internal bool FailNextBusyCommit;

        private CompactFixture(HostModels? catalog, TimeProvider? clock)
        {
            var data = Path.Combine(temp.Path, "data");
            var work = Path.Combine(temp.Path, "work");
            Directory.CreateDirectory(work);
            Store = new PersistentSessionAuthorityStore(
                data,
                "s",
                authorityStageHook: stage =>
                {
                    if (FailNextBusyCommit && stage == AtomicJsonWriteStage.AfterRenameBeforeDirectorySync
                        && JsonNode.Parse(File.ReadAllText(Path.Combine(data, "state", "sessions", "s.json")))!["busy"]?.GetValue<bool>() == true)
                    {
                        FailNextBusyCommit = false;
                        throw new IOException("busy commit publication fault");
                    }
                    if (stage == FailingStage)
                        throw new IOException("Injected authority write failure.");
                }
            );
            http = new HttpClient(Planner);
            var options = new ResponsesClientOptions(
                new Uri("http://localhost"),
                "wire",
                "a/wire",
                "",
                "",
                713
            );
            var configuration = JsonNode
                .Parse(
                    """{"default":"a","providers":{"a":{"providerType":"openai-responses","baseUrl":"http://localhost","models":["wire"],"contextLimit":20000,"asyncCompact":false}}}"""
                )!
                .AsObject();
            var models = Models = catalog ?? HostModels.Parse(configuration, new JsonObject());
            var skillsPath = Path.Combine(temp.Path, "skills");
            var agents = new AgentCatalog(data, work);
            var memory = new AgentMemory(agents, new Skills(agents, skillsPath));
            Owner = new SessionOwner("s", "main", models) { Archive = Store.Archive };
            var requests = TestModelOwners.Create(
                http,
                options,
                new ModelRouting(),
                images: Store.Images
            );
            authorization = new SessionManager(
                Path.Combine(temp.Path, "authorization"),
                work,
                options,
                models,
                skillsPath
            );
            Owner.Registry = new SessionRegistry(Store, new FakeChatService())
            {
                TriggerOverride = _ => Task.CompletedTask,
            };
            Owner.Registry.Add("s");
            Owner.Compactor = new SessionCompactor(
                Owner,
                authorization,
                Store,
                models,
                options,
                requests,
                memory,
                timeProvider: clock
            );
            Owner.EnableCommittedNotifications();
        }

        internal static async Task<CompactFixture> CreateAsync(
            HostModels? catalog = null,
            TimeProvider? clock = null
        )
        {
            var fixture = new CompactFixture(catalog, clock);
            await fixture.Owner.Entry.SaveLane.SaveStrictAsync();
            return fixture;
        }

        internal Task SeedAsync() => ForkClearLifecycleTests.AppendAsync(Owner, Enumerable.Range(0, 14)
            .Select(i => new JsonObject { ["role"] = i % 2 == 0 ? "user" : "model", ["parts"] = new JsonArray(new JsonObject { ["text"] = $"seed {i} " + new string('x', 5000) }) }).ToArray());

        public async ValueTask DisposeAsync()
        {
            if (Owner.Compactor.Active)
                await Owner.Compactor.StopAsync();
            await Owner.DrainAsync();
            await authorization.DisposeAsync();
            http.Dispose();
            temp.Dispose();
        }
    }

    private sealed class PlannerProbe : HttpMessageHandler
    {
        internal int Requests;

        internal readonly TaskCompletionSource PlanReached = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal bool Hold;
        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken
        )
        {
            Interlocked.Increment(ref Requests);
            if (Hold) { PlanReached.TrySetResult(); await Task.Delay(Timeout.Infinite, cancellationToken); }
            throw new InvalidOperationException("Pruning should not need a planner request.");
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Idle_timer_checks_the_routed_leaf_on_release_and_again_on_fire(bool revoke)
    {
        using var temp = new TempDirectory();
        var config = new ModelConfiguration(HostPaths.ForDataRoot(temp.Path, environment: _ => null));
        Task SaveAsync(string selectors) => config.SaveAsync(new JsonObject
        {
            ["yaml"] = $$"""
                default: route
                defaults: { idleCompactMinutes: 2, idleCompactSessions: ["*/main"] }
                providers:
                  route: { providerType: session-hash, targets: [a/wire] }
                  a:
                    providerType: openai-responses
                    baseUrl: http://localhost
                    asyncCompact: false
                    contextLimit: 20000
                    idleCompactSessions: {{selectors}}
                    models: [wire]
                """,
        });
        await SaveAsync("[]");
        var clock = new ManualWsClock();
        await using var fixture = await CompactFixture.CreateAsync(config.Models, clock);
        fixture.Planner.Hold = true;
        await fixture.SeedAsync();
        await fixture.Owner.Registry.HostFor("s").AppendHistoryMessageStrictAsync(
            JsonNode.Parse("""
                {"role":"model","parts":[{"text":"done"}],"__meta":{"modelId":"a/wire",
                  "llmRequestTiming":{"startedAt":0},"usage":{"contextTokens":12000}}}
                """)!.AsObject()
        );

        var compactor = fixture.Owner.Compactor;
        fixture.Owner.Entry.NotifyProcessorReleased();
        Assert.False(compactor.IdleScheduled);
        await SaveAsync("[other, s]");
        fixture.Owner.Entry.NotifyProcessorReleased();
        Assert.True(compactor.IdleScheduled);
        clock.Advance(TimeSpan.FromMinutes(1));
        Assert.Equal(0, fixture.Planner.Requests);
        if (revoke)
            await SaveAsync("[other]");
        clock.Advance(TimeSpan.FromMinutes(1));
        await compactor.DrainIdleAsync().WaitAsync(TimeSpan.FromSeconds(5));
        if (revoke)
        {
            Assert.False(compactor.IdleScheduled);
            Assert.False(compactor.Active);
            Assert.Equal(0, fixture.Planner.Requests);
            Assert.True((await compactor.StartManualAsync()).Started);
        }
        await fixture.Planner.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StandaloneCompactionHonorsTheOriginatingTurnSlot(bool fromTurn)
    {
        await using var fixture = await CompactFixture.CreateAsync();
        fixture.Planner.Hold = true;
        await fixture.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        fixture.Owner.Registry.TurnAdmission = slots.EnterAsync;
        using var held = await slots.EnterAsync();
        var source = new SessionRegistry(new InMemorySessionAuthorityStore(), new ControlledChat()).Add("source");
        using var turn = source.EnterTurnScope();
        if (fromTurn)
            turn.AttachSlot(held);
        try
        {
            var starting = fixture.Owner.Compactor.StartManualAsync(sourceTurn: fromTurn ? source : null);
            if (!fromTurn)
            {
                Assert.False(starting.IsCompleted);
                Assert.False(fixture.Owner.Metadata().Busy);
                held.Dispose();
            }
            Assert.True((await starting.WaitAsync(TimeSpan.FromSeconds(5))).Started);
            await fixture.Planner.PlanReached.Task.WaitAsync(TimeSpan.FromSeconds(5));
            Assert.True(fixture.Owner.Metadata().Busy);
            // The initiating turn can finish while the independent target is still busy.
            if (fromTurn)
                turn.ReleaseOwnerSlot();
            Assert.Equal(1, slots.InUse);
        }
        finally
        {
            await fixture.Owner.Compactor.StopAsync().WaitAsync(TimeSpan.FromSeconds(5));
            if (fromTurn)
                turn.ReleaseOwnerSlot();
            else
                held.Dispose();
            await fixture.Owner.Compactor.DrainAsync();
        }
        Assert.Equal(0, slots.InUse);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FailedFirstCompactNotificationLeavesNoRegisteredRun(bool limited)
    {
        await using var f = await CompactFixture.CreateAsync();
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        if (limited) f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        void Fail(SessionRuntimeEvent _) => throw new IOException("initial compact notification failed");
        f.Owner.Changed += Fail;
        try { await Assert.ThrowsAsync<IOException>(() => f.Owner.Compactor.StartManualAsync()); }
        finally { f.Owner.Changed -= Fail; }
        Assert.False(f.Owner.Compactor.Active);
        Assert.False(f.Owner.Entry.HasProcessor);
        Assert.Equal(0, slots.InUse);
        await f.Owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(2));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task FailedPostcommitBusyClaimIsStrictlyReleasedBeforeCompactionReturns(bool limited)
    {
        await using var f = await CompactFixture.CreateAsync();
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        if (limited) f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        f.FailNextBusyCommit = true;
        var failure = await Assert.ThrowsAsync<AuthorityCommittedException>(() => f.Owner.Compactor.StartManualAsync());
        Assert.Contains("busy commit", failure.ToString());
        Assert.False(f.Owner.Metadata().Busy);
        Assert.False((await f.Store.LoadAsync(f.Owner.Id))!.Busy);
        Assert.False(f.Owner.Compactor.Active);
        Assert.False(f.Owner.Entry.HasProcessor);
        Assert.Equal(0, slots.InUse);
    }

    [Fact]
    public async Task ClosingAdmissionEndsAWaitingStandaloneCompact()
    {
        await using var f = await CompactFixture.CreateAsync();
        await f.SeedAsync();
        using var closing = new CancellationTokenSource();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        f.Owner.Registry.AdmissionClosed = closing.Token;
        f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        using var held = await slots.EnterAsync();
        var starting = f.Owner.Compactor.StartManualAsync();
        try
        {
            Assert.False(starting.IsCompleted);
            closing.Cancel();
            Assert.False((await starting.WaitAsync(TimeSpan.FromSeconds(3))).Started);
            Assert.False(f.Owner.Entry.HasProcessor);
        }
        finally { await f.Owner.Compactor.StopAsync(); }
    }

    [Fact]
    public async Task AFailedStandalonePhasePublicationReturnsTheBusyClaimAndSlot()
    {
        await using var f = await CompactFixture.CreateAsync();
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        f.Owner.Changed += _ =>
        {
            if (f.Owner.Compacting) throw new IOException("phase publication failed");
        };
        await Assert.ThrowsAsync<IOException>(() => f.Owner.Compactor.StartManualAsync());
        Assert.False(f.Owner.Compacting);
        Assert.False(f.Owner.Metadata().Busy);
        Assert.False(f.Owner.Entry.HasProcessor);
        Assert.False(f.Owner.Compactor.Active);
        Assert.Equal(0, slots.InUse);
    }

    [Fact]
    public async Task CancellingAWaitingCompactReschedulesItsQueuedInput()
    {
        await using var f = await CompactFixture.CreateAsync();
        await f.SeedAsync();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        f.Owner.Registry.TurnAdmission = slots.EnterAsync;
        using var held = await slots.EnterAsync();
        var wake = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var starting = f.Owner.Compactor.StartManualAsync();
        f.Owner.Registry.TriggerOverride = _ =>
        {
            if (!f.Owner.Entry.HasProcessor) wake.TrySetResult();
            return Task.CompletedTask;
        };
        await f.Owner.Registry.Ingress.EnqueueAsync(f.Owner.Id, QueueItem.UserText("next input"));
        await f.Owner.Compactor.StopAsync();
        Assert.False((await starting).Started);
        await wake.Task.WaitAsync(TimeSpan.FromSeconds(3));
    }
}
