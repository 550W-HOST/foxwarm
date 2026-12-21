using System.Collections.Concurrent;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class LiveCallTests
{
    [Fact]
    public void Transcript_keeps_the_tail_and_repeated_words_but_never_reuses_a_sentence()
    {
        var transcript = new LiveTranscript();
        transcript.Input(0, 200, "Hi", 0);
        transcript.Output(400);
        transcript.Input(1400, 1600, " Please", 1);
        transcript.Input(1800, 2000, " please check order", 2);
        transcript.Delegate("first", 4200, 5);
        transcript.Input(4200, 4400, " seven", 20);
        transcript.Input(4400, 4600, ".", 343);
        transcript.Delegate("first", 4200, 380);
        transcript.Delegate("echo", 4400, 380);
        Assert.Null(transcript.Take(405));
        Assert.Equal(new LiveTranscript.Request("first", "Please please check order seven."), transcript.Take(520));
        Assert.Null(transcript.Take(900));
        transcript.Input(4650, 4700, "!", 940);
        transcript.Input(9000, 9200, " Order nine instead.", 1000);
        transcript.Delegate("second", 9200, 1010);
        Assert.Equal(new LiveTranscript.Request("second", "Order nine instead."), transcript.Take(1450));
        transcript.Input(9100, 9150, "not", 1500);
        transcript.Delegate("late", 9200, 1510);
        Assert.Equal(new LiveTranscript.Request("late", null), transcript.Take(2000));
    }

    [Fact]
    public void A_new_correction_after_the_boundary_remains_available_for_its_own_delegation()
    {
        var transcript = new LiveTranscript();
        transcript.Input(0, 200, "Check seven", 0);
        transcript.Delegate("first", 200, 10);
        transcript.Input(200, 400, ".", 70);
        transcript.Input(600, 800, " Wait, nine!", 350);
        transcript.Delegate("second", 800, 400);
        Assert.Equal(new LiveTranscript.Request("first", "Check seven."), transcript.Take(600));
        Assert.Equal(new LiveTranscript.Request("second", "Wait, nine!"), transcript.Take(1000));
    }

    [Theory]
    [InlineData("算了。", true)]
    [InlineData("停止当前任务", true)]
    [InlineData("Never mind, stop the lookup, cancel that task now.", true)]
    [InlineData("不要停", false)]
    [InlineData("算了，改做 B", false)]
    [InlineData("他说‘停止当前任务’", false)]
    [InlineData("Don't stop that task.", false)]
    public void Only_an_independent_stop_cancels(string text, bool stop) =>
        Assert.Equal(stop, LiveTranscript.IsStop(text));

    private sealed class Run
    {
        internal readonly FakeChatService Chat = new();
        internal readonly SessionRegistry Registry;
        internal readonly SessionEntry Entry;
        internal readonly LiveWork Work;
        internal readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal readonly TaskCompletionSource Finished = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal readonly ConcurrentQueue<ForegroundEvent> Events = new();

        internal Run(bool laterSegment = false)
        {
            Registry = new(new InMemorySessionAuthorityStore(), Chat);
            Entry = Registry.Add("s");
            Work = new(Entry, Registry, InputSender.Administrator(), null, () => { }, default, text => text);
            Entry.Foreground.Changed += Events.Enqueue;
            Entry.ProcessorReleased = () => Finished.TrySetResult();
            if (laterSegment)
                Chat.EnqueueResult("earlier work");
            Chat.EnqueuePlan(async token =>
            {
                await Release.Task.WaitAsync(token);
                return "early answer";
            });
            Chat.EnqueueResult("combined answer");
        }

        internal LiveReport[] Read()
        {
            var reports = new List<LiveReport>();
            while (Events.TryDequeue(out var item))
                if (Work.Observe(item, 0) is { } report)
                    reports.Add(report);
            return reports.ToArray();
        }

        internal async Task WaitForAdmission()
        {
            await Entry.SaveLane.SaveStrictAsync();
            Assert.Single(Entry.Snapshot().Queue);
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task A_busy_owner_consumes_the_input_but_only_an_unmixed_result_is_spoken(bool other)
    {
        var run = new Run();
        if (other)
            await run.Registry.Ingress.EnqueueAsync("s", QueueItem.UserText("chat"));
        else
            run.Work.Submit(new("first", "look it up"), false);
        await run.Chat.FirstCallStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        run.Read();
        run.Work.Submit(new("second", "check nine"), false);
        await run.WaitForAdmission();
        run.Read();
        run.Release.SetResult();
        await run.Finished.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var report = Assert.Single(run.Read(), item => item.Speak);
        Assert.Equal("second", report.Id);
        Assert.Equal(other ? "The result is in chat." : "combined answer", report.Text);
        Assert.Equal(2, run.Chat.Calls.Count);
        Assert.Contains("check nine", run.Chat.Calls[1].History.Last().ToJsonString());
        Assert.Null(run.Work.Stop("old").Completion);
    }

    [Fact]
    public async Task Stop_withdraws_unsent_call_inputs_and_leaves_busy_chat_running()
    {
        var run = new Run();
        await run.Registry.Ingress.EnqueueAsync("s", QueueItem.UserText("ordinary work"));
        await run.Chat.FirstCallStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        run.Work.Submit(new("one", "check seven"), false);
        run.Work.Submit(new("two", "check nine"), false);
        await run.Entry.SaveLane.SaveStrictAsync();
        Assert.Equal(2, run.Entry.Snapshot().Queue.Count);
        Assert.Equal(ForegroundEnding.Cancelled, await run.Work.Stop("stop").Completion!);
        Assert.Empty(run.Entry.Snapshot().Queue);
        Assert.True(run.Entry.Snapshot().Busy);
        Assert.Equal("stopped", run.Work.Progress(1)!.State);
        run.Release.SetResult();
        await run.Finished.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Single(run.Chat.Calls);
        Assert.DoesNotContain(run.Read(), item => item.Speak);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Later_segment_can_only_be_stopped_when_all_inputs_belong_to_the_call(bool mixed)
    {
        var run = new Run(laterSegment: true);
        var later = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var count = 0;
        run.Registry.OnTurnCompleted = async (_, _) =>
        {
            if (++count != 1) return;
            run.Work.Submit(new("next", "check nine"), false);
            if (mixed)
                await run.Registry.Ingress.EnqueueAsync("s", QueueItem.UserText("ordinary work"));
            await run.Entry.SaveLane.SaveStrictAsync();
        };
        run.Entry.Foreground.Changed += value =>
        {
            if (value.Kind == ForegroundEventKind.Committed && count == 1)
                later.TrySetResult();
        };
        run.Work.Submit(new("first", "check seven"), false);
        await later.Task.WaitAsync(TimeSpan.FromSeconds(5));
        run.Read();
        var outcome = await run.Work.Stop("stop").Completion!.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(mixed ? ForegroundEnding.Busy : ForegroundEnding.Cancelled, outcome);
        Assert.Equal(mixed ? "unavailable" : "stopped", run.Work.Progress(1)!.State);
        run.Release.SetResult();
        await run.Finished.Task.WaitAsync(TimeSpan.FromSeconds(5));
        if (mixed)
            Assert.Equal("The result is in chat.", Assert.Single(run.Read(), item => item.Speak).Text);
        else
            Assert.DoesNotContain(run.Read(), item => item.Speak);
    }

    [Fact]
    public async Task Admission_rechecks_revocation_and_cancellation_before_claim()
    {
        var run = new Run();
        var queued = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        run.Registry.TriggerOverride = async _ => { queued.TrySetResult(); await release.Task; };
        run.Work.Submit(new("first", "look it up"), false);
        await queued.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var (_, ticket) = run.Work.Stop("stop");
        Assert.Equal(ForegroundEnding.Cancelled, await ticket!.WaitAsync(TimeSpan.FromSeconds(5)));
        release.SetResult();
        var denied = run.Registry.Ingress.SubmitUser("s", "denied", "live", null, null,
            () => throw new OperationCanceledException(), default, queueIfBusy: true);
        Assert.Equal(ForegroundEnding.Rejected, (await denied.Completion).Ending);
        Assert.Empty(run.Entry.Snapshot().Queue);
        Assert.Empty(run.Chat.Calls);
    }

    [Fact]
    public async Task Only_authorized_progress_and_the_matching_terminal_result_are_spoken()
    {
        var run = new Run();
        run.Work.Submit(new("first", "check"), false);
        await run.Chat.FirstCallStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        run.Entry.Foreground.Progress("Read /private/file");
        run.Read();
        Assert.Null(run.Work.Progress(4000));
        Assert.DoesNotContain("private", run.Work.Progress(5000)!.Text);
        run.Entry.Foreground.Progress("Processing orders");
        run.Read();
        Assert.Null(run.Work.Progress(8000));
        Assert.Equal("Processing orders", run.Work.Progress(15000)!.Text);
        run.Entry.Foreground.Progress(null);
        Assert.Equal("approval", Assert.Single(run.Read()).State);
        run.Release.SetResult();
        await run.Finished.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal("early answer", Assert.Single(run.Read()).Text);
    }

    [Theory]
    [InlineData(QueueDelivery.Now)]
    [InlineData(QueueDelivery.WhenIdle)]
    public async Task Stopping_a_call_keeps_other_queued_work_runnable(QueueDelivery delivery)
    {
        var run = new Run();
        run.Work.Submit(new("first", "look it up"), false);
        await run.Chat.FirstCallStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await run.Registry.Ingress.EnqueueAsync("s", QueueItem.UserText("other work"), delivery);
        Assert.Equal(ForegroundEnding.Cancelled,
            await run.Work.Stop(null).Completion!.WaitAsync(TimeSpan.FromSeconds(5)));
        await run.Chat.FirstCallCompleted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(2, run.Chat.Calls.Count);
        Assert.Contains("other work", run.Chat.Calls[1].History.Last().ToJsonString());
    }

    [Fact]
    public async Task Stop_reports_once_after_owner_settlement()
    {
        var run = new Run();
        run.Work.Submit(new("first", "look it up"), false);
        await run.Chat.FirstCallStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        run.Read();
        var (ack, ticket) = run.Work.Stop("stop");
        Assert.False(ack.Speak);
        Assert.Equal(ForegroundEnding.Cancelled,
            await ticket!.WaitAsync(TimeSpan.FromSeconds(5)));
        Assert.DoesNotContain(run.Read(), item => item.Speak);
        var result = Assert.IsType<LiveReport>(run.Work.Progress(1));
        Assert.Equal("stop", result.Id);
        Assert.Equal("stopped", result.State);
        Assert.Null(run.Work.Stop("duplicate").Completion);
    }
}
