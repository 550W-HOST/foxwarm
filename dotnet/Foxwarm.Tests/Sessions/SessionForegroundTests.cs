using System.Collections.Concurrent;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class SessionForegroundTests
{
    private static readonly TimeSpan Deadline = TimeSpan.FromSeconds(15);

    private static TaskCompletionSource Signal() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static ForegroundTicket Submit(
        SessionRegistry registry,
        string text = "start",
        CancellationToken attachment = default,
        string id = "s"
    ) =>
        registry.Ingress.SubmitForeground(
            id,
            [new JsonObject { ["text"] = text }],
            () => { },
            attachment
        );

    private sealed class Run
    {
        internal readonly InMemorySessionAuthorityStore Store = new();
        internal readonly FakeChatService Chat = new();
        internal readonly SessionRegistry Registry;
        internal readonly SessionEntry Entry;
        internal readonly ConcurrentQueue<ForegroundEvent> Events = new();
        internal readonly TaskCompletionSource Released = Signal();

        internal Run(IChatService? provider = null, int limit = 5000)
        {
            Registry = new(Store, provider ?? Chat, maxToolIterations: limit);
            Entry = Registry.Add("s");
            Entry.Foreground.Changed += Events.Enqueue;
            Entry.ProcessorReleased = () => Released.TrySetResult();
        }

        internal ForegroundEnd[] Ends =>
            Events.Where(e => e.End is not null).Select(e => e.End!).ToArray();

        internal Task Web(string text, QueueDelivery delivery = QueueDelivery.Now) =>
            Registry.Ingress.EnqueueAsync(
                "s",
                QueueItem.UserText(text, clientMessageId: text),
                delivery
            );

        internal Task<ForegroundEnd> End(ForegroundTicket ticket) =>
            ticket.Completion.WaitAsync(Deadline);
    }

    [Fact]
    public async Task Cancel_before_the_strict_admission_point_does_not_admit_input()
    {
        var run = new Run();
        run.Store.Hold("s");
        var earlier = run.Entry.SaveLane.SaveStrictAsync();
        await run.Store.WaitForCommitAsync("s").WaitAsync(Deadline);
        var ticket = Submit(run.Registry);
        ticket.Cancel();
        run.Store.Release("s");
        await earlier;
        var end = await run.End(ticket);
        Assert.False(end.Accepted);
        Assert.Null(end.TurnId);
        Assert.Equal(ForegroundEnding.Cancelled, end.Ending);
        Assert.Empty(run.Entry.Snapshot().Queue);
        Assert.Empty(run.Chat.Calls);
    }

    [Fact]
    public async Task Admission_rechecks_authority_and_rejects_commands_and_prior_runnable_work()
    {
        var run = new Run();
        Assert.Throws<InvalidDataException>(() =>
            run.Registry.Ingress.SubmitForeground(
                "s",
                [new JsonObject { ["text"] = "@bot /stop" }],
                () => { },
                default
            )
        );
        var denied = run.Registry.Ingress.SubmitForeground(
            "s",
            [new JsonObject { ["text"] = "test" }],
            () => throw new UnauthorizedAccessException(),
            default
        );
        Assert.Equal(ForegroundEnding.Rejected, (await run.End(denied)).Ending);
        run.Registry.TriggerOverride = _ => Task.CompletedTask;
        await run.Web("already queued");
        var busy = await run.End(Submit(run.Registry));
        Assert.Equal(ForegroundEnding.Busy, busy.Ending);
        Assert.False(busy.Accepted);
        Assert.Equal("already queued", Assert.Single(run.Entry.Snapshot().Queue).ClientMessageId);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Failed_ticket_releases_the_remaining_runnable_input(bool withdraw)
    {
        var run = new Run();
        var queued = Signal();
        var resume = Signal();
        run.Registry.TriggerOverride = async id =>
        {
            if (withdraw && queued.TrySetResult())
            {
                await resume.Task;
                return;
            }
            run.Store.ClearFailure(id, SaveKind.Strict);
            await run.Registry.Runner.ProcessQueueAsync(id);
        };
        if (!withdraw)
            run.Store.Fail("s", new AuthorityCommittedException("projection", new IOException()), SaveKind.Strict);
        var ticket = Submit(run.Registry);
        if (withdraw)
        {
            await queued.Task.WaitAsync(Deadline);
            run.Store.Fail("s", new IOException("withdrawal"), SaveKind.Strict);
            ticket.Cancel();
        }
        var end = await run.End(ticket);
        resume.SetResult();
        Assert.True(end.Accepted);
        Assert.Equal(ForegroundEnding.Failed, end.Ending);
        await run.Released.Task.WaitAsync(Deadline);
        Assert.Single(run.Chat.Calls);
        Assert.Empty(run.Entry.Snapshot().Queue);
    }

    [Fact]
    public async Task Cancellation_during_strict_save_withdraws_only_its_own_input_and_keeps_the_wake()
    {
        var run = new Run();
        await run.Entry.SaveLane.StartWaitAsync(
            new JsonObject { ["id"] = "old", ["waitForInput"] = true }
        );
        await run.Web("same", QueueDelivery.NoWake);
        run.Store.ResetCommitSignal("s");
        run.Store.Hold("s");
        var ticket = Submit(run.Registry, "same");
        await run.Store.WaitForCommitAsync("s").WaitAsync(Deadline);
        ticket.Cancel();
        ticket.Cancel();
        run.Store.Release("s");
        var end = await run.End(ticket);
        Assert.True(end.Accepted);
        Assert.Equal(ForegroundEnding.Cancelled, end.Ending);
        Assert.Null(end.InputSeq);
        Assert.Single(run.Ends);
        var saved = (await run.Store.LoadAsync("s"))!;
        Assert.Null(SessionWait.Current(saved.Meta));
        Assert.Equal("same", Assert.Single(saved.Queue).ClientMessageId);
        Assert.Empty(run.Chat.Calls);
    }

    [Fact]
    public async Task Queued_cancel_preserves_another_ingress_even_with_the_same_client_id()
    {
        var run = new Run();
        var queued = Signal();
        var start = Signal();
        run.Registry.TriggerOverride = async id =>
        {
            queued.TrySetResult();
            await start.Task;
            await run.Registry.Runner.ProcessQueueAsync(id);
        };
        var ticket = Submit(run.Registry, "same");
        await queued.Task.WaitAsync(Deadline);
        await run.Registry.Ingress.EnqueueAsync(
            "s",
            QueueItem.UserText("same", clientMessageId: ticket.InputId)
        );
        ticket.Cancel();
        Assert.Equal(ForegroundEnding.Cancelled, (await run.End(ticket)).Ending);
        Assert.Equal(ticket.InputId, Assert.Single(run.Entry.Snapshot().Queue).ClientMessageId);
        start.SetResult();
        await run.Released.Task.WaitAsync(Deadline);
        var input = Assert.Single(Assert.Single(run.Chat.Calls).History);
        Assert.Equal(ticket.InputId, (string?)input["__meta"]!["clientMessageId"]);
    }

    [Fact]
    public async Task Cancel_waiting_for_a_tenant_slot_uses_Stop_and_commits_input_without_running()
    {
        var run = new Run();
        var waiting = Signal();
        run.Registry.TurnAdmissionWaiting = () => waiting.TrySetResult();
        run.Registry.TurnAdmission = async token =>
        {
            await Task.Delay(Timeout.Infinite, token);
            throw new InvalidOperationException();
        };
        var ticket = Submit(run.Registry);
        await waiting.Task.WaitAsync(Deadline);
        Assert.False(run.Entry.Snapshot().Busy);
        ticket.Cancel();
        var end = await run.End(ticket);
        Assert.Equal(ForegroundEnding.Cancelled, end.Ending);
        Assert.Null(end.TurnId);
        Assert.Equal(1, end.InputSeq);
        var saved = (await run.Store.LoadAsync("s"))!;
        Assert.Single(saved.History);
        Assert.False(saved.Stopping);
        Assert.Empty(run.Chat.Calls);
        Assert.Single(run.Ends);
    }

    [Fact]
    public async Task Cancel_during_first_append_waits_for_its_publication_and_stops_before_chat()
    {
        var run = new Run();
        var inAppend = Signal();
        var publish = Signal();
        run.Entry.BeforeCanonicalNotification = () =>
        {
            inAppend.TrySetResult();
            return publish.Task;
        };
        var ticket = Submit(run.Registry);
        await inAppend.Task.WaitAsync(Deadline);
        ticket.Cancel();
        Assert.False(ticket.Completion.IsCompleted);
        publish.SetResult();
        var end = await run.End(ticket);
        Assert.NotNull(end.TurnId);
        Assert.Equal(ForegroundEnding.Cancelled, end.Ending);
        Assert.Equal(1, end.InputSeq);
        Assert.Empty(run.Chat.Calls);
        Assert.Single(run.Ends);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Web_stop_and_run_queued_settle_the_interrupted_segment_before_any_successor(
        bool resume
    )
    {
        var run = new Run();
        run.Chat.EnqueuePlan(async token =>
        {
            await Task.Delay(Timeout.Infinite, token);
            return "unreachable";
        });
        var second = Signal();
        var finish = Signal();
        run.Chat.EnqueuePlan(async token =>
        {
            second.TrySetResult();
            await finish.Task.WaitAsync(token);
            return "done";
        });
        var ticket = Submit(run.Registry);
        await run.Chat.FirstCallStarted.Task.WaitAsync(Deadline);
        await run.Web("follow");
        if (resume)
            await run.Registry.Control.DequeueAsync("s");
        else
            await run.Registry.Control.StopAsync("s");
        var end = await run.End(ticket);
        Assert.Equal(ForegroundEnding.Cancelled, end.Ending);
        Assert.Equal(ticket.InputId, end.InputId);
        if (resume)
        {
            await second.Task.WaitAsync(Deadline);
            ticket.Cancel();
            Assert.False(run.Entry.Snapshot().Stopping);
            finish.SetResult();
        }
        await run.Released.Task.WaitAsync(Deadline);
        Assert.Equal(1, run.Entry.ProcessorClaimCount);
        Assert.Equal(resume ? 2 : 1, run.Chat.Calls.Count);
        Assert.Equal(resume ? 2 : 1, run.Ends.Length);
        Assert.Equal(
            "follow",
            (string?)run.Entry.Snapshot().History[1].ToJson()["__meta"]!["clientMessageId"]
        );
        if (resume)
        {
            var started = run.Events.Last(e => e.Kind == ForegroundEventKind.Started);
            Assert.True(started.Sequence > end.EventSequence);
            Assert.NotEqual(end.TurnId, started.TurnId);
            Assert.Null(run.Ends[1].InputId);
            Assert.Equal(ForegroundEnding.Completed, run.Ends[1].Ending);
        }
    }

    [Fact]
    public async Task Joined_input_keeps_the_turn_and_revoked_or_rejected_handles_cannot_stop_it()
    {
        var run = new Run();
        var finish = Signal();
        run.Chat.EnqueuePlan(async token =>
        {
            await finish.Task.WaitAsync(token);
            return "first";
        });
        using var attachment = new CancellationTokenSource();
        var ticket = Submit(run.Registry, attachment: attachment.Token);
        await run.Chat.FirstCallStarted.Task.WaitAsync(Deadline);
        var busy = Submit(run.Registry, "not admitted");
        Assert.Equal(ForegroundEnding.Busy, (await run.End(busy)).Ending);
        busy.Cancel();
        await run.Web("follow");
        attachment.Cancel();
        ticket.Cancel();
        finish.SetResult();
        var end = await run.End(ticket);
        Assert.Equal(ForegroundEnding.Completed, end.Ending);
        Assert.Equal(2, run.Chat.Calls.Count);
        var commits = run.Events.Where(e => e.Kind == ForegroundEventKind.Committed).ToArray();
        Assert.Equal(ticket.InputId, commits[0].InputId);
        Assert.Null(commits[1].InputId);
        Assert.Equal("follow", commits[1].ClientMessageId);
        Assert.Equal([1L, 3L], commits.Select(e => e.InputSeq!.Value));
        Assert.All(commits, e => Assert.Equal(end.TurnId, e.TurnId));
        Assert.Equal(5, end.NextMessageSeq);
        Assert.DoesNotContain(ticket.InputId, run.Chat.Calls[1].History[0].ToJsonString());
    }

    [Fact]
    public async Task Shutdown_during_provider_preserves_checkpoint_and_finishes_once()
    {
        var run = new Run();
        run.Chat.EnqueuePlan(async token =>
        {
            await Task.Delay(Timeout.Infinite, token);
            return "unreachable";
        });
        var ticket = Submit(run.Registry);
        await run.Chat.FirstCallStarted.Task.WaitAsync(Deadline);
        await run.Registry.Runner.ShutdownAsync().WaitAsync(Deadline);
        Assert.Equal(ForegroundEnding.Shutdown, (await run.End(ticket)).Ending);
        Assert.Single(run.Ends);
        Assert.True((await run.Store.LoadAsync("s"))!.Busy);
        var refused = await run.End(Submit(run.Registry));
        Assert.False(refused.Accepted);
        Assert.Equal(ForegroundEnding.Shutdown, refused.Ending);
    }

    [Fact]
    public async Task Admission_closed_during_the_queue_save_keeps_input_for_restart()
    {
        var run = new Run();
        run.Store.Hold("s");
        var ticket = Submit(run.Registry);
        await run.Store.WaitForCommitAsync("s").WaitAsync(Deadline);
        await run.Registry.Runner.ShutdownAsync();
        run.Store.Release("s");

        var end = await run.End(ticket);
        Assert.True(end.Accepted);
        Assert.Equal(ForegroundEnding.Shutdown, end.Ending);
        Assert.Null(end.InputSeq);
        Assert.Single((await run.Store.LoadAsync("s"))!.Queue);
        Assert.Empty(run.Chat.Calls);
    }

    [Fact]
    public async Task A_failed_admission_releases_its_reservation_and_a_skipped_start_reports_acceptance()
    {
        var run = new Run();
        run.Store.Fail("s", new IOException("admission"));
        var failed = await run.End(Submit(run.Registry));
        Assert.Equal(ForegroundEnding.Failed, failed.Ending);
        Assert.False(failed.Accepted);
        Assert.Empty(run.Entry.Snapshot().Queue);
        run.Store.ClearFailure("s");
        run.Registry.TriggerOverride = _ => Task.CompletedTask;
        var skipped = await run.End(Submit(run.Registry));
        Assert.Equal(ForegroundEnding.NotStarted, skipped.Ending);
        Assert.True(skipped.Accepted);
        Assert.Null(skipped.TurnId);
        Assert.Single(run.Entry.Snapshot().Queue);
    }

    [Fact]
    public async Task A_ticket_cannot_interrupt_a_turn_started_by_another_input()
    {
        var run = new Run();
        var finish = Signal();
        run.Chat.EnqueuePlan(async token =>
        {
            await finish.Task.WaitAsync(token);
            return "independent";
        });
        await run.Web("independent");
        await run.Chat.FirstCallStarted.Task.WaitAsync(Deadline);
        var denied = Submit(run.Registry);
        Assert.Equal(ForegroundEnding.Busy, (await run.End(denied)).Ending);
        denied.Cancel();
        Assert.False(run.Entry.Snapshot().Stopping);
        finish.SetResult();
        await run.Released.Task.WaitAsync(Deadline);
        Assert.Equal(
            ForegroundEnding.Completed,
            Assert.Single(run.Ends, e => e.TurnId is not null).Ending
        );
        Assert.Single(run.Chat.Calls);
    }

    [Fact]
    public async Task Strict_release_failure_overrides_a_completed_model_result()
    {
        var run = new Run();
        run.Registry.OnTurnCompleted = (_, _) =>
        {
            run.Store.Fail("s", new IOException("release"), SaveKind.Strict);
            return Task.CompletedTask;
        };
        var end = await run.End(Submit(run.Registry));
        Assert.Equal(ForegroundEnding.Failed, end.Ending);
        Assert.Equal(3, end.NextMessageSeq);
        Assert.Single(run.Ends);
    }

    private sealed class ResultProvider(ChatResult result) : IChatService
    {
        public Task<ChatResult> ChatAsync(
            string sessionId,
            IReadOnlyList<JsonObject> history,
            CancellationToken cancellationToken
        ) => Task.FromResult(result);
    }

    [Fact]
    public async Task Empty_answers_token_limits_and_request_limits_have_distinct_endings()
    {
        async Task<ForegroundEnding> Ending(ChatResult result)
        {
            var run = new Run(new ResultProvider(result), limit: 1);
            return (await run.End(Submit(run.Registry))).Ending;
        }
        Assert.Equal(ForegroundEnding.Completed, await Ending(new ChatResult(null)));
        Assert.Equal(
            ForegroundEnding.MaxTokens,
            await Ending(ChatResult.Text("cut") with { TruncatedStopReason = "max_tokens" })
        );
        Assert.Equal(
            ForegroundEnding.MaxTurnRequests,
            await Ending(ChatResult.Text("next") with { ContinueTurn = true })
        );
    }
}
