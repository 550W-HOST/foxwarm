using System.Data.Common;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using Foxwarm.Tools;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Transfer;

internal sealed class FileTransferSource(
    string dataRoot,
    AgentCatalog catalog,
    string agent,
    CancellationToken token
) : TransferSource(agent, token)
{
    internal const string LinkedSource = "Linked or non-canonical transfer source.";
    internal const string LinkedRoot = "Linked Agent root.";

    private readonly Dictionary<Store, SqliteConnection> dbs = [];
    private readonly string state = AuthorizationPaths.CanonicalPotential(
        Path.Combine(dataRoot, "state")
    );

    private string Source(string relative)
    {
        var path = Path.Combine(state, relative);
        if (Path.GetFullPath(path) != path || AuthorizationPaths.CanonicalPotential(path) != path)
            throw new InvalidDataException(LinkedSource);
        return path;
    }

    protected override bool PendingMove => File.Exists(Source("session-id-move-pending.json"));

    protected override bool AgentExists(string name) =>
        catalog.Exists(name) && (name != "main" || !catalog.HasSharedMainFolder);

    protected override string ReservationTable => "archive_session_id_reservations";

    protected override JsonObject Document(StateDocumentName name)
    {
        var path = Source(name.ToString().ToLowerInvariant() + ".json");
        if (!File.Exists(path))
            return new();
        using var file = AgentExportFiles.OpenRegular(path);
        return JsonNode.Parse(file)!.AsObject();
    }

    protected override List<T> Query<T>(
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

    protected override async Task<JsonObject> AuthorityAsync(string id, TransferReport report)
    {
        using var input = AgentExportFiles.OpenRegular(Source("sessions/" + id + ".json"));
        return await TransferSelection.ReadAuthorityAsync(input, id, Agent, report, Token);
    }

    protected override Stream OpenImage(string key) =>
        AgentExportFiles.OpenRegular(Source("image-blobs/" + key[..2] + "/" + key));

    protected override IEnumerable<SelectedFile> Files()
    {
        var path = AgentExportFiles.ResolveParent(catalog.SourceDirectory(Agent));
        if (path != AuthorizationPaths.CanonicalPotential(path))
            throw new InvalidDataException(LinkedRoot);
        return Walk(new DirectoryInfo(path), "", 0);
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
                yield return new(path, false, 0, null, 0, null, true);
                continue;
            }
            if (entry is DirectoryInfo child)
            {
                yield return new(path, true, 0, null, 0, null);
                foreach (var nested in Walk(child, path + "/", depth + 1))
                    yield return nested;
                continue;
            }
            var name = entry.FullName;
            using var file = AgentExportFiles.OpenRegular(name);
            var opened = OpenFileMetadata.Read(file.SafeFileHandle);
            if (opened.Links != 1 || opened.Size > PortableBounds.FileBytes)
            {
                yield return new(path, false, 0, null, 0, null, true);
                continue;
            }
            var hash = SHA256.HashData(file);
            file.Position = 0;
            yield return new(path, false, opened.Size, hash, 0, () => file);
        }
    }

    public override void Dispose()
    {
        foreach (var db in dbs.Values)
            db.Dispose();
        base.Dispose();
    }
}
