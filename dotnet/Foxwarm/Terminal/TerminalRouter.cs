using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using Foxwarm.Code;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using TerminalClient = Foxwarm.Terminal.TerminalRegistry.TerminalRecord.TerminalClient;

namespace Foxwarm.Terminal;

// A browser stream sink, not a remote operating-system or process abstraction.
internal interface ITerminalStreamTarget
{
    Task InputAsync(string text);
    Task ResizeAsync(int cols, int rows);
    Task CloseAsync(string reason);
    void Detach(TerminalClient client);
    void ResolveControl(
        TerminalClient client,
        string requestId,
        bool ok,
        string? message,
        string? error
    );
}

internal sealed partial class TerminalRouter : IAsyncDisposable
{
    // Null without Main-local terminals (RuntimeCapabilities.MainTerminals): only Node terminals
    // are routed, and master is refused like any unavailable Node, never served elsewhere.
    private readonly TerminalRegistry? local;
    private readonly NodeProviderRegistry nodes;
    private readonly ConcurrentDictionary<string, RemoteTerminal> remote = new(
        StringComparer.Ordinal
    );
    private readonly CancellationTokenSource stopping = new();
    private readonly CancellationToken lifetime;

    internal TerminalOwners Owners { get; }

    internal TerminalRouter(TerminalRegistry? local, NodeProviderRegistry nodes, Storage.IStateDocuments documents)
    {
        Owners = new(documents.Open(Storage.StateDocumentName.TerminalOwners));
        if (local is not null) local.Removed += Owners.Forget;
        this.local = local;
        this.nodes = nodes;
        lifetime = stopping.Token;
        nodes.ServiceReceived += OnEvent;
        nodes.ServicesDisconnected += OnDisconnect;
    }

    // Without master the routes exist for the Nodes' terminals whatever this host supports.
    internal bool Supported =>
        local is null
        || TerminalRegistry.IsSupported
        || nodes.ServiceNodes("vscode-pty").Length > 0;

    internal async Task<JsonObject> CreateAsync(
        string nodeId,
        string cwd,
        int cols,
        int rows,
        CancellationToken token
    )
    {
        if (nodeId == "master")
            return local is null
                ? throw new CodeServiceException(
                    "UnsupportedNode",
                    RuntimeCapabilities.MasterUnavailable().Message
                )
                : (await local.CreateAsync(cwd, cols, rows, token)).Describe();
        var target = await nodes.ServiceAsync(nodeId, "vscode-pty", 1, token);
        var result = await nodes.RequestServiceAsync(
            target,
            "create",
            new()
            {
                ["cwd"] = cwd,
                ["cols"] = cols,
                ["rows"] = rows,
            },
            token
        );
        return Register(target, result["terminal"]).Describe();
    }

    private RemoteTerminal Register(NodeServiceTarget target, JsonNode? value)
    {
        var descriptor = DescribeRemote(target.NodeId, value, out var remoteId);
        var id = descriptor["id"]!.GetValue<string>();
        if (local?.TryGet(id, out _) == true)
            throw new CodeServiceException(
                "NodeServiceError",
                "Remote terminal identity conflicts with a local terminal.",
                502
            );
        var record = remote.GetOrAdd(
            id,
            _ => new RemoteTerminal(this, target, descriptor, remoteId)
        );
        record.Refresh(target, descriptor);
        return record;
    }

    private const string ProviderTerminalPrefix = "pn.";

    // Resident Nodes keep their own (unique) terminal IDs. A Provider's IDs are only unique inside
    // that Node, so the browser-visible identity is derived from both and is deterministic across
    // reconnects and Main restarts. The Node only ever sees its own ID.
    internal static string PublicId(string nodeId, string remoteId) =>
        nodeId.Contains('/')
            ? ProviderTerminalPrefix + Base64Url(nodeId) + "." + Base64Url(remoteId)
            : remoteId;

    private static string Base64Url(string value) =>
        Convert
            .ToBase64String(System.Text.Encoding.UTF8.GetBytes(value))
            .TrimEnd('=')
            .Replace('+', '-')
            .Replace('/', '_');

    private static JsonObject DescribeRemote(string nodeId, JsonNode? value, out string remoteId)
    {
        if (
            value is not JsonObject data
            || SessionWait.Text(data["id"]) is not { Length: > 0 and <= 256 } id
            || (
                !nodeId.Contains('/')
                && id.StartsWith(ProviderTerminalPrefix, StringComparison.Ordinal)
            )
        )
            throw new CodeServiceException(
                "NodeServiceError",
                "Invalid remote terminal descriptor.",
                502
            );
        remoteId = id;
        var result = new JsonObject { ["id"] = PublicId(nodeId, id), ["nodeId"] = nodeId };
        foreach (var key in new[] { "shell", "cwd" })
            result[key] = SessionWait.Text(data[key]) ?? (key == "cwd" ? "/" : "");
        foreach (var key in new[] { "cols", "rows", "createdAt", "pid" })
        {
            var number = SessionWait.Number(data[key]);
            if (number is null || !double.IsFinite(number.Value))
                throw new CodeServiceException(
                    "NodeServiceError",
                    "Invalid remote terminal metadata.",
                    502
                );
            result[key] = data[key]!.DeepClone();
        }
        return result;
    }

    // How long a list waits for a Node. A connected Node answers within a round trip; one that lost
    // power or its network stays connected until keep-alive ends the connection, about 40 seconds.
    private static readonly TimeSpan ListPatience = TimeSpan.FromSeconds(2);

    // A Node's answer to one list, or why it gave none.
    private sealed record NodeListing(List<JsonObject> Rows, CodeServiceException? Failure);

    internal async Task<IReadOnlyList<JsonObject>> ListAsync(CancellationToken token, string? node = null)
    {
        var answers = await Task.WhenAll(LiveNodes(node).Select(id => ListPromptlyAsync(id, token)));
        // A terminal may have closed while another Node was awaited, which also released its owner:
        // its row would pass for an administrator's. Read local terminals now, and drop such rows.
        var result = node is null or "master" ? local?.List().ToList() ?? [] : new List<JsonObject>();
        result.AddRange(answers.SelectMany(rows => rows).Where(row => remote.ContainsKey(row["id"]!.GetValue<string>())));
        return result.OrderByDescending(item => SessionWait.Number(item["createdAt"])).ToArray();
    }

    // Listing never starts a Provider channel: only resident Nodes and Provider Nodes whose
    // channel is already live are asked. Opening Code or a terminal on a Provider Node starts it.
    private IEnumerable<string> LiveNodes(string? node) =>
        nodes.LiveServiceNodes("vscode-pty").Where(id => node is null || id == node);

    // A Node that hasn't answered in time keeps the terminals last known on its current connection:
    // silence doesn't mean they ended. A Node that is offline or fails the request lists none.
    private async Task<IReadOnlyList<JsonObject>> ListPromptlyAsync(string nodeId, CancellationToken token)
    {
        try
        {
            return (await ListNodeAsync(nodeId).WaitAsync(ListPatience, token)).Rows;
        }
        catch (TimeoutException)
        {
            return KnownOn(nodeId);
        }
    }

    private JsonObject[] KnownOn(string nodeId)
    {
        try
        {
            var connection = nodes.LiveServiceTarget(nodeId, "vscode-pty", 1).ConnectionId;
            return remote.Values.Where(record => record.IsOn(nodeId, connection)).Select(record => record.Describe()).ToArray();
        }
        catch (CodeServiceException)
        {
            return [];
        }
    }

    // Runs to the service deadline whether or not its caller still waits. A late answer still
    // registers the Node's terminals, and cancelling a send would abort the Node's connection.
    private async Task<NodeListing> ListNodeAsync(string nodeId)
    {
        var rows = new List<JsonObject>();
        try
        {
            var target = nodes.LiveServiceTarget(nodeId, "vscode-pty", 1);
            var missing = Owners.KnownIds(nodeId);
            var response = await nodes.RequestServiceAsync(target, "list", new(), lifetime);
            if (response["terminals"] is not JsonArray values)
                throw new CodeServiceException(
                    "NodeServiceError",
                    "Invalid terminal list.",
                    502
                );
            foreach (var value in values)
            {
                var record = Register(target, value);
                missing.Remove(record.Id);
                rows.Add(record.Describe());
            }
            Owners.ForgetMissing(missing);
            return new(rows, null);
        }
        catch (CodeServiceException error)
        {
            // Other Nodes and local terminals remain listable; no offline proxy is returned as a live process.
            return new(rows, error);
        }
    }

    // An unknown ID is asked of every live Node, until one has it. When none has it but a Node gave
    // no answer, the terminal may be running there, so the lookup fails instead of finding nothing.
    private async Task<RemoteTerminal?> FindAsync(string id, CancellationToken token, string? node)
    {
        if (!remote.TryGetValue(id, out var record))
        {
            CodeServiceException? unanswered = null;
            await foreach (var listing in Task.WhenEach(LiveNodes(node).Select(ListNodeAsync)).WithCancellation(token))
            {
                if ((await listing).Failure is { Code: "NodeTimeout" or "NodeUnavailable" } failure)
                    unanswered = failure;
                if (remote.TryGetValue(id, out record))
                    break;
            }
            if (record is null && unanswered is not null)
                throw unanswered;
        }
        return node is null || record?.NodeId == node ? record : null;
    }

    internal async Task<JsonObject?> GetAsync(string id, CancellationToken token, string? node = null)
    {
        if (node is null or "master" && local is not null && local.TryGet(id, out var localRecord))
            return localRecord!.Describe();
        var record = await FindAsync(id, token, node);
        if (record is null)
            return null;
        var target = await nodes.ServiceAsync(record.NodeId, "vscode-pty", 1, token);
        var result = await nodes.RequestServiceAsync(
            target,
            "get",
            new() { ["terminalId"] = record.RemoteId },
            token
        );
        if (result["terminal"] is null)
        {
            await ForgetAsync(record, "Remote terminal is no longer available.");
            return null;
        }
        return Register(target, result["terminal"]).Describe();
    }

    internal async Task AttachAsync(
        string id,
        WebSocket socket,
        CancellationToken token,
        bool codeControl,
        string? node = null
    )
    {
        if (node is null or "master" && local is not null && local.TryGet(id, out var record))
        {
            await using var client = await record!.AttachAsync(socket, token, codeControl);
            return;
        }
        var remoteRecord =
            await FindAsync(id, token, node)
            ?? throw new CodeServiceException("FileNotFound", "Terminal not found.");
        await remoteRecord.AttachAsync(socket, token, codeControl);
    }

    internal async Task CloseAsync(string id, string reason, CancellationToken token, string? node = null)
    {
        if (node is null or "master" && local is not null && local.TryGet(id, out _))
        {
            await local.CloseAsync(id, reason);
            return;
        }
        var record = await FindAsync(id, token, node);
        if (record is null)
            return;
        var target = await nodes.ServiceAsync(record.NodeId, "vscode-pty", 1, token);
        await nodes.RequestServiceAsync(
            target,
            "close",
            new() { ["terminalId"] = record.RemoteId, ["reason"] = reason },
            token
        );
        await ForgetAsync(record, null);
    }

    private async Task ForgetAsync(RemoteTerminal record, string? error)
    {
        remote.TryRemove(new KeyValuePair<string, RemoteTerminal>(record.Id, record));
        await record.DisconnectAsync(error);
        Owners.Forget(record.Id);
    }

    private void OnEvent(NodeServiceEvent value)
    {
        if (
            value.Target.Service != "vscode-pty"
            || SessionWait.Text(value.Event["terminalId"]) is not string id
            || !remote.TryGetValue(PublicId(value.Target.NodeId, id), out var record)
        )
            return;
        record.Receive(value);
    }

    private void OnDisconnect(Guid connection, string reason)
    {
        foreach (var record in remote.Values)
            record.ConnectionLost(connection, reason);
    }

    public async ValueTask DisposeAsync()
    {
        if (local is not null) local.Removed -= Owners.Forget;
        nodes.ServiceReceived -= OnEvent;
        nodes.ServicesDisconnected -= OnDisconnect;
        stopping.Cancel();
        foreach (var record in remote.Values)
            await record.ShutdownAsync();
        remote.Clear();
        stopping.Dispose();
    }
}
