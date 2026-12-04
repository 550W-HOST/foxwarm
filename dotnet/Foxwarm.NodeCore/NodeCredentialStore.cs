using System.Text.Json.Nodes;

namespace Foxwarm.CliNode;

// An approved per-Node credential. BaseUrl and PairedAt are optional facts a host may keep
// beside the identity; the client itself uses only NodeId and AuthToken.
internal sealed record NodeCredential(string NodeId, string AuthToken)
{
    internal long? PairedAt { get; init; }
    internal string? BaseUrl { get; init; }
}

// Where the client loads and persists its approved credential. Load runs before every
// connection attempt, Save after pairing approval and after the first successful
// registration of explicitly supplied credentials, Delete when a pairing-token client falls
// back to pairing after its credential was rejected.
internal interface INodeCredentialStore
{
    Task<NodeCredential?> Load();
    Task Save(NodeCredential credential);
    Task Delete();
}

// The CLI's JSON credential file: {nodeId, authToken, pairedAt}, owner-only on Unix. Reads
// accept any object with nonempty nodeId and authToken; baseUrl is read and written only
// when present, so files written by the CLI are unchanged.
internal sealed class NodeCredentialFile(string path) : INodeCredentialStore
{
    internal string Path { get; } = path;

    public async Task<NodeCredential?> Load()
    {
        if (!File.Exists(Path))
            return null;
        var stored = JsonNode.Parse(await File.ReadAllTextAsync(Path)) as JsonObject;
        if (
            stored is null
            || NodeFileTools.Text(stored["nodeId"]) is not { Length: > 0 } id
            || NodeFileTools.Text(stored["authToken"]) is not { Length: > 0 } token
        )
            return null;
        return new NodeCredential(id, token)
        {
            PairedAt =
                stored["pairedAt"] is JsonValue paired && paired.TryGetValue<long>(out var at)
                    ? at
                    : null,
            BaseUrl = NodeFileTools.Text(stored["baseUrl"]) is { Length: > 0 } url ? url : null,
        };
    }

    public async Task Save(NodeCredential credential)
    {
        var path = System.IO.Path.GetFullPath(Path);
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
        var content = new JsonObject
        {
            ["nodeId"] = credential.NodeId,
            ["authToken"] = credential.AuthToken,
            ["pairedAt"] = credential.PairedAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };
        if (credential.BaseUrl is not null)
            content["baseUrl"] = credential.BaseUrl;
        var fileOptions = new FileStreamOptions { Mode = FileMode.Create, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows())
            fileOptions.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        await using (var stream = new FileStream(path, fileOptions))
            await stream.WriteAsync(
                System.Text.Encoding.UTF8.GetBytes(content.ToJsonText(indented: true))
            );
        if (!OperatingSystem.IsWindows())
            File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
    }

    public Task Delete()
    {
        File.Delete(Path);
        return Task.CompletedTask;
    }
}
