namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private sealed record SentFileCopy(string Agent, string Path, long Size, long Generation);

    // `.temp/sent-files/<platform>/<storage name>` of a delivered copy, beside received files.
    internal static string SentFileRelativePath(string platform, string filename, string mime) =>
        TemporaryFileRelativePath("sent-files", platform, filename, mime);

    // A file delivered to the WebUI without a master Node: the staged bytes are copied once into
    // the receiving Agent's store, where they count toward its quotas and stay until deleted
    // through `@agent`, as received files do (D-agent-store-attachments).
    private async Task<SentFileCopy> StoreSentFileAsync(
        string agent,
        string staged,
        string name,
        string mime,
        CancellationToken token
    )
    {
        var store =
            AgentStore
            ?? throw new InvalidOperationException(
                "Files cannot be delivered to the WebUI in this deployment."
            );
        var limit = ReceivedFileLimit;
        var size = new FileInfo(staged).Length;
        if (size > limit)
            throw new InvalidOperationException(
                $"The file is larger than the {Foxwarm.Limits.TenantLimits.Size(limit)} limit for files delivered to the WebUI."
            );
        var bytes = await File.ReadAllBytesAsync(staged, token);
        var relative = SentFileRelativePath("webui", name, mime);
        try
        {
            var generation = await store.WriteAsync(agent, relative, bytes, 0, token);
            return new(agent, relative, bytes.LongLength, generation);
        }
        catch (AgentFileConflictException)
        {
            throw new IOException("Delivered file already exists.");
        }
    }

    // A copy whose receipt never reached a result: only that generation, never a replacement.
    private async Task RemoveSentFileAsync(SentFileCopy copy)
    {
        try
        {
            await AgentStore!.DeleteAsync(
                copy.Agent,
                copy.Path,
                false,
                copy.Generation,
                CancellationToken.None
            );
        }
        catch (Exception error)
        {
            MainLog.Diagnostic("Unreferenced delivered file was not removed: " + error.Message);
        }
    }

    private string SessionAgent(string sessionId) =>
        SessionCatalog.Text(Catalog.Get(sessionId)?["agent"]) ?? "main";
}
