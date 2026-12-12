using System.Net;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Retry now ends the pending backoff of the Session's waiting request and nothing else.
public sealed partial class LlmFailureStateTests
{
    private static Func<int, CancellationToken, Task> Backoff(Action entered) =>
        (_, token) =>
        {
            entered();
            return Task.Delay(Timeout.Infinite, token);
        };

    [Fact]
    public async Task Retry_now_ends_the_backoff_and_starts_one_next_attempt_with_the_same_count()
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
            Assert.Equal(1, fixture.Attempts);

            Assert.True(owner.RetryNow());
            // The wait has already ended: a second click changes nothing.
            Assert.False(owner.RetryNow());

            await secondWait.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Equal(2, fixture.Attempts);
            var next = owner.RuntimeSnapshot()["retry"]!;
            Assert.Equal(2, next["attempt"]!.GetValue<int>());
            Assert.Equal(3, next["nextAttempt"]!.GetValue<int>());
            Assert.Equal(6, next["maxAttempts"]!.GetValue<int>());
            Assert.Equal([2000, 5000], fixture.Delays);
        }
        finally
        {
            // Stop still ends a backoff without another attempt.
            await owner.Registry.Control.StopAsync("s");
            await running.WaitAsync(TimeSpan.FromSeconds(10));
        }
        Assert.Equal(2, fixture.Attempts);
        Assert.False(owner.RetryNow());
    }

    [Fact]
    public void Retry_now_without_a_waiting_request_is_a_no_op()
    {
        using var fixture = new Provider(_ => Failure());
        var before = fixture.Owner.RuntimeSnapshot().ToJsonString();
        Assert.False(fixture.Owner.RetryNow());
        Assert.Equal(before, fixture.Owner.RuntimeSnapshot().ToJsonString());
        Assert.Equal(0, fixture.Attempts);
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
            fixture
                .Requests.RequestAsync(
                    "s",
                    fixture.Requests.Capture(fixture.Models, fixture.Models.DefaultKey, null),
                    "cache",
                    "turn",
                    RequestHistory.FromMutable([]),
                    (_, _) => Task.FromResult("instructions"),
                    value =>
                    {
                        if (!value.Final)
                            woke = wake.Wake();
                        return Task.FromResult(false);
                    },
                    null,
                    null,
                    null,
                    default,
                    ModelRequestScope.Canonical,
                    retryWake: wake
                )
                .WaitAsync(TimeSpan.FromSeconds(10))
        );
        Assert.True(woke);
        Assert.Equal(2, fixture.Attempts);
        Assert.Equal(2, failure.Final.Attempt);
        Assert.Equal(6, failure.Final.MaxRetries);
        Assert.False(wake.Wake());
    }

    [Fact]
    public async Task Cancellation_still_ends_a_backoff_that_retry_now_could_wake()
    {
        var wake = new RetryBackoffWake();
        var waiting = Signal();
        using var stop = new CancellationTokenSource();
        using var fixture = new Provider(
            _ => Failure(HttpStatusCode.ServiceUnavailable),
            delay: Backoff(() => waiting.TrySetResult())
        );
        var request = fixture.Requests.RequestAsync(
            "s",
            fixture.Requests.Capture(fixture.Models, fixture.Models.DefaultKey, null),
            "cache",
            "turn",
            RequestHistory.FromMutable([]),
            (_, _) => Task.FromResult("instructions"),
            null,
            null,
            null,
            null,
            stop.Token,
            ModelRequestScope.Canonical,
            retryWake: wake
        );
        await waiting.Task.WaitAsync(TimeSpan.FromSeconds(10));
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            request.WaitAsync(TimeSpan.FromSeconds(10))
        );
        Assert.Equal(1, fixture.Attempts);
        Assert.False(wake.Wake());
    }
}
