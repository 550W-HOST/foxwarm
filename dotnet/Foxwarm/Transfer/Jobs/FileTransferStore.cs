using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

// One installation lock, one owner. Job metadata is the publication point; incomplete
// attempts and their private directories stay unreachable after a crash.
internal sealed class FileTransferStore : TransferStore
{
    private readonly string root;
    private readonly string dataRoot;

    internal FileTransferStore(string dataRoot)
    {
        this.dataRoot = dataRoot;
        root = Path.Combine(
            Foxwarm.Tools.AuthorizationPaths.CanonicalPotential(dataRoot),
            "state",
            "agent-transfers"
        );
        if (new DirectoryInfo(root).LinkTarget != null)
            throw new IOException("Invalid transfer directory.");
        if (!Directory.Exists(root))
            StandaloneTransfer.PrivateDirectory(root);
        else if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(
                root,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            );
    }

    internal override bool LocalMaintenance => true;

    internal override TransferSource OpenSource(AgentCatalog catalog, string agent, CancellationToken token) =>
        new FileTransferSource(dataRoot, catalog, agent, token);

    private string Metadata(Guid id) => Path.Combine(root, id + ".json");

    private string Folder(TransferJob job) =>
        Path.Combine(root, job.Id.ToString(), job.Attempt.ToString());

    internal override TransferJob? Get(Guid id) =>
        File.Exists(Metadata(id)) ? TransferJob.Parse(File.ReadAllText(Metadata(id))) : null;

    private IEnumerable<TransferJob> Jobs() =>
        Directory
            .EnumerateFiles(root, "*.json")
            .Where(name => Guid.TryParse(Path.GetFileNameWithoutExtension(name), out _))
            .Select(file => TransferJob.Parse(File.ReadAllText(file)));

    internal override TransferJob? Occupied() => Jobs().SingleOrDefault(job => job.Occupied);

    internal override TransferJob? Request(Guid id) =>
        Jobs().FirstOrDefault(job => job.RequestId == id);

    internal override TransferJob[] List(int offset, int count) =>
        Jobs()
            .OrderByDescending(job => job.CreatedAt)
            .ThenBy(job => job.Id)
            .Skip(offset)
            .Take(count)
            .ToArray();

    internal override void Save(TransferJob job)
    {
        new AtomicJsonFile(root, job.Id + ".json", privateFile: true).WriteTextPayload(
            job.Serialize(),
            default
        );
        if (job.State == "queued")
            Directory.CreateDirectory(Folder(job));
    }

    internal override async Task WritePartAsync(
        TransferJob job,
        int index,
        ReadOnlyMemory<byte> bytes,
        byte[] digest,
        CancellationToken token
    )
    {
        await using var stream = new FileStream(
            Path.Combine(Folder(job), index + ".part"),
            FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None
        );
        await stream.WriteAsync(bytes, token);
        stream.Flush(true);
        await File.WriteAllBytesAsync(Path.Combine(Folder(job), index + ".sha256"), digest, token);
    }

    internal override async Task<int> ReadPartAsync(
        TransferJob job,
        int index,
        Memory<byte> buffer,
        CancellationToken token
    )
    {
        using var file = AgentExportFiles.OpenRegular(Path.Combine(Folder(job), index + ".part"));
        if (file.Length > buffer.Length)
            throw new InvalidDataException("Oversized transfer part.");
        var bytes = buffer[..(int)file.Length];
        await file.ReadExactlyAsync(bytes, token);
        var digest = await File.ReadAllBytesAsync(
            Path.Combine(Folder(job), index + ".sha256"),
            token
        );
        if (!SHA256.HashData(bytes.Span).AsSpan().SequenceEqual(digest))
            throw new InvalidDataException("Transfer part digest mismatch.");
        return bytes.Length;
    }

    internal override void Details(TransferJob job, int page, JsonArray items) =>
        new AtomicJsonFile(Folder(job), page + ".details", privateFile: true).WriteTextPayload(
            items.ToJsonString(),
            default
        );

    internal override JsonArray DetailPage(TransferJob job, int page) =>
        JsonNode.Parse(File.ReadAllText(Path.Combine(Folder(job), page + ".details")))!.AsArray();

    internal override void Maintain()
    {
        foreach (var job in Jobs())
        {
            if (job.CleanupPending)
            {
                var folder = Path.Combine(root, job.Id.ToString());
                if (Directory.Exists(folder))
                    Directory.Delete(folder, true);
                Save(job with { CleanupPending = false });
            }
            else if (
                !job.Occupied
                && job.UpdatedAt + TransferJob.Retention.TotalMilliseconds <= TransferJob.Now
            )
                File.Delete(Metadata(job.Id));
        }
    }
}
