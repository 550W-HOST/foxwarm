using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

// An import shares the export service's job slot, lock, worker and lifetime. Recovery and
// reporting must also work on owners that cannot accept a new import hand-off.
internal interface IImportJobs
{
    ITransferImports? Receiver { get; }
    TransferJob? Recover(TransferJob? occupied);
    JsonObject Present(TransferJob job);
    TransferJob Retry(TransferJob job, int attempt);
    Task<TransferJob> ValidateAsync(TransferJob job, Action<TransferProgress> progress, CancellationToken token);
    void Cancel(TransferJob job);
}

// Only a generation that can hand off a confirmed job may offer these routes.
internal interface ITransferImports
{
    TransferJob Receive(JsonObject body, string initiator);
    Task UploadAsync(Guid id, int index, HttpRequest request);
    TransferJob Plan(Guid id, JsonObject body);
    TransferJob Confirm(Guid id, JsonObject body, HttpContext context);
}

internal sealed partial class TransferService : IAsyncDisposable
{
    // The process hosts many tenants but only one heavy export or validation at a time.
    internal static readonly SemaphoreSlim Worker = new(1, 1);
    private readonly Lock gate = new();
    private readonly TransferStore store;
    private readonly IImportJobs? importJobs;
    private readonly SessionManager manager;
    private readonly CancellationTokenSource shutdown;
    private readonly TimeSpan settle;
    private readonly Task housekeeper;
    private CancellationTokenSource? stop;
    private readonly List<Reader> serving = [];
    private Task worker = Task.CompletedTask;
    private bool disposed;
    private Guid? current;
    private bool discarded;
    private bool recovered;
    internal bool Admissions => store.Enabled && manager.Capabilities.AgentTransferAdmissions;
    internal ITransferImports? Imports => importJobs?.Receiver;

    partial void BindImports(ref IImportJobs? jobs);

    internal JsonObject Capabilities() =>
        new()
        {
            ["export"] = true,
            ["import"] = Imports is not null,
            ["admissions"] = Admissions,
        };

    internal TransferService(
        SessionManager manager,
        TransferStore store,
        CancellationToken lifetime,
        TimeSpan? settling = null
    )
    {
        this.manager = manager;
        this.store = store;
        BindImports(ref importJobs);
        settle = settling ?? TimeSpan.FromSeconds(30);
        shutdown = CancellationTokenSource.CreateLinkedTokenSource(lifetime, store.Lost);
        housekeeper = MaintainAsync(shutdown.Token);
    }

    private async Task MaintainAsync(CancellationToken token)
    {
        if (!store.LocalMaintenance)
            return;
        using var clock = new PeriodicTimer(TimeSpan.FromMinutes(1));
        try
        {
            do
            {
                try
                {
                    lock (gate)
                        Refresh();
                }
                catch (Exception ex) when (!token.IsCancellationRequested)
                {
                    Console.Error.WriteLine(
                        $"[transfer] File transfer cleanup pending: {ex.GetType().Name}"
                    );
                }
            } while (await clock.WaitForNextTickAsync(token));
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    private TransferJob? Refresh()
    {
        var occupied = store.Occupied();
        if (importJobs is not null)
            occupied = importJobs.Recover(occupied);
        if (!recovered && occupied?.Running == true)
        {
            store.Save(occupied.End("failed", Interrupted()));
            occupied = store.Occupied();
        }
        recovered = true;
        if (
            occupied is { CleanupPending: false, Committing: false, Running: false }
            && occupied.ExpiresAt <= TransferJob.Now
        )
        {
            CancelReaders();
            store.Save(occupied.End("expired"));
            occupied = store.Occupied();
        }
        if (current == null && (occupied?.CleanupPending == true || store.LocalMaintenance))
        {
            store.Maintain();
            if (occupied?.CleanupPending == true)
                occupied = store.Occupied();
        }
        return occupied;
    }

    private static TransferError Interrupted() =>
        new(503, "interrupted", "The transfer was interrupted. Check the job before retrying.");

    private TransferJob Require(Guid id) => store.Get(id) ?? throw TransferError.Missing();

    internal JsonObject Present(TransferJob job) => importJobs?.Present(job) ?? job.Public();

    internal TransferJob Get(Guid id)
    {
        lock (gate)
        {
            Refresh();
            return Require(id);
        }
    }

    internal JsonObject List(int offset, int limit)
    {
        lock (gate)
        {
            var occupied = Refresh();
            var jobs = store.List(offset, limit + 1);
            return new()
            {
                ["jobs"] = new JsonArray(
                    jobs.Take(limit).Select(job => job.Public(list: true)).ToArray()
                ),
                ["nextOffset"] = jobs.Length > limit ? offset + limit : null,
                ["occupiedJobId"] = occupied?.Id.ToString(),
            };
        }
    }

    internal JsonObject Report(Guid id, int offset, int limit)
    {
        lock (gate)
        {
            var job = Get(id);
            if (job.State != "preview")
                job.RequireReady();
            var total = (int)job.Report!["detailCount"]!;
            var items = new JsonArray();
            while (items.Count < limit && offset < total)
            {
                var page = store.DetailPage(job, offset / 100);
                var start = offset % 100;
                if (start >= page.Count)
                    throw TransferError.State();
                for (var i = start; i < page.Count && items.Count < limit; ++i, ++offset)
                    items.Add(page[i]!.DeepClone());
            }
            return new()
            {
                ["items"] = items,
                ["total"] = total,
                ["nextOffset"] = offset < total ? offset : null,
            };
        }
    }

    internal TransferJob Create(
        Guid request,
        string initiator,
        string agent,
        string mode,
        CancellationToken token
    )
    {
        lock (gate)
        {
            var occupied = Refresh();
            if (store.Request(request) is { } existing)
                return
                    existing.Import == null
                    && existing.Agent == agent
                    && existing.Mode == mode
                    && existing.Initiator == initiator
                    ? existing
                    : throw new TransferError(409, "request_conflict", "Request ID already used.");
            var now = TransferJob.Now;
            return Start(
                new(
                    Guid.NewGuid(),
                    request,
                    initiator,
                    agent,
                    mode,
                    1,
                    now,
                    now,
                    null,
                    "queued",
                    new("queued")
                ),
                occupied,
                token
            );
        }
    }

    internal TransferJob Retry(Guid id, int attempt, CancellationToken token)
    {
        lock (gate)
        {
            var occupied = Refresh();
            var existing = Require(id);
            if (existing.Import is not null && importJobs is not null)
                return importJobs.Retry(existing, attempt);
            if (attempt == existing.Attempt - 1 && attempt > 0)
                return existing;
            if (attempt != existing.Attempt || !existing.Retryable)
                throw TransferError.State();
            return Start(
                new(
                    id,
                    existing.RequestId,
                    existing.Initiator,
                    existing.Agent,
                    existing.Mode,
                    attempt + 1,
                    existing.CreatedAt,
                    TransferJob.Now,
                    null,
                    "queued",
                    new("queued")
                ),
                occupied,
                token
            );
        }
    }

    private TransferJob Start(TransferJob job, TransferJob? occupied, CancellationToken token)
    {
        if (!Admissions)
            throw new TransferError(503, "admissions_closed", "New transfers are paused.");
        if (occupied != null || current != null)
            throw new TransferError(
                409,
                "job_occupied",
                "Discard the existing transfer or wait for cleanup."
            );
        if (disposed || shutdown.IsCancellationRequested)
            throw Interrupted();
        try
        {
            manager.PreflightTransfer(store, job, token);
        }
        catch (InvalidDataException)
        {
            throw new TransferError(
                422,
                "unsupported_agent",
                "This Agent cannot be exported with its current policy or identity state."
            );
        }
        return Queue(job);
    }

    private TransferJob Queue(TransferJob job)
    {
        var producers = manager.ScheduledProducers;
        var hold = producers?.TryEnterProducer();
        if (hold == null && producers != null)
            throw Interrupted();
        try
        {
            store.Save(job);
            current = job.Id;
            discarded = false;
            stop = CancellationTokenSource.CreateLinkedTokenSource(shutdown.Token);
            stop.CancelAfter(TransferJob.Deadline);
            if (job.Import != null)
                stop.CancelAfter(
                    TimeSpan.FromMilliseconds(
                        Math.Clamp(
                            job.ExpiresAt!.Value - TransferJob.Now,
                            1,
                            (long)TransferJob.Deadline.TotalMilliseconds
                        )
                    )
                );
            // Do not retain the caller's HttpContext, credentials or request cancellation.
            using (ExecutionContext.SuppressFlow())
                worker = Task.Run(() => RunAsync(job, hold, stop.Token));
            return job;
        }
        catch
        {
            recovered = false;
            hold?.Dispose();
            throw;
        }
    }

    private async Task RunAsync(TransferJob job, IDisposable? hold, CancellationToken token)
    {
        var running = job;
        var entered = false;
        var blocked = false;
        try
        {
            await Worker.WaitAsync(token);
            entered = true;
            void Save(TransferProgress progress)
            {
                lock (gate)
                {
                    token.ThrowIfCancellationRequested();
                    var now = TransferJob.Now;
                    if (progress.Phase == running.Progress.Phase && now - running.UpdatedAt < 1000)
                        return;
                    running = running with
                    {
                        State = job.Import == null ? "exporting" : "validating",
                        UpdatedAt = now,
                        Progress = progress,
                    };
                    store.Save(running);
                }
            }
            var result = job.Import is not null && importJobs is not null
                ? await importJobs.ValidateAsync(job, Save, token)
                : await manager.ExportPortableAsync(job, store, Save, settle, token);
            lock (gate)
            {
                token.ThrowIfCancellationRequested();
                store.Save(result);
            }
        }
        catch (Exception error)
        {
            var failure = error switch
            {
                TransferError known => known,
                OperationCanceledException when shutdown.IsCancellationRequested => Interrupted(),
                OperationCanceledException => new TransferError(
                    503,
                    "timeout",
                    "The transfer timed out."
                ),
                InvalidDataException { InnerException: TransferIdentity.NameCollision conflict } =>
                    new TransferError(422, "invalid_package", conflict.Message, conflict.Ids),
                InvalidDataException { InnerException: SessionRefusal refusal }
                    when job.Import is null => refusal.Busy
                    ? new TransferError(409, "busy", refusal.Message, [refusal.Id])
                    : new TransferError(422, "invalid_package", refusal.Message, [refusal.Id]),
                InvalidDataException => new TransferError(
                    422,
                    "invalid_package",
                    "The Agent or package exceeds a transfer limit or contains unsupported data."
                ),
                _ => new TransferError(
                    503,
                    "internal_error",
                    "The transfer could not be completed."
                ),
            };
            try
            {
                lock (gate)
                {
                    if (
                        !store.Lost.IsCancellationRequested
                        && store.Get(job.Id) is { Running: true } persisted
                    )
                        store.Save(
                            discarded
                                ? persisted.End("cancelled")
                                : persisted.End("failed", failure)
                        );
                }
            }
            catch (Exception)
            {
                blocked = true;
            }
            if (!discarded)
            {
                // Other exception messages can include source data or storage credentials.
                var reason = error switch
                {
                    InvalidDataException
                    {
                        Message: FileTransferSource.LinkedRoot or FileTransferSource.LinkedSource
                    } => error.Message,
                    InvalidDataException { InnerException: SessionRefusal refusal } =>
                        refusal.Message,
                    TransferError known => known.Message,
                    _ => null,
                };
                Console.Error.WriteLine(
                    $"[transfer] Transfer stopped: {failure.Code} ({error.GetType().Name})"
                        + (reason is null ? "." : ": " + reason)
                );
            }
        }
        finally
        {
            if (entered)
                Worker.Release();
            lock (gate)
            {
                current = null;
                stop?.Dispose();
                stop = null;
                if (blocked)
                    recovered = false;
            }
            hold?.Dispose();
        }
    }

    internal TransferJob Cancel(Guid id)
    {
        lock (gate)
        {
            var job = Get(id);
            if (job.State == "cancelled")
                return job;
            importJobs?.Cancel(job);
            if (job.Committing || job.State == "complete")
                throw TransferError.State();
            if (job.Running && current == id)
            {
                discarded = true;
                stop?.Cancel();
                // Retire only after the worker has released every in-flight write.
                return job with { Progress = job.Progress with { Phase = "cleanup" } };
            }
            if (!job.Occupied)
                return job;
            CancelReaders();
            var retired = job.End("cancelled");
            store.Save(retired);
            return retired;
        }
    }

    private void CancelReaders()
    {
        foreach (var reader in serving.ToArray())
            reader.Cancel();
    }

    internal IDisposable Open(
        TransferJob job,
        CancellationToken request,
        out CancellationToken token
    )
    {
        lock (gate)
        {
            var currentJob = Get(job.Id);
            currentJob.RequireReady();
            if (currentJob.Attempt != job.Attempt)
                throw TransferError.State();
            // Download managers may keep the initial full stream alongside ranges.
            if (serving.Count == 4)
                serving[0].Cancel();
            var lease = CancellationTokenSource.CreateLinkedTokenSource(request, shutdown.Token);
            lease.CancelAfter(
                TimeSpan.FromMilliseconds(Math.Max(1, job.ExpiresAt!.Value - TransferJob.Now))
            );
            token = lease.Token;
            var reader = new Reader(this, lease);
            serving.Add(reader);
            return reader;
        }
    }

    private sealed class Reader(TransferService owner, CancellationTokenSource lease) : IDisposable
    {
        internal void Cancel()
        {
            owner.serving.Remove(this);
            lease.Cancel();
        }

        public void Dispose()
        {
            lock (owner.gate)
            {
                owner.serving.Remove(this);
                lease.Dispose();
            }
        }
    }

    internal Task<int> ReadAsync(
        TransferJob job,
        int index,
        Memory<byte> part,
        CancellationToken token
    ) => store.ReadPartAsync(job, index, part, token);

    public async ValueTask DisposeAsync()
    {
        lock (gate)
        {
            if (disposed)
                return;
            disposed = true;
        }
        await shutdown.CancelAsync();
        await Task.WhenAll(worker, housekeeper);
        shutdown.Dispose();
    }
}
