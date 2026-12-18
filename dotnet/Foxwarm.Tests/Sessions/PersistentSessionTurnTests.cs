using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class PersistentSessionTurnTests
{
    [Fact]
    public async Task A_settling_processor_finishes_a_ready_compact_before_deferring_ordinary_input()
    {
        using var temp = new TempDirectory();
        var store = new PersistentSessionAuthorityStore(temp.Path, "s");
        var chat = new ControlledChat();
        chat.QueueResult("answer");
        var ready = true;
        var registry = new SessionRegistry(store, chat)
        {
            TriggerOverride = _ => Task.CompletedTask,
            HasCompletedCompact = _ => ready,
            OnSafePoint = _ => { ready = false; return Task.CompletedTask; },
        };
        var entry = registry.Add("s");
        entry.PauseTurns = () => true;
        await registry.Ingress.EnqueueAsync("s", QueueItem.UserText("Later"));
        await registry.Runner.ProcessQueueAsync("s");
        Assert.False(ready);
        Assert.Single(entry.Snapshot().Queue);
        Assert.Empty(entry.Snapshot().History);
        entry.PauseTurns = null;
        await registry.Runner.ProcessQueueAsync("s");
        Assert.Empty(entry.Snapshot().Queue);
        Assert.Equal("answer", MessageText(entry.Snapshot().History.Materialize()[^1]));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task HeldCanonicalAppendSerializesConcurrentAcknowledgedIngress(bool failPrecommit)
    {
        using var temp = new TempDirectory();
        var hook = new AsyncCommitBarrier(1, failPrecommit);
        var store = new PersistentSessionAuthorityStore(
            temp.Path,
            "s",
            canonicalCommitBarrier: hook.InvokeAsync
        );
        var chat = new ControlledChat();
        chat.QueueResult("first");
        chat.QueueResult("second");
        var registry = new SessionRegistry(store, chat);
        registry.TriggerOverride = _ => Task.CompletedTask;
        var entry = registry.Add("s");
        entry.State.Queue.Add(QueueItem.UserText("A", clientMessageId: "a"));

        var runner = registry.Runner.ProcessQueueAsync("s");
        await hook.Reached.WaitAsync(TimeSpan.FromSeconds(5));
        var ingressB = registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("B", clientMessageId: "b")
        );
        var ingressC = registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("C", clientMessageId: "c")
        );
        Assert.False(ingressB.IsCompleted);
        Assert.False(ingressC.IsCompleted);
        Assert.Empty(entry.Snapshot().History);
        // B/C are not acknowledged until their ordered wait-aware admissions start after the held append.
        Assert.Equal(new[] { "A" }, entry.Snapshot().Queue.Select(QueueText));

        hook.Release();
        if (failPrecommit)
        {
            await Assert.ThrowsAsync<IOException>(() => runner);
            await Task.WhenAll(ingressB, ingressC);
            Assert.Empty(entry.Snapshot().History);
            Assert.Equal(new[] { "A", "B", "C" }, entry.Snapshot().Queue.Select(QueueText));
            await registry.Runner.ProcessQueueAsync("s");
        }
        else
        {
            await Task.WhenAll(ingressB, ingressC);
            await runner;
        }

        var hot = entry.Snapshot();
        var stored = await store.LoadAsync("s");
        Assert.NotNull(stored);
        Assert.Empty(hot.Queue);
        Assert.Empty(stored!.Queue);
        Assert.Equal(
            hot.History.Select(message => message.ToJsonString()),
            stored.History.Select(message => message.ToJsonString())
        );
        Assert.Equal(
            Enumerable.Range(1, hot.History.Count).Select(value => (long)value),
            hot.History.Materialize().Select(Seq)
        );
        Assert.Equal(hot.History.Count + 1, hot.NextMessageSeq);
        Assert.Equal(
            hot.History.Materialize().Select(MessageText),
            hot.History.Materialize().Select(MessageText).Distinct()
        );
        var combined = string.Join("|", hot.History.Materialize().Select(MessageText));
        Assert.Contains("A", combined);
        Assert.Contains("B", combined);
        Assert.Contains("C", combined);
        var archive = store.Archive.ReadMessages();
        Assert.Equal(hot.History.Count, archive.Count);
        // Compare the stored payload, not a re-encoded projection of the Archive DOM.
        Assert.Equal(
            hot.History.Select(message => message.ToJsonString()),
            archive.Select(record => record.MessageJson)
        );
    }

    [Fact]
    public async Task StopCancelsBeforeHeldAssistantAppendCompletesAndPersistsFinalState()
    {
        using var temp = new TempDirectory();
        var sessionId = "stop-while-committing-" + Guid.NewGuid().ToString("N");
        var hook = new AsyncCommitBarrier(2, failAfterRelease: false);
        var store = new PersistentSessionAuthorityStore(
            temp.Path,
            sessionId,
            canonicalCommitBarrier: hook.InvokeAsync
        );
        var chat = new ControlledChat();
        chat.QueueResult("answer");
        string? outcome = null;
        using var observer = new System.Diagnostics.ActivityListener
        {
            ShouldListenTo = source => source.Name == "Foxwarm",
            ActivityStopped = activity =>
            {
                if (Equals(activity.GetTagItem("gen_ai.conversation.id"), sessionId))
                    outcome = activity.GetTagItem("foxwarm.outcome") as string;
            },
        };
        System.Diagnostics.ActivitySource.AddActivityListener(observer);
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        File.WriteAllText(
            Path.Combine(temp.Path, "state", "config.yaml"),
            "otlp: {endpoint: 'http://127.0.0.1:1/v1/traces'}"
        );
        using var traces = Foxwarm.Telemetry.FoxwarmTraces.Open(
            new Foxwarm.Models.ModelConfiguration(temp.Path),
            Foxwarm.Net.EgressPolicy.Unguarded
        );
        var registry = new SessionRegistry(store, chat) { Traces = traces };
        var entry = registry.Add(sessionId);
        entry.State.Queue.Add(QueueItem.UserText("A"));

        var runner = registry.Runner.ProcessQueueAsync(sessionId);
        await hook.Reached.WaitAsync(TimeSpan.FromSeconds(5));
        var stop = registry.Control.StopAsync(sessionId);
        Assert.False(stop.IsCompleted);
        Assert.True(entry.Snapshot().Stopping);

        hook.Release();
        var stopResult = await stop;
        await runner;
        Assert.True(stopResult.AbortedInFlight);
        Assert.Equal("cancelled", outcome);
        var hot = entry.Snapshot();
        var stored = await store.LoadAsync(sessionId);
        Assert.NotNull(stored);
        Assert.False(hot.Busy);
        Assert.False(hot.Stopping);
        Assert.Equal(new long[] { 1, 2 }, hot.History.Materialize().Select(Seq));
        Assert.Equal(
            hot.History.Select(message => message.ToJsonString()),
            stored!.History.Select(message => message.ToJsonString())
        );
    }

    [Theory]
    [InlineData(AtomicJsonWriteStage.BeforeRename, false)]
    [InlineData(AtomicJsonWriteStage.AfterRenameBeforeDirectorySync, true)]
    [InlineData(AtomicJsonWriteStage.AfterDirectorySync, true)]
    public async Task AuthorityFailurePublishesOnlyPostRenameCommit(
        AtomicJsonWriteStage stage,
        bool committed
    )
    {
        using var temp = new TempDirectory();
        var hook = new ThrowingWriteHook(3, stage);
        var store = new PersistentSessionAuthorityStore(
            temp.Path,
            "s",
            authorityStageHook: hook.Invoke
        );
        var chat = new ControlledChat();
        var registry = new SessionRegistry(store, chat);
        registry.TriggerOverride = _ => Task.CompletedTask;
        var entry = registry.Add("s");
        entry.State.Queue.Add(QueueItem.UserText("A"));

        var error = await Record.ExceptionAsync(() => registry.Runner.ProcessQueueAsync("s"));
        Assert.NotNull(error);
        Assert.Equal(committed, error is AuthorityCommittedException);
        var hot = entry.Snapshot();
        var stored = await store.LoadAsync("s");
        Assert.NotNull(stored);
        Assert.Equal(committed ? 1 : 0, hot.History.Count);
        Assert.Equal(committed ? 0 : 1, hot.Queue.Count);
        Assert.Equal(hot.History.Count, store.Archive.ReadMessages().Count);
        Assert.Equal(
            hot.History.Select(message => message.ToJsonString()),
            stored!.History.Select(message => message.ToJsonString())
        );
        Assert.Equal(hot.Queue.Select(QueueText), stored.Queue.Select(QueueText));
        Assert.Empty(chat.Calls);
    }

    [Fact]
    public async Task Timer_can_wake_the_same_session_after_reply_and_release_writes_fail()
    {
        using var temp = new TempDirectory();
        var rejectWrites = false;
        var store = new PersistentSessionAuthorityStore(
            temp.Path,
            "s",
            authorityStageHook: stage =>
            {
                if (rejectWrites && stage == AtomicJsonWriteStage.BeforeRename)
                    throw new IOException("Storage full");
            }
        );
        var chat = new ControlledChat();
        chat.QueueAwaitingResult();
        chat.QueueResult("recovered");
        var registry = new SessionRegistry(store, chat);
        var entry = registry.Add("s");
        entry.State.Queue.Add(QueueItem.UserText("initial"));
        var turn = registry.Runner.ProcessQueueAsync("s");
        await chat.WaitForStarted("s").WaitAsync(TimeSpan.FromSeconds(5));
        rejectWrites = true;
        chat.Complete("uncommitted");
        await Assert.ThrowsAsync<IOException>(() => turn);

        // The last durable checkpoint still belongs to startup recovery. The live turn ended.
        var saved = await store.LoadAsync("s");
        Assert.True(saved!.Busy);
        Assert.Single(saved.History);
        var live = entry.Snapshot();
        Assert.False(live.Busy);
        Assert.Null(live.BusyStartedAt);
        Assert.Single(chat.Calls);

        rejectWrites = false;
        Task? wake = null;
        registry.TriggerOverride = id => wake = registry.Runner.ProcessQueueAsync(id);
        await registry.Ingress.EnqueueTimerAsync(
            "s",
            new QueueItem(QueueItemType.Background, [new JsonObject { ["system"] = "timer" }])
        );
        Assert.NotNull(wake);
        await wake.WaitAsync(TimeSpan.FromSeconds(5));
        var recovered = await store.LoadAsync("s");
        Assert.False(recovered!.Busy);
        Assert.Empty(recovered.Queue);
        Assert.Equal(2, chat.Calls.Count);
        var rows = recovered.History.Materialize();
        Assert.Equal(3, rows.Length);
        Assert.Equal("timer", rows[1]["parts"]![0]!["system"]!.GetValue<string>());
        Assert.Equal("recovered", MessageText(rows[2]));
    }

    [Fact]
    public async Task ExactArchiveReplayIsNotDeletedWhenAuthorityPrecommitFails()
    {
        using var temp = new TempDirectory();
        var hook = new ThrowingWriteHook(3, AtomicJsonWriteStage.BeforeRename);
        var store = new PersistentSessionAuthorityStore(
            temp.Path,
            "s",
            authorityStageHook: hook.Invoke
        );
        var prebuilt = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = "exact" }),
            ["__meta"] = new JsonObject { ["timestamp"] = 1000 },
        };
        // Exact replay includes JSON property order. Match the canonical append's metadata
        // construction (the supplied timestamp precedes the newly assigned sequence).
        var archived = (JsonObject)prebuilt.DeepClone();
        archived["__meta"]!["seq"] = 1;
        Assert.Single(
            store.Archive.WriteMessages([
                ArchiveMessageRecord.Create("s", "main", 1, 1000, archived),
            ])
        );
        var registry = new SessionRegistry(store, new ControlledChat());
        registry.TriggerOverride = _ => Task.CompletedTask;
        var entry = registry.Add("s");
        entry.State.Queue.Add(QueueItem.Prebuilt(prebuilt));

        await Assert.ThrowsAsync<IOException>(() => registry.Runner.ProcessQueueAsync("s"));

        Assert.Empty(entry.Snapshot().History);
        Assert.Single(entry.Snapshot().Queue);
        Assert.Equal(
            archived.ToJsonString(),
            Assert.Single(store.Archive.ReadMessages()).Message.ToJsonString()
        );
    }

    [Fact]
    public async Task OrdinaryAppendPreservesLoadedHistoryVersionAndUsesTsFalsyTimestampRule()
    {
        using var temp = new TempDirectory();
        var store = new PersistentSessionAuthorityStore(temp.Path, "s");
        var queue = new[]
        {
            QueueItem.Prebuilt(Prebuilt("zero", 0L, includeTimestamp: true)),
            QueueItem.Prebuilt(Prebuilt("negative-zero", -0.0, includeTimestamp: true)),
            QueueItem.Prebuilt(Prebuilt("null", null, includeTimestamp: true)),
            QueueItem.Prebuilt(Prebuilt("missing", null, includeTimestamp: false)),
            QueueItem.Prebuilt(Prebuilt("kept", 7L, includeTimestamp: true)),
        };
        await store.CommitAsync(
            new SessionSnapshot(
                "s",
                [],
                queue,
                false,
                null,
                false,
                new JsonObject { ["lastMessageTime"] = 0, ["messageCount"] = 0 },
                1,
                9,
                new JsonObject()
            ),
            SaveKind.Strict
        );
        var chat = new ControlledChat();
        chat.QueueResult("answer");
        var registry = new SessionRegistry(store, chat, clock: () => 4242);
        var entry = await registry.LoadOrAddAsync("s");

        await registry.TriggerProcessingAsync("s");

        var snapshot = entry.Snapshot();
        Assert.Equal(9, snapshot.HistoryVersion);
        Assert.Equal(9, (await store.LoadAsync("s"))!.HistoryVersion);
        Assert.Equal(
            new double[] { 4242, 4242, 4242, 4242, 7, 4242 },
            snapshot.History.Materialize().Select(Timestamp)
        );
    }

    [Fact]
    public async Task SameProcessReopenUsesJsonAuthorityAndFailsClosedWithoutIt()
    {
        using var temp = new TempDirectory();
        var store = new PersistentSessionAuthorityStore(temp.Path, "s");
        var chat = new ControlledChat();
        chat.QueueResult("answer");
        var registry = new SessionRegistry(store, chat);
        var entry = registry.Add("s");
        entry.State.Queue.Add(QueueItem.UserText("A"));
        await registry.Runner.ProcessQueueAsync("s");

        var reopened = new PersistentSessionAuthorityStore(temp.Path, "s");
        var loaded = await reopened.LoadAsync("s");
        Assert.NotNull(loaded);
        Assert.Equal(
            entry.Snapshot().History.Select(message => message.ToJsonString()),
            loaded!.History.Select(message => message.ToJsonString())
        );

        File.Delete(reopened.AuthorityPath);
        var missing = new PersistentSessionAuthorityStore(temp.Path, "s");
        await Assert.ThrowsAsync<SessionAuthorityUnavailableException>(() =>
            missing.LoadAsync("s")
        );
        File.WriteAllText(missing.AuthorityPath, "{not-json");
        var corrupt = new PersistentSessionAuthorityStore(temp.Path, "s");
        await Assert.ThrowsAsync<SessionAuthorityUnavailableException>(() =>
            corrupt.LoadAsync("s")
        );
    }

    private static long Seq(JsonObject message) => message["__meta"]!["seq"]!.GetValue<long>();

    private static double Timestamp(JsonObject message)
    {
        var value = (JsonValue)message["__meta"]!["timestamp"]!;
        if (value.TryGetValue<double>(out var floating))
            return floating;
        if (value.TryGetValue<long>(out var signed))
            return signed;
        if (value.TryGetValue<int>(out var integer))
            return integer;
        throw new InvalidDataException("Test message timestamp is not numeric.");
    }

    private static string QueueText(QueueItem item) =>
        item.Parts?.FirstOrDefault()?["text"]?.GetValue<string>() ?? item.Type.ToString();

    private static string MessageText(JsonObject message) =>
        string.Join(
            "",
            ((JsonArray)message["parts"]!).Select(part => part?["text"]?.GetValue<string>() ?? "")
        );

    private static JsonObject Prebuilt(string text, object? timestamp, bool includeTimestamp)
    {
        var meta = new JsonObject();
        if (includeTimestamp)
            meta["timestamp"] = timestamp switch
            {
                null => null,
                long signed => JsonValue.Create(signed),
                double floating => JsonValue.Create(floating),
                _ => throw new ArgumentException(
                    "Unsupported test timestamp type.",
                    nameof(timestamp)
                ),
            };
        return new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
            ["__meta"] = meta,
        };
    }

    private sealed class TempDirectory : IDisposable
    {
        public TempDirectory()
        {
            Path = System.IO.Path.Combine(
                System.IO.Path.GetTempPath(),
                $"foxwarm-c2-{Guid.NewGuid():N}"
            );
            Directory.CreateDirectory(Path);
        }

        public string Path { get; }

        public void Dispose()
        {
            if (Directory.Exists(Path))
                Directory.Delete(Path, recursive: true);
        }
    }

    private sealed class AsyncCommitBarrier(int targetCommit, bool failAfterRelease)
    {
        private readonly TaskCompletionSource<bool> release = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        private readonly TaskCompletionSource<bool> reached = new(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        public Task Reached => reached.Task;

        public void Release() => release.TrySetResult(true);

        public async Task InvokeAsync(int commit, CancellationToken cancellationToken)
        {
            if (commit != targetCommit)
                return;
            reached.TrySetResult(true);
            await release.Task.WaitAsync(cancellationToken);
            if (failAfterRelease)
                throw new IOException("planned authority precommit failure");
        }
    }

    private sealed class ThrowingWriteHook(int targetWrite, AtomicJsonWriteStage targetStage)
    {
        private int currentWrite;
        private int fired;

        public void Invoke(AtomicJsonWriteStage stage)
        {
            if (stage == AtomicJsonWriteStage.BeforeTempWrite)
                Interlocked.Increment(ref currentWrite);
            if (
                Volatile.Read(ref currentWrite) == targetWrite
                && stage == targetStage
                && Interlocked.Exchange(ref fired, 1) == 0
            )
                throw new IOException("planned authority failure");
        }
    }
}
