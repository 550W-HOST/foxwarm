using System.Data.Common;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Transfer;

internal sealed partial class FileTransferSource(
    FileStorageContext storage,
    AgentCatalog catalog,
    string Agent,
    CancellationToken Token
)
{
    private readonly Dictionary<Store, SqliteConnection> dbs = [];
    private readonly string state = AuthorizationPaths.CanonicalPotential(
        Path.Combine(storage.DataRoot, "state")
    );

    private string Source(string relative)
    {
        var path = Path.Combine(state, relative);
        if (Path.GetFullPath(path) != path || AuthorizationPaths.CanonicalPotential(path) != path)
            throw new InvalidDataException("Linked or non-canonical transfer source.");
        return path;
    }

    private bool PendingMove => File.Exists(Source("session-id-move-pending.json"));

    private bool AgentExists(string name) =>
        catalog.Exists(name) && (name != "main" || !catalog.HasSharedMainFolder);

    private JsonObject Document(string name)
    {
        var path = Source(name);
        if (!File.Exists(path))
            return new();
        using var file = AgentExportFiles.OpenRegular(path);
        return JsonNode.Parse(file)!.AsObject();
    }

    private List<T> Query<T>(
        Store store,
        string sql,
        Func<DbDataReader, T> read,
        params object[] parameters
    )
    {
        if (!dbs.TryGetValue(store, out var db))
        {
            var name = store switch
            {
                Store.Catalog => "catalog.sqlite",
                Store.Archive => "archive-store.sqlite",
                _ => "tasks.sqlite",
            };
            var path = Source(name);
            foreach (var suffix in new[] { "-wal", "-shm", "-journal" })
                _ = Source(name + suffix);
            if (store == Store.Tasks && !File.Exists(path))
                return [];
            db = new SqliteConnection(
                new SqliteConnectionStringBuilder
                {
                    DataSource = path,
                    Mode = SqliteOpenMode.ReadOnly,
                    Pooling = false,
                }.ToString()
            );
            dbs[store] = db;
            db.Open();
        }
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        for (int i = 0; i < parameters.Length; ++i)
            cmd.Parameters.AddWithValue("$" + (i + 1), parameters[i]);
        return Page(cmd, read);
    }

    private async Task<JsonObject> AuthorityAsync(string id, TransferReport report)
    {
        using var input = AgentExportFiles.OpenRegular(Source("sessions/" + id + ".json"));
        return await TransferSelection.ReadAuthorityAsync(input, id, Agent, report, Token);
    }

    private Stream OpenImage(string key) =>
        AgentExportFiles.OpenRegular(Source("image-blobs/" + key[..2] + "/" + key));

    private IEnumerable<SelectedFile> Files()
    {
        var directory = new DirectoryInfo(catalog.SourceDirectory(Agent));
        if (directory.FullName != AuthorizationPaths.CanonicalPotential(directory.FullName))
            throw new InvalidDataException("Linked Agent root.");
        return Walk(directory, "", 0);
    }

    private IEnumerable<SelectedFile> Walk(DirectoryInfo folder, string prefix, int depth)
    {
        foreach (
            var entry in folder
                .EnumerateFileSystemInfos()
                .OrderBy(item => item.Name, StringComparer.Ordinal)
        )
        {
            Token.ThrowIfCancellationRequested();
            var path = prefix + entry.Name;
            if (depth >= 32 || AgentExportFiles.FolderExclusion(entry, Agent, path) != null)
            {
                yield return new(path, false, 0, null, null, true);
                continue;
            }
            if (entry is DirectoryInfo child)
            {
                yield return new(path, true, 0, null, null);
                foreach (var nested in Walk(child, path + "/", depth + 1))
                    yield return nested;
                continue;
            }
            var name = entry.FullName;
            using var file = AgentExportFiles.OpenRegular(name);
            var opened = OpenFileMetadata.Read(file.SafeFileHandle);
            if (opened.Links != 1 || opened.Size > PortableBounds.FileBytes)
            {
                yield return new(path, false, 0, null, null, true);
                continue;
            }
            var hash = SHA256.HashData(file);
            file.Position = 0;
            yield return new(path, false, opened.Size, hash, () => file);
        }
    }

    public void Dispose()
    {
        foreach (var db in dbs.Values)
            db.Dispose();
        transcript.Dispose();
    }
}
