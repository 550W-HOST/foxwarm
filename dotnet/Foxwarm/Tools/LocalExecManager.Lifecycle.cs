using System.Diagnostics;
using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

internal sealed partial class LocalExecManager
{
    private async Task<JsonObject?> WaitAsync(
        ExecRecord record,
        double seconds,
        CancellationToken stop,
        CancellationToken hardCancellation
    )
    {
        var clock = Stopwatch.StartNew();
        using var wake = CancellationTokenSource.CreateLinkedTokenSource(stop, hardCancellation);
        while (clock.Elapsed.TotalSeconds < seconds)
        {
            if (!pending.ContainsKey(record.Id))
                return null;
            if (record.ProviderId is null)
            {
                var status = await ReadStatusAsync(record); // Native status wins over Stop at this observation.
                if (status is not null)
                    return status;
            }
            else
            {
                var query = ReadStatusAsync(record);
                try
                {
                    var status = await query.WaitAsync(
                        TimeSpan.FromMilliseconds(
                            Math.Max(0, seconds * 1000 - clock.Elapsed.TotalMilliseconds)
                        ),
                        wake.Token
                    );
                    if (status is not null)
                        return status;
                }
                catch (TimeoutException)
                {
                    return null;
                }
                catch (OperationCanceledException) when (wake.IsCancellationRequested)
                {
                    return null;
                }
            }
            if (wake.IsCancellationRequested)
                return null;
            var remaining = Math.Max(0, seconds * 1000 - clock.Elapsed.TotalMilliseconds);
            await DelayAsync(
                record.ProviderId is null
                    ? Math.Min(250, remaining)
                    : ProviderForegroundDelay(clock.Elapsed.TotalMilliseconds, remaining),
                wake.Token
            );
        }
        return null;
    }

    // Each Provider poll starts an adapter process, so a command that keeps running is asked less
    // often: every 250 ms for the first seconds, then a tenth of the time waited, up to 2 s. A
    // longer pause still leaves one poll about 250 ms before the wait's deadline.
    internal static double ProviderForegroundDelay(double elapsed, double remaining) =>
        Math.Min(
            Math.Clamp(elapsed / 10, 250, 2000),
            Math.Max(remaining - 250, Math.Min(250, remaining))
        );

    // The background interval: the reconciliation's 5 s, growing with the command's age to 15 s.
    internal static TimeSpan ProviderBackgroundInterval(long ageMilliseconds) =>
        TimeSpan.FromMilliseconds(Math.Clamp(ageMilliseconds / 10, 5_000, 15_000));

    // The reconciliation timer ticks every 5 s; a tick that arrives slightly early still counts.
    private bool ProviderPollDue(ExecRecord record)
    {
        if (record.ProviderId is null || record.Observation.ScheduledPoll is not long last)
            return true;
        return Stopwatch.GetElapsedTime(last)
            >= ProviderBackgroundInterval(Now() - record.StartedAt) - TimeSpan.FromSeconds(1);
    }

    private static async Task DelayAsync(double milliseconds, CancellationToken token)
    {
        try
        {
            await Task.Delay(TimeSpan.FromMilliseconds(milliseconds), token);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    internal void StartReconciliation()
    {
        if (!IsSupported)
            return;
        lock (initializationGate)
        {
            if (reconcileTask is not null)
                return;
            reconcileStop = new CancellationTokenSource();
            reconcileTask = ReconcileLoopAsync(reconcileStop.Token);
        }
    }

    private async Task ReconcileLoopAsync(CancellationToken token)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(5));
        try
        {
            while (await timer.WaitForNextTickAsync(token))
                await ReconcileAsync(scheduled: true);
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    internal Task ReconcileNowAsync() => ReconcileAsync(scheduled: false);

    // A scheduled pass skips a Provider command asked recently enough; every other caller asks all.
    internal async Task ReconcileAsync(bool scheduled)
    {
        await reconciliation.WaitAsync();
        try
        {
            if (!closing && savePending)
                try
                {
                    await MutateAsync(() => { });
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    // Still blocked; the next reconciliation writes it again.
                }
            if (!closing)
                await Task.WhenAll(
                    pending
                        .Values.Where(record =>
                            record.Notify && (!scheduled || ProviderPollDue(record))
                        )
                        .Select(ReconcileRecordAsync)
                );
        }
        finally
        {
            reconciliation.Release();
        }
    }

    private async Task ReconcileRecordAsync(ExecRecord record)
    {
        try
        {
            if (record.ProviderId is not null)
                record.Observation.ScheduledPoll = Stopwatch.GetTimestamp();
            var expired = Now() - record.StartedAt > 24 * 60 * 60 * 1000;
            var status = expired ? null : await ReadStatusAsync(record);
            if (!expired && status is null)
                return;
            var gate = completionGates.GetOrAdd(resolveLifetime(record.SessionId), _ => new(1, 1));
            await gate.WaitAsync();
            try
            {
                if (
                    closing
                    || !pending.TryGetValue(record.Id, out var current)
                    || !ReferenceEquals(record, current)
                )
                    return;
                if (!expired)
                    await notify(
                        record.SessionId,
                        record.Id,
                        await CompletionMessageAsync(record, status!)
                    );
                await MutateAsync(() => Remove(record));
            }
            finally
            {
                gate.Release();
            }
            if (record.Notify)
                Untracked?.Invoke(resolveLifetime(record.SessionId));
        }
        catch (Exception)
        {
            // Failed observation, delivery or persistence retains the existing retry behavior.
        }
    }

    public async ValueTask DisposeAsync()
    {
        closing = true;
        if (registration is not null)
            await registration;
        reconcileStop?.Cancel();
        if (reconcileTask is not null)
            await reconcileTask;
        await reconciliation.WaitAsync();
        reconciliation.Release();
        await mutation.WaitAsync();
        mutation.Release();
        reconcileStop?.Dispose();
    }
}
