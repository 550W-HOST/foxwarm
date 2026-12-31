using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Blobs;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Schema;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Storage;
using YamlDotNet.Core;
using YamlDotNet.Core.Tokens;

namespace Foxwarm.Hosted.Export;

internal static class HostedExport
{
    internal static async Task<int> CommandAsync(HostedBootstrap bootstrap, string[] options, TextWriter output, TextWriter error)
    {
        string? tenant = null, root = null, deployment = bootstrap.DeploymentConfigPath;
        var journal = false;
        for (var i = 0; i < options.Length; i++)
        {
            var option = options[i];
            if (option == "--journal") { journal = true; continue; }
            if (i + 1 >= options.Length || options[i + 1].StartsWith("--", StringComparison.Ordinal)) return await Usage();
            switch (option)
            {
                case "--tenant": tenant = options[++i]; break;
                case "--data-root": root = options[++i]; break;
                case "--deployment-config": deployment = options[++i]; break;
                default: return await Usage();
            }
        }
        if (string.IsNullOrWhiteSpace(tenant) || string.IsNullOrWhiteSpace(root)) return await Usage();
        var blobs = deployment is null ? bootstrap.RequireDeployment().Blobs : DeploymentConfiguration.Load(deployment).Blobs;
        var (current, previous) = bootstrap.RequireKeks();
        await using var app = new PgDatabase(bootstrap.RequireDatabaseUrl(), "foxwarm-export");
        await using var control = new PgDatabase(bootstrap.RequireMigrateDatabaseUrl(), "foxwarm-export-lock");
        await RunAsync(app, control, current, previous, tenant, root, journal, blobs, bootstrap.AgentsVolume, output);
        return 0;

        async Task<int> Usage() { await error.WriteLineAsync(HostedCli.Usage); return HostedCli.UsageError; }
    }

    private const string Existing = "The export destination already exists. Choose a new directory.";
    private const string Offline = "Suspend the tenant and wait for its owner to release the lease before exporting.";
    internal static async Task RunAsync(PgDatabase app, PgDatabase control, KeyEncryptionKey current, KeyEncryptionKey? previous,
        string tenant, string destination, bool journal, BlobSettings? blobs, string? volume, TextWriter output, CancellationToken token = default)
    {
        await SchemaMigrator.RequireCompatibleAsync(app, token: token);
        destination = Path.TrimEndingDirectorySeparator(Path.GetFullPath(destination));
        if (Path.Exists(destination) || new DirectoryInfo(destination).LinkTarget != null) throw new HostedBootstrapException(Existing);
        var parent = HostedDirectory.ExistingDirectory(Path.GetDirectoryName(destination)!);
        destination = Path.Combine(parent, Path.GetFileName(destination));
        var staging = Path.Combine(parent, ".foxwarm-export-" + Guid.NewGuid().ToString("N"));
        bool created = false;
        var summary = new SortedDictionary<string, long>();
        try
        {
            var freshToken = await control.ClusterAsync(async (tx, ct) =>
            {
                using var command = tx.Command("SELECT tenant_id, state, profile, min_reader_version, credential_version, object_identity, import_fingerprint FROM tenants WHERE name=$1 FOR UPDATE", tenant);
                int id, floor;
                string profile, identity;
                bool versioned;
                byte[]? fingerprint;
                using (var row = await command.ExecuteReaderAsync(ct))
                {
                    if (!await row.ReadAsync(ct)) throw new HostedBootstrapException($"Tenant {tenant} doesn't exist.");
                    id = row.GetInt32(0);
                    if (row.GetString(1) != "suspended") throw new HostedBootstrapException(Offline);
                    profile = row.GetString(2);
                    floor = row.GetInt32(3);
                    versioned = row.GetInt64(4) != 0;
                    identity = row.IsDBNull(5) ? tenant : row.GetString(5);
                    fingerprint = row.IsDBNull(6) ? null : (byte[])row[6];
                }
                using var lease = tx.Command("""
                    SELECT greatest($2,min_reader_version) FROM tenant_leases
                    WHERE tenant_id=$1 AND (state='released' OR expires_at<=clock_timestamp()) FOR UPDATE
                    """, id, floor);
                if (await lease.ExecuteScalarAsync(ct) is not int lockedFloor) throw new HostedBootstrapException(Offline);
                floor = lockedFloor;
                if (floor > AgentCatalog.ReaderVersion) throw new HostedBootstrapException($"Tenant {tenant} requires installation reader level {floor}.");
                // A collector may already have committed a version-specific S3 delete claim
                // and be finishing it outside its transaction. The tenant lock prevents new claims.
                if (tx.Scalar("SELECT foxwarm_blob_gc_has_pending_deletes($1)", id) is true)
                    throw new HostedBootstrapException("Finish the pending blob collection before exporting the tenant.");
                // Offline scans stream whole tables into SQLite. The online per-statement
                // budget would truncate large exports; no serving lease depends on these reads.
                var db = new TenantDb(app, id, 0, statementTimeout: TimeSpan.Zero, idleTimeout: TimeSpan.Zero);
                // Both URLs are independently configurable. An equal numeric tenant ID in a
                // different installation would otherwise read a tenant whose writers never stopped.
                var witness = "foxwarm-export-" + Guid.NewGuid().ToString("N");
                tx.Scalar("SELECT set_config('application_name',$1,true)", witness);
                var relation = tx.Scalar("SELECT 'tenant_leases'::regclass::oid::bigint");
                if (db.Read(t => t.Scalar("""
                    SELECT row_security_active('session_heads') AND 'tenant_leases'::regclass::oid::bigint=$2
                        AND EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1)
                    """, witness, relation)) is not true)
                    throw new HostedBootstrapException("The application and migration connections must use the same hosted database and schema, with tenant row security active.");
                if (db.Read(t => t.Scalar("SELECT 1 FROM session_identity_pending_move")) != null)
                    throw new HostedBootstrapException("Complete the pending Session identity move before exporting.");
                string? physical = null;
                if (profile == "operator") physical = ExportFiles.OperatorRoot(volume, id, parent);
                Import.HostedImport.CreatePrivateDirectory(staging);
                created = true;
                await using var source = new PostgresStorageContext(db, staging);
                using var installation = InstallationLock.Acquire(staging);
                var run = new ExportRun(source, staging, summary);
                await run.WriteStoresAsync(journal, ct);
                await run.WriteDocumentsAsync(floor, ct);
                await run.WriteFilesAsync(blobs, identity, physical, ct);
                var ring = new HostedKeyRing(db, current, previous);
                var keys = ring.Exists ? ring.OpenRotationReadKeys() : default;
                run.WriteSecrets(keys.Current, fingerprint ?? keys.OriginFingerprint, versioned, keys.PreviousRedactionAes);
                // A dropped lock connection must fail this transaction, before the tree is published.
                return versioned;
            }, token);
            try { ExportFiles.Publish(staging, destination); }
            catch (IOException) when (Path.Exists(destination) || new DirectoryInfo(destination).LinkTarget != null) { throw new HostedBootstrapException(Existing); }
            created = false;
            foreach (var (name, count) in summary) await output.WriteLineAsync($"{name}: {count}");
            if (!journal) await output.WriteLineAsync("Journal request content was omitted; usage and redaction ledgers were exported.");
            await output.WriteLineAsync("File mode rebuilds its search indexes from the Archive.");
            if (freshToken) await output.WriteLineAsync("A new file-mode HTTP token was written to state/token.");
            await output.WriteLineAsync($"Exported tenant {tenant} to {destination}.");
        }
        catch (TenantKeysLockedException ex) { throw new HostedBootstrapException(ex.Message); }
        finally { if (created) Directory.Delete(staging, recursive: true); }
    }
}

internal sealed partial class ExportRun(PostgresStorageContext source, string root, SortedDictionary<string, long> counts)
{
    private TenantDb Database => source.Database;
    private string State => Path.Combine(root, "state");

    private List<string> Strings(string sql, params object?[] parameters) => Database.Read(tx =>
    {
        using var cmd = tx.Command(sql, parameters);
        using var rows = cmd.ExecuteReader();
        var values = new List<string>();
        while (rows.Read()) values.Add(rows.GetString(0));
        return values;
    });

    // Preserve Node and Agent files workspaces by their distinct file names, byte for byte.
    private void WriteCodeWorkspaces(string? text, CancellationToken ct)
    {
        var directory = Path.Combine(State, "vscode-web");
        foreach (var (nodeId, entry) in Foxwarm.Code.CodeWorkspaceDocument.Parse(text))
        {
            ct.ThrowIfCancellationRequested();
            var name = Foxwarm.Code.CodeWorkspaceDocument.Name(nodeId);
            if (Foxwarm.Code.CodeWorkspaceDocument.KeyOf(name) != nodeId)
                throw new InvalidDataException("Invalid stored Code workspace Node.");
            Directory.CreateDirectory(directory);
            new AtomicJsonFile(directory, name).WriteTextPayload(entry.Text, ct);
        }
    }

    internal async Task WriteDocumentsAsync(int floor, CancellationToken ct)
    {
        var docs = new FileStateDocuments(root);
        foreach (var name in Enum.GetValues<StateDocumentName>())
        {
            if (name is StateDocumentName.Secrets or StateDocumentName.McpOAuth or StateDocumentName.WebPush) continue;
            var text = await source.Documents.Open(name).ReadTextAsync(ct);
            if (name == StateDocumentName.CodeWorkspaces)
            {
                WriteCodeWorkspaces(text, ct);
                continue;
            }
            if (name == StateDocumentName.Installation && floor > 0)
            {
                var document = text == null ? new JsonObject() : JsonNode.Parse(text)!.AsObject();
                var required = (int?)document["minimumReaderVersion"] ?? 0;
                if (required > AgentCatalog.ReaderVersion) throw new HostedBootstrapException("The installation document requires a newer reader.");
                if (required < floor) { document["minimumReaderVersion"] = floor; text = document.ToJsonString(); }
            }
            if (text != null) docs.Open(name).ReplaceText(text, ct);
        }
        var config = new FileConfigDocuments(root);
        foreach (var name in Enum.GetValues<ConfigDocumentName>())
        {
            // Decisions apply only to this installation and its live identities.
            if (name == ConfigDocumentName.ApprovalRules) continue;
            if (await source.ConfigDocuments(null).ReadAsync(name, ct) is not { } bytes) continue;
            if (name == ConfigDocumentName.Config) bytes = StandaloneAppConfig(bytes);
            await config.ReplaceAsync(name, bytes, ct);
        }
        foreach (var id in Strings("SELECT session_id FROM session_heads ORDER BY session_id"))
        {
            if (!SessionIdentity.IsValid(id)) throw new InvalidDataException("Invalid stored Session ID.");
            var raw = await source.Authority.ReadRawAsync(id, ct);
            var path = ExportFiles.PathBelow(Path.Combine(State, "sessions"), id + ".json");
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await File.WriteAllTextAsync(path, raw!.Document!.ToJsonString(), ct);
            counts["Session documents"] = counts.GetValueOrDefault("Session documents") + 1;
        }
        var scripts = new Foxwarm.ToolScript.ToolScriptRunStore(root);
        foreach (var key in Strings("SELECT run_id FROM toolscript_runs ORDER BY run_id"))
        {
            var id = key.StartsWith("grants/", StringComparison.Ordinal) ? key[7..] : key;
            if (Foxwarm.ToolScript.ToolScriptRunStore.RecordKey(id) != key)
                throw new InvalidDataException("Invalid stored ToolScript run key.");
            var record = await source.ToolScriptRuns.ReadAsync(id, ct) ?? throw new InvalidDataException("Missing ToolScript run.");
            if ((string?)record["runId"] != id) throw new InvalidDataException("ToolScript run identity mismatch.");
            await scripts.WriteAsync(record, ct);
            counts["ToolScript runs"] = counts.GetValueOrDefault("ToolScript runs") + 1;
        }
    }

    // Only file mode treats the legacy LLM URL as an implicit Vector opt-in. Insert
    // the explicit opt-out into the root mapping, preserving comments and YAML aliases.
    internal static byte[] StandaloneAppConfig(byte[] bytes)
    {
        var text = ConfigDocumentText.Decode(bytes);
        var app = ConfigurationYaml.Parse(text, "app config");
        if (app.ContainsKey("vector") || app["llm"] is not JsonObject llm || !llm.ContainsKey("ollamaBaseUrl"))
            return bytes;

        var scanner = new Scanner(new StringReader(text));
        while (scanner.MoveNext())
        {
            if (scanner.Current is FlowMappingStart flow)
                return Encoding.UTF8.GetBytes(text.Insert((int)flow.Start.Index + 1, "\"vector\": false, "));
            if (scanner.Current is BlockMappingStart block)
            {
                var indent = new string(' ', (int)block.Start.Column - 1);
                return Encoding.UTF8.GetBytes(text.Insert((int)block.Start.Index, "vector: false\n" + indent));
            }
        }
        throw new InvalidDataException("Expected a mapping in the tenant app config.");
    }
}
