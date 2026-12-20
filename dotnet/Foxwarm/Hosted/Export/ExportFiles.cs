using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Amazon.S3;
using Amazon.S3.Model;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Tools;

namespace Foxwarm.Hosted.Export;

internal static class ExportFiles
{
    // POSIX rename may replace an existing *empty* directory. Give the final publication
    // the same no-overwrite semantics as Windows Directory.Move, including a racing mkdir.
    internal static void Publish(string staging, string destination)
    {
        if (OperatingSystem.IsWindows()) { Directory.Move(staging, destination); return; }
        int result;
        if (OperatingSystem.IsLinux()) result = RenameNoReplace(-100, staging, -100, destination, 1);
        else if (OperatingSystem.IsMacOS()) result = RenameExclusive(staging, destination, 4);
        else throw new PlatformNotSupportedException("Exclusive directory publication is unavailable on this platform.");
        if (result != 0) throw new IOException("Cannot publish the exported directory.", new Win32Exception(Marshal.GetLastPInvokeError()));
    }

    [DllImport("libc", EntryPoint = "renameat2", SetLastError = true)]
    private static extern int RenameNoReplace(int fromDirectory, string from, int toDirectory, string to, uint flags);
    [DllImport("libc", EntryPoint = "renamex_np", SetLastError = true)]
    private static extern int RenameExclusive(string from, string to, uint flags);

    // Never let a stored object key select a location outside its store on disk.
    internal static string PathBelow(string directory, string key)
    {
        if (Path.IsPathRooted(key) || key.Contains('\\') || key.Contains('\0') || key.Split('/').Any(p => p is "" or "." or ".."))
            throw new InvalidDataException("A stored path cannot be represented in the export directory.");
        return Path.Combine(directory, key);
    }

    internal static string OperatorRoot(string? volume, int tenantId, string parent)
    {
        if (volume == null) throw new HostedBootstrapException("An operator export needs FOXWARM_AGENTS_DIR, the offline Agent volume.");
        var source = HostedBootstrap.OperatorAgentsRoot(volume, tenantId);
        var relative = Path.GetRelativePath(Path.GetDirectoryName(source)!, parent);
        if (relative != ".." && !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal) && !Path.IsPathRooted(relative))
            throw new HostedBootstrapException("Choose an export destination outside the operator Agent volume.");
        if (new DirectoryInfo(source).LinkTarget != null || !Directory.Exists(source))
            throw new HostedBootstrapException("The operator's physical Agent directory is missing or is a symbolic link.");
        return source;
    }

    internal static async Task<long> CopyPhysicalAsync(DirectoryInfo source, string destination, CancellationToken ct)
    {
        Directory.CreateDirectory(destination);
        long count = 0;
        foreach (var item in source.EnumerateFileSystemInfos())
        {
            ct.ThrowIfCancellationRequested();
            var path = Path.Combine(destination, item.Name);
            if (item.LinkTarget is { } link)
            {
                if (item is DirectoryInfo) Directory.CreateSymbolicLink(path, link);
                else File.CreateSymbolicLink(path, link);
            }
            else if (item is DirectoryInfo dir) count += await CopyPhysicalAsync(dir, path, ct);
            else
            {
                if (!WorkspaceTools.RegularFile(item.FullName)) throw new IOException("The physical Agent tree contains a special file: " + item.Name);
                using var input = File.OpenRead(item.FullName);
                if (!WorkspaceTools.RegularFileHandle(input, item.FullName)) throw new IOException("The physical Agent file changed during export.");
                using var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                await input.CopyToAsync(output, ct);
                count++;
            }
            if (!OperatingSystem.IsWindows() && item.LinkTarget == null)
                File.SetUnixFileMode(path, File.GetUnixFileMode(item.FullName) & (UnixFileMode)0x1ff);
        }
        return count;
    }
}

internal sealed partial class ExportRun
{
    internal async Task WriteFilesAsync(BlobSettings? blobs, string identity, string? physical, CancellationToken ct)
    {
        var s3 = blobs?.S3;
        using var client = s3 == null ? null : OpenClient(s3);
        IBlobStore Store(string name) => client == null ? new PgBlobStore(Database, name)
            : new S3BlobStore(client, s3!.Bucket, identity, name, conditionalWrites: false);

        foreach (var (name, image) in new[] { (PostgresStorageContext.ImageBlobsName, true), (PostgresStorageContext.ArtifactBlobsName, false) })
        {
            var directory = Path.Combine(State, image ? "image-blobs" : "artifacts");
            var store = Store(name);
            long count = 0;
            await foreach (var key in Keys(name, ct))
            {
                if (image && (key.Length <= 2 || key.Contains('/'))) throw new InvalidDataException("Invalid image blob name.");
                var path = ExportFiles.PathBelow(directory, image ? key[..2] + "/" + key : key);
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                using var input = store.OpenRead(key);
                using var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                await input.CopyToAsync(output, ct);
                count++;
            }
            counts[name] = count;
        }
        var agents = Directory.CreateDirectory(Path.Combine(root, "agents")).FullName;
        if (physical != null)
        {
            counts["Agent files"] = await ExportFiles.CopyPhysicalAsync(new DirectoryInfo(physical), agents, ct);
            return;
        }
        var files = new PgAgentFileStore(Database, Store(PgAgentFileStore.BlobStoreName), () => AgentStoreLimits.Default);
        var entries = Database.Read(tx =>
        {
            using var cmd = tx.Command("SELECT agent, path, kind FROM agent_files ORDER BY agent, path");
            using var rows = cmd.ExecuteReader();
            var result = new List<(string, string, string)>();
            while (rows.Read()) result.Add((rows.GetString(0), rows.GetString(1), rows.GetString(2)));
            return result;
        });
        long copied = 0;
        foreach (var (agent, key, kind) in entries)
        {
            ct.ThrowIfCancellationRequested();
            if (agent.Length > 0) AgentCatalog.ValidateName(agent);
            var directory = agent.Length == 0 ? agents : ExportFiles.PathBelow(agents, agent);
            var path = key.Length == 0 && kind == "dir" ? directory : ExportFiles.PathBelow(directory, key);
            if (kind == "dir") Directory.CreateDirectory(path);
            else
            {
                var content = await files.ReadAsync(agent.Length == 0 ? null : agent, key, ct);
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                using var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
                await output.WriteAsync(content.Bytes, ct);
                copied++;
            }
        }
        counts["Agent files"] = copied;

        async IAsyncEnumerable<string> Keys(string name, [EnumeratorCancellation] CancellationToken token)
        {
            if (client == null)
            {
                foreach (var key in Strings("SELECT key FROM blob_objects WHERE store=$1 ORDER BY key", name)) yield return key;
                yield break;
            }
            var prefix = S3Blobs.TenantRoot(identity) + name + "/";
            var request = new ListObjectsV2Request { BucketName = s3!.Bucket, Prefix = prefix };
            while (true)
            {
                var page = await client.ListObjectsV2Async(request, token);
                foreach (var item in page.S3Objects ?? [])
                {
                    if (!item.Key.StartsWith(prefix, StringComparison.Ordinal)) throw new IOException("Object list escaped the tenant prefix.");
                    yield return item.Key[prefix.Length..];
                }
                if (page.IsTruncated != true) yield break;
                request.ContinuationToken = page.NextContinuationToken ?? throw new IOException("Incomplete object listing without a continuation token.");
            }
        }
    }

    private static AmazonS3Client OpenClient(S3BlobSettings settings)
    {
        // Unlike runtime startup, an offline reader never sends a conditional-write capability probe.
        var (user, secret) = settings.ReadCredentials();
        return S3Blobs.Client(settings, user, secret);
    }
}
