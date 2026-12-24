using System.Globalization;
using System.Text.Json.Nodes;

namespace Foxwarm.Models;

internal sealed record PlatformBudgetFailure(string Code, string? ResetAt = null, bool HasOwnModels = false)
{
    internal void WriteTo(JsonObject retry)
    {
        retry["code"] = Code;
        if (ResetAt is not null)
            retry["resetAt"] = ResetAt;
        if (HasOwnModels)
            retry["hasOwnModels"] = true;
    }
}

// One runtime owns the counter and is the sole writer under its lease. A turn publishes
// its cost locally and starts the write; subsequent admissions await outstanding writes.
internal sealed class PlatformBudget(
    DateTimeOffset created, decimal budget, DateTimeOffset? storedPeriod, decimal storedSpend,
    Func<DateTimeOffset, decimal, Guid, Task> add, TimeProvider clock)
{
    internal static readonly TimeSpan Week = TimeSpan.FromDays(7);
    internal static DateTimeOffset Period(DateTimeOffset created, DateTimeOffset now) =>
        created.ToUniversalTime().AddTicks(Math.Max(0, (now - created).Ticks / Week.Ticks) * Week.Ticks);

    private readonly object gate = new();
    private DateTimeOffset period = storedPeriod ?? created;
    private decimal spent = storedSpend;
    private decimal pending;
    private sealed record Batch(DateTimeOffset Period, decimal Cost, Guid Id);
    private Batch? writing;
    private Task flush = Task.CompletedTask;
    private bool flushing;
    private bool closing;

    private void Advance()
    {
        var current = Period(created, clock.GetUtcNow());
        if (current <= period) return;
        period = current;
        spent = 0;
        // The store only retains the newest period. A prior-period write already in progress
        // remains ordered before any write for the new period.
        pending = 0;
    }

    internal JsonObject Status()
    {
        lock (gate)
        {
            Advance();
            return new() { ["budgetUsd"] = budget, ["spentUsd"] = spent, ["periodStart"] = period,
                ["periodEnd"] = period + Week };
        }
    }

    internal async Task AdmitAsync(CancellationToken token)
    {
        while (true)
        {
            Task work;
            lock (gate)
            {
                Advance();
                if (budget == 0)
                    throw ModelAttemptFailure.PlatformRefusal(
                        "Platform models are unavailable. To add your own model, open Models in the web app.",
                        new("platform_models_unavailable")
                    );
                if (spent >= budget)
                {
                    var resetAt = (period + Week).UtcDateTime;
                    var time = resetAt.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
                    throw ModelAttemptFailure.PlatformRefusal(
                        $"This week's platform model budget is used up. It resets at {time} UTC. "
                            + "You can use your own models or add one under Models in the web app.",
                        new("platform_budget_exhausted", resetAt.ToString("O", CultureInfo.InvariantCulture))
                    );
                }
                if (writing is null && pending == 0) return;
                work = StartFlush();
            }
            try { await work.WaitAsync(token).ConfigureAwait(false); }
            catch (Exception) when (!token.IsCancellationRequested)
            {
                throw ModelAttemptFailure.PlatformRefusal(
                    "Platform model spending could not be saved. Try again shortly.",
                    new("platform_spend_write_failed")
                );
            }
        }
    }

    internal void Settle(decimal cost)
    {
        if (cost == 0) return;
        lock (gate)
        {
            Advance();
            spent += cost;
            pending += cost;
            StartFlush();
        }
    }

    internal Task FlushAsync()
    {
        lock (gate) return StartFlush();
    }

    internal Task CloseAsync()
    {
        lock (gate)
        {
            closing = true;
            return StartFlush();
        }
    }

    private Task StartFlush()
    {
        if (flushing || (writing is null && pending == 0)) return flush;
        flushing = true;
        return flush = Task.Run(WriteAsync);
    }

    private async Task WriteAsync()
    {
        while (true)
        {
            Batch batch;
            lock (gate)
            {
                if (writing is null)
                {
                    if (pending == 0) { flushing = false; return; }
                    writing = new(period, pending, Guid.NewGuid());
                    pending = 0;
                }
                batch = writing;
            }
            var retrySeconds = 1;
            while (true)
            {
                try { await add(batch.Period, batch.Cost, batch.Id).ConfigureAwait(false); break; }
                catch (Exception error)
                {
                    Console.Error.WriteLine("Platform model spend write failed: " + error.GetType().Name);
                    lock (gate)
                    {
                        if (closing)
                        {
                            flushing = false;
                            throw;
                        }
                    }
                    await Task.Delay(TimeSpan.FromSeconds(retrySeconds)).ConfigureAwait(false);
                    retrySeconds = Math.Min(2, retrySeconds + 1);
                }
            }
            lock (gate) writing = null;
        }
    }
}
