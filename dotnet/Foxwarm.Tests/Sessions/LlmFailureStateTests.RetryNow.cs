using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Retry now ends exactly the backoff the runtime projection named, and nothing else.
public sealed partial class LlmFailureStateTests
{
    private static Func<int, CancellationToken, Task> Backoff(Action entered) =>
        (_, token) =>
        {
            entered();
            return Task.Delay(Timeout.Infinite, token);
        };

    private static Task<ChatResult> Request(
        Provider fixture,
        RetryBackoffWake wake,
        Func<ModelRetryEvent, Task<bool>>? retry,
        CancellationToken cancellationToken = default
    ) =>
        fixture.Requests.RequestAsync(
            new(
                "s",
                fixture.Requests.Capture(fixture.Models, fixture.Models.DefaultKey, null),
                "cache",
                "turn",
                RequestHistory.FromMutable([]),
                (_, _) => Task.FromResult("instructions"),
                ModelRequestScope.Canonical,
                "low-level"
            ),
            new()
            {
                Retry = retry,
                RetryWake = wake,
            },
            cancellationToken
        );

    [Fact]
    public async Task Retry_now_ends_the_named_backoff_and_starts_one_next_attempt_with_the_same_count()
    {
        var waits = 0;
        var firstWait = Signal();
        var secondWait = Signal();
        using var fixture = new Provider(
            _ => Failure(HttpStatusCode.ServiceUnavailable),
            delay: Backoff(() =>
            {
                if (Interlocked.Increment(ref waits) == 1)
                    firstWait.TrySetResult();
                else
                    secondWait.TrySetResult();
            })
        );
        var owner = fixture.Owner;
        await fixture.Enqueue("fail");
        var running = fixture.Run();
        try
        {
            await firstWait.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var pending = owner.RuntimeSnapshot()["retry"]!;
            Assert.Equal(1, pending["attempt"]!.GetValue<int>());
            Assert.Equal(2, pending["nextAttempt"]!.GetValue<int>());
            Assert.Equal(6, pending["maxAttempts"]!.GetValue<int>());
            Assert.True(
                pending["retryAt"]!.GetValue<long>()
                    > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
            );
            var firstId = pending["waitId"]!.GetValue<string>();
            Assert.Equal(1, fixture.Attempts);

            Assert.False(owner.RetryNow("unknown"));
            Assert.True(owner.RetryNow(firstId));
            // The wait has already ended: a second click changes nothing.
            Assert.False(owner.RetryNow(firstId));

            await secondWait.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(2, fixture.Attempts);
            var next = owner.RuntimeSnapshot()["retry"]!;
            Assert.Equal(2, next["attempt"]!.GetValue<int>());
            Assert.Equal(3, next["nextAttempt"]!.GetValue<int>());
            Assert.Equal(6, next["maxAttempts"]!.GetValue<int>());
            Assert.Equal([2000, 5000], fixture.Delays);

            // A late click for the first wait arrives after the next backoff was armed: it must
            // not shorten that one.
            var secondId = next["waitId"]!.GetValue<string>();
            Assert.NotEqual(firstId, secondId);
            Assert.False(owner.RetryNow(firstId));
            await Task.Delay(200);
            Assert.Equal(2, fixture.Attempts);
            Assert.Equal(secondId, SessionWait.Text(owner.RuntimeSnapshot()["retry"]!["waitId"]));
        }
        finally
        {
            // Stop still ends a backoff without another attempt.
            await owner.Registry.Control.StopAsync("s");
            await running.WaitAsync(TimeSpan.FromSeconds(10));
        }
        Assert.Equal(2, fixture.Attempts);
    }

    [Fact]
    public void Retry_now_without_a_waiting_request_is_a_no_op()
    {
        using var fixture = new Provider(_ => Failure());
        var before = fixture.Owner.RuntimeSnapshot().ToJsonString();
        Assert.False(fixture.Owner.RetryNow("unknown"));
        Assert.Equal(before, fixture.Owner.RuntimeSnapshot().ToJsonString());
        Assert.Equal(0, fixture.Attempts);
    }

    [Fact]
    public async Task Retry_now_ends_only_the_addressed_one_of_two_concurrent_backoffs()
    {
        // A foreground request and a background planner of one Session back off at once.
        var wake = new RetryBackoffWake();
        var armed = new List<string>();
        var bothWaiting = Signal();
        using var stop = new CancellationTokenSource();
        using var fixture = new Provider(
            attempt =>
                Failure(
                    attempt <= 2 ? HttpStatusCode.ServiceUnavailable : HttpStatusCode.BadRequest
                ),
            delay: Backoff(() =>
            {
                lock (armed)
                    if (armed.Count == 2)
                        bothWaiting.TrySetResult();
            })
        );
        Func<ModelRetryEvent, Task<bool>> Record(TaskCompletionSource<string> id) =>
            value =>
            {
                if (!value.Final)
                {
                    lock (armed)
                        armed.Add(value.WaitId!);
                    id.TrySetResult(value.WaitId!);
                }
                return Task.FromResult(false);
            };
        var firstId = new TaskCompletionSource<string>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var secondId = new TaskCompletionSource<string>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        var first = Request(fixture, wake, Record(firstId), stop.Token);
        await firstId.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var second = Request(fixture, wake, Record(secondId), stop.Token);
        await bothWaiting.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal(2, fixture.Attempts);

        Assert.True(wake.Wake(await secondId.Task));
        var failure = await Assert.ThrowsAsync<ModelRequestException>(() =>
            second.WaitAsync(TimeSpan.FromSeconds(10))
        );
        Assert.Equal(2, failure.Final.Attempt);
        await Task.Delay(200);
        Assert.Equal(3, fixture.Attempts);
        Assert.False(first.IsCompleted);

        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            first.WaitAsync(TimeSpan.FromSeconds(10))
        );
        Assert.Equal(3, fixture.Attempts);
        Assert.False(wake.Wake(await firstId.Task));
    }

    [Fact]
    public async Task Retry_now_during_the_retry_notice_ends_the_coming_wait()
    {
        var wake = new RetryBackoffWake();
        var woke = false;
        using var fixture = new Provider(
            attempt =>
                Failure(
                    attempt == 1 ? HttpStatusCode.ServiceUnavailable : HttpStatusCode.BadRequest
                ),
            delay: (_, token) => Task.Delay(Timeout.Infinite, token)
        );
        var failure = await Assert.ThrowsAsync<ModelRequestException>(() =>
            Request(
                    fixture,
                    wake,
                    value =>
                    {
                        if (!value.Final)
                            woke = wake.Wake(value.WaitId!);
                        return Task.FromResult(false);
                    }
                )
                .WaitAsync(TimeSpan.FromSeconds(10))
        );
        Assert.True(woke);
        Assert.Equal(2, fixture.Attempts);
        Assert.Equal(2, failure.Final.Attempt);
        Assert.Equal(6, failure.Final.MaxRetries);
        Assert.Null(failure.Final.WaitId);
    }

    [Fact]
    public async Task Cancellation_still_ends_a_backoff_that_retry_now_could_wake()
    {
        var wake = new RetryBackoffWake();
        var waiting = Signal();
        string? waitId = null;
        using var stop = new CancellationTokenSource();
        using var fixture = new Provider(
            _ => Failure(HttpStatusCode.ServiceUnavailable),
            delay: Backoff(() => waiting.TrySetResult())
        );
        var request = Request(
            fixture,
            wake,
            value =>
            {
                waitId = value.WaitId;
                return Task.FromResult(false);
            },
            stop.Token
        );
        await waiting.Task.WaitAsync(TimeSpan.FromSeconds(10));
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            request.WaitAsync(TimeSpan.FromSeconds(10))
        );
        Assert.Equal(1, fixture.Attempts);
        Assert.False(wake.Wake(waitId!));
    }
}
