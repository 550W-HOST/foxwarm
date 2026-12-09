using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class SessionShutdownTests
{
    private static TaskCompletionSource Signal() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(5);

    [Theory]
    [InlineData(false, true)]
    [InlineData(true, true)]
    [InlineData(false, false)]
    public async Task Launched_tools_settle_with_complete_pairs_and_unstarted_calls_do_not_execute(
        bool terminal,
        bool graceExpired
    )
    {
        var tools = new HeldTools(terminal);
        var chat = new CallsChat(terminal ? 1 : 2);
        var store = new InMemorySessionAuthorityStore();
        var registry = new SessionRegistry(store, chat, tools);
        registry.TriggerOverride = _ => Task.CompletedTask;
        var entry = registry.Add("s");
        await registry.Ingress.EnqueueAsync("s", QueueItem.UserText("seed"));
        var processing = registry.Runner.ProcessQueueAsync("s");
        await tools.Started.Task.WaitAsync(Deadline);
        await registry.Ingress.EnqueueAsync("s", QueueItem.UserText("later"));
        var shutdown = registry.Runner.ShutdownAsync(graceExpired ? TimeSpan.Zero : Deadline, Deadline);
        if (graceExpired)
            await tools.Cancelled.Task.WaitAsync(Deadline);
        else
            Assert.False(tools.Cancelled.Task.IsCompleted);
        Assert.False(shutdown.IsCompleted);
        tools.Release.TrySetResult();
        await shutdown;
        await processing;
        Assert.Equal(1, tools.Effects);
        Assert.Equal(1, tools.Completions);
        Assert.Equal(1, tools.Invocations);
        var snapshot = (await store.LoadAsync("s"))!;
        Assert.Equal(!terminal, snapshot.Busy);
        Assert.Single(snapshot.Queue);
        var rows = snapshot.History.Materialize();
        Assert.Equal(3, rows.Length);
        Assert.Equal("model", rows[1]["role"]!.GetValue<string>());
        Assert.Equal("tool", rows[2]["role"]!.GetValue<string>());
        Assert.Equal(terminal ? 1 : 2, rows[2]["parts"]!.AsArray().Count);
        Assert.Equal(
            "committed effect",
            rows[2]["parts"]![0]!["functionResponse"]!["response"]!["output"]!.GetValue<string>()
        );
        if (!terminal)
        {
            var skipped = rows[2]["parts"]![1]!["functionResponse"]!;
            Assert.Equal("call-1", skipped["tool_use_id"]!.GetValue<string>());
            Assert.Contains(
                "not started because process shutdown",
                skipped["response"]!.ToJsonString()
            );
        }
        Assert.Equal(0, entry.BackgroundProcessorFailureCount);
        Assert.Equal(1, chat.Invocations);
    }

    [Fact]
    public async Task Pending_provider_is_interrupted_without_waiting_for_tool_grace()
    {
        var chat = new FakeChatService();
        chat.EnqueuePlan(async token =>
        {
            await Task.Delay(Timeout.Infinite, token);
            return "unreachable";
        });
        var store = new InMemorySessionAuthorityStore();
        var registry = new SessionRegistry(store, chat);
        registry.TriggerOverride = _ => Task.CompletedTask;
        registry.Add("s");
        await registry.Ingress.EnqueueAsync("s", QueueItem.UserText("seed"));
        var processing = registry.Runner.ProcessQueueAsync("s");
        await chat.FirstCallStarted.Task.WaitAsync(Deadline);
        await registry.Ingress.EnqueueAsync("s", QueueItem.UserText("later"));
        await registry.Runner.ShutdownAsync(TimeSpan.FromMinutes(1)).WaitAsync(Deadline);
        await processing;
        var saved = (await store.LoadAsync("s"))!;
        Assert.True(saved.Busy);
        Assert.Single(saved.Queue);
        Assert.Single(saved.History);
    }

    [Fact]
    public async Task Accepted_turn_scope_does_not_make_busy_deletion_wait_before_sending_Stop()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        await using var manager = new SessionManager(
            data,
            work,
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "busy-target", null, null);
        var entry = owner.Entry;
        var chat = new FakeChatService();
        chat.EnqueuePlan(async token =>
        {
            await Task.Delay(Timeout.Infinite, token);
            return "unreachable";
        });
        var turns = new SessionRegistry(owner.AuthorityStore, chat);
        turns.BindIdentity(owner.Id, entry);
        owner.Registry = turns;
        turns.TriggerOverride = _ => owner.StartProcessing();
        await turns.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("seed"));
        await chat.FirstCallStarted.Task.WaitAsync(Deadline);
        var result = await manager.DeleteAsync(owner.Id).WaitAsync(Deadline);
        Assert.Equal("busy", result["status"]!.GetValue<string>());
        Assert.Equal(1, result["abortedInFlightCount"]!.GetValue<int>());
        await owner.DrainForegroundAsync().WaitAsync(Deadline);
        Assert.False(entry.Snapshot().Busy);
        Assert.NotNull(manager.Catalog.Get(owner.Id));
        Assert.Equal(0, entry.BackgroundProcessorFailureCount);
    }

    [Fact]
    public async Task Final_saves_settle_independent_owners_and_retry_hot_input()
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        using var release = new ManualResetEventSlim();
        var blocked = Signal();
        var otherSaved = Signal();
        var rejectQueueWrites = false;
        var holdingFinalWrite = false;
        void Observe(string id, AtomicJsonWriteStage stage)
        {
            if (rejectQueueWrites && stage == AtomicJsonWriteStage.BeforeRename)
                throw new IOException("Queue save unavailable.");
            if (!holdingFinalWrite)
                return;
            if (id == "first" && stage == AtomicJsonWriteStage.BeforeRename)
            {
                blocked.TrySetResult();
                if (!release.Wait(Deadline + Deadline))
                    throw new TimeoutException();
            }
            if (id == "second" && stage == AtomicJsonWriteStage.AfterDirectorySync)
                otherSaved.TrySetResult();
        }
        await using var manager = new SessionManager(
            temp.Path,
            temp.Path,
            options,
            HostModels.ForTest(options),
            authorityStageHook: Observe
        );
        await manager.LoadAsync();
        var first = await manager.CreateNamedAsync("main", "first", null, null);
        var second = await manager.CreateNamedAsync("main", "second", null, null);
        rejectQueueWrites = true;
        foreach (var owner in new[] { first, second })
            await owner.Entry.SaveLane.AdmitAsync(QueueItem.UserText(owner.Id), SaveKind.BestEffort);
        rejectQueueWrites = false;
        holdingFinalWrite = true;
        var shutdown = manager.ShutdownAsync();
        try
        {
            await Task.WhenAll(blocked.Task, otherSaved.Task).WaitAsync(Deadline);
            Assert.False(shutdown.IsCompleted);
        }
        finally
        {
            release.Set();
            await shutdown;
        }
        foreach (var owner in new[] { first, second })
        {
            var saved = await owner.AuthorityStore.LoadAsync(owner.Id);
            Assert.Single(saved!.Queue);
            Assert.Equal(1L, manager.Catalog.Get(owner.Id)!["queueLength"]!.GetValue<long>());
        }
    }

    private sealed class CallsChat(int calls, string name = "write", JsonObject? args = null)
        : IChatService
    {
        internal int Invocations;

        public Task<ChatResult> ChatAsync(
            string id,
            IReadOnlyList<JsonObject> history,
            CancellationToken token
        )
        {
            Invocations++;
            return Task.FromResult(
                new ChatResult(
                    new JsonObject
                    {
                        ["role"] = "model",
                        ["parts"] = new JsonArray(
                            Enumerable
                                .Range(0, calls)
                                .Select(index =>
                                    (JsonNode)
                                        new JsonObject
                                        {
                                            ["functionCall"] = new JsonObject
                                            {
                                                ["id"] = "call-" + index,
                                                ["name"] = name,
                                                ["args"] = args?.DeepClone() ?? new JsonObject(),
                                            },
                                        }
                                )
                                .ToArray()
                        ),
                    }
                )
            );
        }
    }

    private sealed class HeldTools(bool terminal) : ITurnToolExecutor, ITurnToolControl
    {
        internal readonly TaskCompletionSource Started = Signal(),
            Cancelled = Signal(),
            Release = Signal();
        internal int Effects,
            Completions,
            Invocations;

        public void BeginTurn() { }

        public bool ConsumeFinishAfterBatch() => terminal;

        public async Task<JsonNode?> ExecuteAsync(JsonObject call, CancellationToken token)
        {
            Invocations++;
            Effects++;
            Started.TrySetResult();
            using var registration = token.Register(() => Cancelled.TrySetResult());
            // A completed effect must retain its actual result even after cancellation.
            await Release.Task;
            Completions++;
            return new JsonObject { ["output"] = "committed effect" };
        }
    }
}
