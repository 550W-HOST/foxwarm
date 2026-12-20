using Foxwarm.Hosted.Postgres;
using Foxwarm.Storage;

namespace Foxwarm.Hosted;

internal sealed partial class PostgresStorageContext
{
    /// <summary>
    /// The tenant's key ring. The hosted entry opens it before the runtime is built, so a locked
    /// tenant never starts; the credentials store derives its key from it.
    /// </summary>
    internal HostedKeyRing? KeyRing { get; set; }

    private readonly CancellationTokenSource stopRotation = new();
    private Task? rotation;

    internal void StartDekRotation()
    {
        if (KeyRing is not { PreviousRedactionAes: not null } ring) return;
        rotation = Task.Run(async () =>
        {
            while (!stopRotation.IsCancellationRequested)
            {
                try { if (!ring.RotateBatch()) return; }
                catch (TenantFencedException) { return; }
                catch (Exception error)
                {
                    MainLog.Diagnostic("Tenant data key rotation paused: " + MainLog.SafeFailure(error), failure: true);
                    await Task.Delay(TimeSpan.FromSeconds(30), stopRotation.Token);
                }
            }
        });
    }

    private async Task StopDekRotationAsync()
    {
        stopRotation.Cancel();
        try { if (rotation is not null) await rotation; }
        catch (OperationCanceledException) when (stopRotation.IsCancellationRequested) { }
        finally { stopRotation.Dispose(); }
    }

    /// <summary>The tenant configuration documents, written under this replica's name.</summary>
    internal PgConfigDocuments ConfigDocuments(string? writer) => new(Database, writer);

    partial void CreateCredentials(ref IInstanceCredentials? store) =>
        store = new PgInstanceCredentials(
            Database,
            () =>
                (
                    KeyRing
                    ?? throw new InvalidOperationException("The tenant key ring isn't open.")
                ).OpenOrCreate()
        );
}
