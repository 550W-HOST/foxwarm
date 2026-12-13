using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal Task LoadMainHostAsync() => LoadMainHostAsync(null);

    /// <param name="phases">Main's startup timeline, which receives one mark per step.</param>
    internal async Task LoadMainHostAsync(MainPhaseTimeline? phases)
    {
        CommittedArchiveIdentity.ValidateStartupEvidence(root, allowPendingIdentityRecovery: true);
        phases?.Mark("archiveIdentity");
        await SqliteOnlyArchivesMigration.RunAsync(root, Journal);
        phases?.Mark("archiveMigration");
        await EnsureIdentityStartupAsync();
        phases?.Mark("identity");
        await agents.BootstrapMainMemoryAsync(hostPaths?.ResourceRoot ?? AppContext.BaseDirectory);
        phases?.Mark("memory");
        await LoadOwnersAsync(startMainServices: true, phases);
    }
}
