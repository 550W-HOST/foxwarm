using Foxwarm.Models;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal Task LoadMainHostAsync() => LoadMainHostAsync(null);

    /// <param name="phases">Main's startup timeline, which receives one mark per step.</param>
    internal async Task LoadMainHostAsync(MainPhaseTimeline? phases)
    {
        Storage.Identities.ValidateStartupEvidence(allowPendingIdentityRecovery: true);
        phases?.Mark("archiveIdentity");
        // Upgrades file-mode data written by earlier versions.
        if (Journal is LlmRequestJournalStore fileJournal)
            await SqliteOnlyArchivesMigration.RunAsync(root, fileJournal);
        phases?.Mark("archiveMigration");
        await EnsureIdentityStartupAsync();
        phases?.Mark("identity");
        await agents.BootstrapMainMemoryAsync(hostPaths?.ResourceRoot ?? AppContext.BaseDirectory);
        phases?.Mark("memory");
        await LoadOwnersAsync(startMainServices: true, phases);
    }
}
