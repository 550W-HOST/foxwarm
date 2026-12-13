using System.Text.Json.Nodes;
using Foxwarm.Artifacts;
using Foxwarm.Images;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Transfer;

internal sealed partial class AgentExport(
    string root,
    string folder,
    string agent,
    string destination,
    bool journal,
    CancellationToken token
)
{
    private readonly string staging = Path.Combine(
        Path.GetDirectoryName(destination)!,
        ".agent-export-" + Guid.NewGuid().ToString("N")
    );
    private readonly Dictionary<string, string> copies = new(StringComparer.Ordinal);
    private readonly JsonObject counts = new();
    private readonly JsonArray omitted = [],
        dangling = [];
    private readonly SortedSet<string> models = new(StringComparer.Ordinal),
        nodes = new(StringComparer.Ordinal),
        channels = new(StringComparer.Ordinal),
        mcp = new(StringComparer.Ordinal);
    private readonly HashSet<string> imageIds = new(StringComparer.Ordinal);
    private readonly HashSet<(string Id, long Revision, string Session)> artifacts = [];
    private readonly string sourceState = AuthorizationPaths.CanonicalPotential(
        Path.Combine(root, "state")
    );
    internal Action<string>? BeforeVerification { get; init; }

    private string Source(string name)
    {
        var path = Path.Combine(sourceState, name.Replace('/', Path.DirectorySeparatorChar));
        if (Path.GetFullPath(path) != path || AuthorizationPaths.CanonicalPotential(path) != path)
            throw new IOException("Unsupported link or path in the source state: " + name);
        return path;
    }

    private string Target(string name) => Path.Combine(staging, "state", name);

    private void Omit(string store, string reason, long? count = null) =>
        omitted.Add(
            new JsonObject
            {
                ["store"] = store,
                ["reason"] = reason,
                ["count"] = count,
            }
        );

    private void Dangling(string field, string value, string reason) =>
        dangling.Add(
            new JsonObject
            {
                ["field"] = field,
                ["value"] = value,
                ["reason"] = reason,
            }
        );

    private static JsonArray ArrayOf(IEnumerable<string> values) =>
        new(values.Select(s => (JsonNode?)JsonValue.Create(s)).ToArray());

    internal async Task<JsonObject> WriteAsync(
        JsonObject agentRow,
        ToolAuthorizationPolicy policy,
        SecretStore? secrets,
        string[] names,
        Func<long, Task> beforePublish
    )
    {
        if (OperatingSystem.IsWindows())
            AgentExportFiles.CreatePrivateWindowsDirectory(staging);
        else
            Directory.CreateDirectory(
                staging,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            );
        var reportPath = destination + ".report.json";
        var reportPublished = false;
        try
        {
            Directory.CreateDirectory(Target(""));
            await InitializeTablesAsync();
            TransferTables(false);
            var keyPath = InstanceKeys.DefaultPath(staging);
            var key = InstanceKeys.OpenOrCreate(keyPath);
            var secretDocument = new Foxwarm.Storage.FileStateDocuments(staging).Open(Foxwarm.Storage.StateDocumentName.Secrets);
            if (File.Exists(Source("secrets.json")) && secrets == null)
                throw new InvalidOperationException("Secret store unavailable.");
            counts["secrets"] =
                secrets?.ExportOwned(agent, new(secretDocument, () => key), false, names) ?? 0;
            var metadata = agentRow.DeepClone().AsObject();
            metadata.Remove("transferFreeze");
            if (SessionWait.Text(metadata["inherit"]) is { } inherit)
            {
                metadata.Remove("inherit");
                Dangling("inherit", inherit, "Inherited Agent not selected; reference cleared.");
            }
            if (SessionWait.Text(metadata["createdBy"]) is { } creator)
            {
                metadata.Remove("createdBy");
                Dangling("createdBy", creator, "Creator Agent not selected; reference cleared.");
            }
            if (SessionWait.Text(metadata["defaultNode"]) is { } defaultNode)
                nodes.Add(defaultNode);
            var agentRows = new JsonObject { [agent] = metadata };
            var installation = new JsonObject
            {
                ["minimumReaderVersion"] = Math.Max(1, AgentCatalog.RequiredReaderLevel(agentRows)),
            };
            await WriteJson("agents.json", agentRows);
            await WriteJson("installation.json", installation);
            // The destination chooses its Vector backend. An explicit false would also
            // suppress a hosted deployment's index of the transferred Archive.
            await File.WriteAllTextAsync(Target("config.yaml"), "{}\n", token);
            using (File.Create(Target(InstallationLock.FileName))) { }
            CopyFolder(new DirectoryInfo(folder), "");
            foreach (var id in sessions)
            {
                var file = "sessions/" + id + ".json";
                Copy(Source(file), Target(file));
                var doc = JsonNode
                    .Parse(await File.ReadAllTextAsync(Target(file), token))!
                    .AsObject();
                foreach (var field in new[] { "model", "childModelDefault" })
                    if (SessionWait.Text(doc[field]) is { } model)
                        models.Add(model);
                if (SessionWait.Text(doc["currentNode"]) is { } node)
                    nodes.Add(node);
                CollectReferences(doc);
            }
            counts["sessionDocuments"] = sessions.Count;
            await TransferDocuments(false);
            var images = new ImageBlobStore(root);
            foreach (var id in imageIds)
            {
                var source = images.LocalPath(id) ?? throw new FileNotFoundException("Missing source image: " + id);
                if (AgentExportFiles.Digest(source) != id[..64])
                    throw new InvalidDataException("Image digest mismatch: " + id);
                Copy(source, Target("image-blobs/" + id[..2] + "/" + id));
            }
            counts["imageBlobs"] = imageIds.Count;
            var store = new ArtifactStore(Source("artifacts"));
            foreach (var (id, revision, session) in artifacts)
            {
                if (!identities.Contains(session))
                {
                    Dangling(
                        "artifactSessionId",
                        session,
                        "The artifact belongs to a Session outside the export."
                    );
                    continue;
                }
                var prefix = "artifacts/" + id + "/";
                var revisionPath = Source(prefix + revision + ".json");
                var record = await store.ReadAsync(id, revision, session, token);
                Copy(revisionPath, Target(prefix + revision + ".json"));
                foreach (var (name, resource) in record["resources"] as JsonObject ?? [])
                {
                    var file = prefix + "resources/" + SessionWait.Text(resource?["sha256"]);
                    var resourcePath = Source(file);
                    await store.ResourceAsync(id, revision, session, name, token);
                    Copy(resourcePath, Target(file));
                }
            }
            counts["artifactRevisions"] = artifacts.Count(a => identities.Contains(a.Session));
            var local = await AgentRulePolicy.ParseAsync(metadata["rules"] ?? new JsonArray());
            foreach (var rule in local.Value["rules"]!.AsArray())
                FindServers(rule);
            ClassifyStores();
            BeforeVerification?.Invoke(staging);
            TransferTables(true);
            await TransferDocuments(true);
            foreach (var (target, source) in copies)
            {
                token.ThrowIfCancellationRequested();
                if (AgentExportFiles.Digest(source) != AgentExportFiles.Digest(target))
                    throw new IOException(
                        "Export verification failed for " + Path.GetRelativePath(staging, target)
                    );
            }
            secrets?.ExportOwned(
                agent,
                new(secretDocument, () => InstanceKeys.Read(keyPath)),
                true,
                names
            );
            foreach (
                var (file, expected) in new[]
                {
                    ("agents.json", agentRows),
                    ("installation.json", installation),
                }
            )
                if (!JsonNode.DeepEquals(expected, JsonNode.Parse(File.ReadAllText(Target(file)))))
                    throw new IOException("Export verification failed for " + file);
            CommittedArchiveIdentity.ValidateStartupEvidence(staging);
            var report = new JsonObject
            {
                ["agent"] = agent,
                ["exportedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ["counts"] = counts,
                ["notCopied"] = omitted,
                ["danglingReferences"] = dangling,
                ["dependencies"] = new JsonObject
                {
                    ["modelKeys"] = ArrayOf(models),
                    ["nodes"] = ArrayOf(nodes),
                    ["channelTypes"] = ArrayOf(channels),
                    ["mcpServers"] = ArrayOf(mcp),
                    ["globalRuleCount"] = policy.Value["rules"]!
                        .AsArray()
                        .Count(rule => Names(rule?["match"]?["agent"], agent)),
                },
            };
            new AtomicJsonFile(staging, ".report", privateFile: true).WritePayload(report);
            await beforePublish((long)report["exportedAt"]!);
            File.Move(Path.Combine(staging, ".report"), reportPath, false);
            reportPublished = true;
            AgentExportFiles.Publish(staging, destination);
            return report;
        }
        catch
        {
            if (reportPublished)
                File.Delete(reportPath);
            throw;
        }
        finally
        {
            if (Directory.Exists(staging))
                Directory.Delete(staging, true);
        }
    }

    private Task WriteJson(string file, JsonNode value) =>
        File.WriteAllTextAsync(Target(file), value.ToJsonString(), token);

    private void Copy(string source, string target)
    {
        if (copies.TryGetValue(target, out var previous) && previous == source)
            return;
        token.ThrowIfCancellationRequested();
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        using var input = AgentExportFiles.OpenRegular(source);
        using var output = new FileStream(
            target,
            FileMode.CreateNew,
            FileAccess.Write,
            FileShare.None
        );
        input.CopyTo(output);
        copies.Add(target, source);
    }

    private void CopyFolder(DirectoryInfo current, string key)
    {
        var target = Path.Combine(staging, "agents", agent, key);
        Directory.CreateDirectory(target);
        if (current.LinkTarget != null)
            throw new IOException("Agent directory changed during export.");
        foreach (var item in current.EnumerateFileSystemInfos())
        {
            token.ThrowIfCancellationRequested();
            var relative = key.Length == 0 ? item.Name : key + "/" + item.Name;
            if (AgentExportFiles.FolderExclusion(item, agent, relative) is { } reason)
                Omit("agents/" + agent + "/" + relative, reason);
            else if (item is DirectoryInfo child)
                CopyFolder(child, relative);
            else
            {
                Copy(item.FullName, Path.Combine(target, item.Name));
                counts["agentFiles"] = ((long?)counts["agentFiles"] ?? 0) + 1;
            }
        }
    }

    private void CollectReferences(JsonNode? value)
    {
        if (value is JsonArray array)
            foreach (var item in array)
                CollectReferences(item);
        if (value is not JsonObject obj)
            return;
        // Audio clips live in the same content-addressed store as images.
        if (
            (obj["inlineDataRef"] ?? obj["audioRef"]) is JsonObject reference
            && SessionWait.Text(reference["blobId"]) is { } id
            && id.Length >= 68
            && id.Take(64).All(char.IsAsciiHexDigit)
            && id[64] == '.'
        )
            imageIds.Add(id);
        if (ArtifactStore.ValidReceipt(obj))
            artifacts.Add(
                ((string)obj["artifactId"]!, (long)obj["revision"]!, (string)obj["sessionId"]!)
            );
        foreach (var (_, child) in obj)
            CollectReferences(child);
    }

    private static bool Names(JsonNode? node, string name) =>
        node switch
        {
            JsonArray array => array.Any(item => Names(item, name)),
            JsonObject obj => obj.Any(pair => Names(pair.Value, name)),
            _ => SessionWait.Text(node) == name,
        };

    private void FindServers(JsonNode? node)
    {
        if (node is JsonObject obj)
            foreach (var (key, value) in obj)
            {
                if (key == "server" && value is JsonArray list)
                {
                    foreach (var item in list)
                        if (SessionWait.Text(item) is { } server)
                            mcp.Add(server);
                }
                else if (key is "server" or "mcp" && SessionWait.Text(value) is { } name)
                    mcp.Add(name);
                else
                    FindServers(value);
            }
        if (node is JsonArray arr)
            foreach (var item in arr)
                FindServers(item);
    }
}
