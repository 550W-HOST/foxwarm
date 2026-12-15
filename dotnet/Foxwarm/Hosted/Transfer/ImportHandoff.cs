using Foxwarm.Transfer;

namespace Foxwarm.Hosted.Transfer;

// A replica has one heavy slot. Transfer ownership to the exact next activation
// without a gap in which another tenant's export could acquire it. The database
// alone decides whether the grant may publish; this cache only saves local reads.
internal sealed class ImportHandoff(TransferJob job, TransferContents contents, Action resume)
{
    private static ImportHandoff? offered;
    private Guid Id => job.Id;
    private Guid Request => job.Import!.Approval!.RequestId;
    private TransferContents? Contents => contents;

    internal static bool Take(TransferJob job, out TransferContents? contents)
    {
        var current = Volatile.Read(ref offered);
        if (
            current != null
            && current.Id == job.Id
            && current.Request == job.Import!.Approval!.RequestId
            && Interlocked.CompareExchange(ref offered, null, current) == current
        )
        {
            contents = current.Contents;
            return true;
        }
        // A takeover by another replica uses that replica's allowance.
        contents = null;
        return TransferService.Worker.Wait(0);
    }

    private void Reclaim()
    {
        if (Interlocked.CompareExchange(ref offered, null, this) == this)
        {
            try
            {
                resume();
            }
            finally
            {
                TransferService.Worker.Release();
            }
        }
    }

    internal void Start(Func<Task> restart)
    {
        // The callback disposes the old generation, so the producer it drains must
        // be able to finish independently of this task.
        Volatile.Write(ref offered, this);
        _ = Task.Run(async () =>
        {
            using var deadline = new CancellationTokenSource(
                TimeSpan.FromMilliseconds(
                    Math.Max(1, job.Import!.Approval!.StartBy - TransferJob.Now)
                )
            );
            using var expiry = deadline.Token.Register(Reclaim);
            try
            {
                await restart();
            }
            finally
            {
                Reclaim();
            }
        });
    }
}
