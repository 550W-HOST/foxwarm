using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

// One authenticated bridge. The socket reader handles replies and cancellation even while
// a setup, an approval or a foreground turn is pending. Only the writer touches SendAsync.
internal sealed partial class AcpEditorConnection(
    SessionManager sessions,
    AccessConfiguration access,
    string identity,
    AccessIdentity original,
    WebSocket socket,
    CancellationTokenSource lifetime
)
{
    private readonly record struct Delivery(JsonObject Frame, Func<bool>? Allowed);
    private readonly Channel<Delivery> output = Channel.CreateBounded<Delivery>(256);
    private readonly ConcurrentDictionary<string, AcpAttachment> attached = new();
    private readonly ConcurrentDictionary<string, WorkspaceCall> pending = new();
    private readonly ConcurrentDictionary<string, Action<JsonObject>> interactions = new();
    private readonly SemaphoreSlim setup = new(1);
    private readonly AcpSurface grant = original.Acp!;
    private readonly CancellationToken token = lifetime.Token;
    private int invalidating;

    internal string Identity => identity;
    internal AcpSurface Grant => grant;
    internal SessionManager Sessions => sessions;
    internal CancellationToken Token => token;

    internal static async Task AcceptAsync(HttpContext context, SessionManager sessions, AccessConfiguration access, CancellationToken stopping)
    {
        var headers = context.Request.Headers;
        if (!access.AcpRuntimeAvailable || headers.ContainsKey("Origin") || context.Request.QueryString.HasValue
            || !context.WebSockets.IsWebSocketRequest || !context.WebSockets.WebSocketRequestedProtocols.Contains(Protocol))
        {
            context.Response.StatusCode = 400;
            return;
        }
        var bearer = headers.Authorization.ToString();
        var match = access.Snapshot.FirstOrDefault(item => item.Value.Acp is not null
            && bearer.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
            && AccessConfiguration.Equal(bearer[7..], item.Value.Token));
        if (match.Value is null)
        {
            context.Response.StatusCode = 401;
            return;
        }
        using var socket = await context.WebSockets.AcceptWebSocketAsync(Protocol);
        using var stop = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, stopping);
        await new AcpEditorConnection(sessions, access, match.Key, match.Value, socket, stop).RunAsync();
    }

    private bool Current => !token.IsCancellationRequested
        && access.Snapshot.TryGetValue(identity, out var current) && AccessConfiguration.SameAcp(original, current);

    internal bool AllowsAttached(string agent) => Current && grant.Agents.Contains(agent)
        && !sessions.AgentCatalog.FrozenForTransfer(agent);

    private bool Allows(string agent) => AllowsAttached(agent) && sessions.AgentCatalog.Exists(agent);

    private Task AccessChanged(AccessChange change)
    {
        if (!Current)
            Stop();
        return Task.CompletedTask;
    }

    private void Recheck()
    {
        if (Interlocked.Exchange(ref invalidating, 1) == 0)
            _ = Task.Run(() =>
            {
                Interlocked.Exchange(ref invalidating, 0);
                foreach (var project in attached.Values)
                    if (!project.Current() || !sessions.AgentCatalog.Exists(project.Agent))
                    {
                        // Its outstanding RPCs can no longer be answered from this owner.
                        // Break the stream so the editor reloads instead of waiting indefinitely.
                        if (project.HasPendingRequest)
                            Stop();
                        Detach(project);
                    }
            });
    }

    internal void Stop()
    {
        if (!token.IsCancellationRequested)
            _ = lifetime.CancelAsync();
    }

    private async Task RunAsync()
    {
        access.Changed += AccessChanged;
        sessions.TopologyChanged += Recheck;
        var writer = WriteFramesAsync();
        try
        {
            while (Current && await ReadAsync(socket, token) is { } frame && Current)
            {
                switch (Required(frame, "kind"))
                {
                    case "started" or "receipt":
                        Receipt(frame);
                        break;
                    case "editor":
                        Dispatch(frame);
                        break;
                    default:
                        throw new InvalidDataException();
                }
            }
        }
        catch (Exception) when (socket.State != WebSocketState.Open || token.IsCancellationRequested) { }
        catch (Exception error) when (error is InvalidDataException or InvalidOperationException or System.Text.Json.JsonException or WebSocketException) { }
        finally
        {
            access.Changed -= AccessChanged;
            sessions.TopologyChanged -= Recheck;
            await lifetime.CancelAsync();
            socket.Abort();
            foreach (var project in attached.Values)
                Detach(project);
            await writer;
        }
    }

    private async Task WriteFramesAsync()
    {
        try
        {
            await foreach (var item in output.Reader.ReadAllAsync(token))
            {
                if (!Current)
                    return;
                if (item.Allowed?.Invoke() != false)
                    await WriteAsync(socket, item.Frame, token);
            }
        }
        catch (Exception) { Stop(); }
    }

    internal ValueTask SendAsync(JsonObject rpc, Func<bool>? allowed = null) =>
        output.Writer.WriteAsync(new(new JsonObject { ["kind"] = "rpc", ["rpc"] = rpc }, allowed), token);

    private void Post(JsonObject frame, Func<bool>? allowed = null)
    {
        if (!output.Writer.TryWrite(new(frame, allowed)))
            Stop();
    }

    private void Answer(JsonObject rpc, Func<bool>? allowed = null) =>
        Post(new JsonObject { ["kind"] = "rpc", ["rpc"] = rpc }, allowed);

    internal void Register(string id, Action<JsonObject> reply) => interactions[id] = reply;
    internal bool Forget(string id) => interactions.TryRemove(id, out _);

    internal void Detach(AcpAttachment project)
    {
        if (attached.TryRemove(new(project.Binding.PublicId, project)))
        {
            project.Dispose();
            if (Current)
                ReleaseProject(project.Key);
        }
    }

    private void ReleaseProject(string key) => Post(new JsonObject { ["kind"] = "detach", ["project"] = key });

    private void Dispatch(JsonObject frame)
    {
        if (frame["rpc"] is not JsonObject rpc)
            throw new InvalidDataException();
        var method = Text(rpc["method"]);
        var id = rpc["id"];
        if (method is null)
        {
            if (Text(id) is { } key && interactions.TryRemove(key, out var reply))
                reply(rpc);
            return;
        }
        var agent = Required(frame, "agent");
        var args = rpc["params"] as JsonObject ?? new JsonObject();
        var publicId = Text(args["sessionId"]) ?? "";
        if (method == "session/cancel")
        {
            if (attached.TryGetValue(publicId, out var target) && target.Agent == agent && target.Current())
                target.Cancel();
            return;
        }
        if (id is null)
            return;
        // One long-lived socket can carry many independent requests. Keep cancellation,
        // interaction replies and workspace receipts flowing even at the tenant limit.
        if (sessions.Admission is { } admission && !admission.Requests.TryTake(out _))
        {
            if (method is "session/new" or "session/load" && Text(frame["project"]) is { } key)
                ReleaseProject(key);
            Answer(Error(id, -32003, "Too many requests. Try again in a moment."));
            return;
        }
        try
        {
            if (!Allows(agent))
                throw new KeyNotFoundException();
            switch (method)
            {
                case "session/list":
                    List(id, agent, args);
                    return;
                case "session/load" or "session/new":
                    _ = SetupAsync(id, agent, args, method == "session/load", frame);
                    return;
                case "session/set_config_option" or "session/prompt":
                    if (!attached.TryGetValue(publicId, out var project) || project.Agent != agent || !project.Current())
                        throw new KeyNotFoundException();
                    if (method == "session/set_config_option")
                        _ = project.SetOptionAsync(id, args);
                    else
                        project.Prompt(id, args);
                    return;
                default:
                    Answer(Error(id, -32601, "Method not found."));
                    return;
            }
        }
        catch (KeyNotFoundException)
        {
            if (Text(frame["project"]) is { } key)
                ReleaseProject(key);
            Answer(NotFound(id));
        }
        catch (Exception) { Answer(Error(id, -32602, "Invalid ACP request.")); }
    }

    internal static JsonObject NotFound(JsonNode id) => Error(id, -32002, "Session unavailable. Reload the Agent or open WebUI.");

    private void List(JsonNode id, string agent, JsonObject args)
    {
        var rows = sessions.Catalog.AcpRows(agent, grant.GrantId, Text(args["cwd"]), null, Text(args["cursor"]));
        var items = new JsonArray();
        var listed = new List<(string Id, AcpBinding Binding)>();
        var result = new JsonObject { ["sessions"] = items };
        foreach (var row in rows.Take(50))
        {
            if (AcpBinding.Read(row) is not { } binding)
                continue;
            var sessionId = Required(row, "id");
            var item = new JsonObject { ["sessionId"] = binding.PublicId, ["cwd"] = binding.Cwd };
            if (sessions.AcpProjects.TryGetValue(binding.NodeId, out var project) && project.Current() && project.Directories.Count > 0)
                item["additionalDirectories"] = project.Directories.DeepClone();
            if (Text(row["displayName"]) is { } title)
                item["title"] = sessions.RedactActivity(title, sessionId);
            if (SessionWait.Number(row["meta"]?["lastMessageTime"]) is > 0 and var stamp)
                item["updatedAt"] = DateTimeOffset.FromUnixTimeMilliseconds((long)stamp).ToString("O");
            listed.Add((sessionId, binding));
            items.Add(item);
        }
        if (rows.Length > 50)
            result["nextCursor"] = AcpBinding.Read(rows[49])?.PublicId;
        Answer(Reply(id, result), () =>
        {
            if (Allows(agent) && listed.All(item => AcpBinding.Read(sessions.Catalog.Get(item.Id)) == item.Binding))
                return true;
            Stop();
            return false;
        });
    }

    private async Task SetupAsync(JsonNode id, string agent, JsonObject args, bool load, JsonObject frame)
    {
        var key = Required(frame, "project");
        AcpAttachment? project = null;
        SessionManager.OwnerUse? lease = null;
        var installed = false;
        var entered = false;
        var error = NotFound(id);
        void Check()
        {
            if (!Allows(agent))
                throw new KeyNotFoundException();
        }
        try
        {
            await setup.WaitAsync(token);
            entered = true;
            Check();
            var cwd = Required(args, "cwd");
            var directories = args["additionalDirectories"] as JsonArray ?? [];
            if (cwd.Length > 4096 || directories.Count > 128 || directories.Any(x => Text(x) is not { Length: > 0 and <= 4096 }))
                throw new InvalidDataException();
            AcpBinding binding;
            if (load)
            {
                var publicId = Required(args, "sessionId");
                var row = sessions.Catalog.AcpRows(agent, grant.GrantId, cwd, publicId, null).Single();
                binding = AcpBinding.Read(row) ?? throw new KeyNotFoundException();
                var exact = Required(row, "id");
                lease = await sessions.UseRequiredAsync(exact, token);
                if (lease.Owner.Id != exact || lease.Owner.Agent != agent || AcpBinding.Read(lease.Owner.Entry.Snapshot().AuthorityEnvelope) != binding)
                    throw new KeyNotFoundException();
                if (attached.TryGetValue(publicId, out var old))
                {
                    if (!old.BeginReload())
                    {
                        error = Error(id, -32003, AcpAttachment.Busy);
                        return;
                    }
                    Detach(old);
                }
            }
            else
                binding = AcpBinding.Create(grant.GrantId, cwd);
            if (sessions.AcpProjects.ContainsKey(binding.NodeId))
            {
                error = Error(id, -32003, "This Session is open in another editor. Disconnect it first.");
                return;
            }
            var capabilities = await PrepareAsync(key);
            Check();
            if (lease is null)
            {
                var created = await sessions.CreateNamedAsync(agent, null, null, null,
                    initialNode: binding.NodeId, acpBinding: binding, beforeCreation: Check);
                lease = sessions.TryUseOwner(created) ?? throw new KeyNotFoundException();
            }
            project = new(this, lease, binding, key, capabilities, frame["live"]?.GetValue<bool>() == true,
                frame["notices"]?.GetValue<bool>() == true, frame["compaction"]?.GetValue<bool>() == true,
                frame["form"]?.GetValue<bool>() == true, directories);
            lease = null;
            if (!sessions.AcpProjects.TryAdd(binding.NodeId, project) || !attached.TryAdd(binding.PublicId, project))
            {
                error = Error(id, -32003, "This Session is already open. Disconnect it first.");
                return;
            }
            await project.StartAsync(id, load);
            installed = true;
        }
        catch (Limits.TenantLimitException limit) { error = Error(id, -32003, limit.Message); }
        catch (InvalidDataException) { error = Error(id, -32004, "Incomplete Session replay or unavailable editor workspace. Reload the Agent."); }
        catch (Exception) { }
        finally
        {
            if (!installed)
            {
                lease?.Dispose();
                if (project is not null)
                {
                    attached.TryRemove(new(project.Binding.PublicId, project));
                    project.Dispose();
                }
                if (Current)
                {
                    ReleaseProject(key);
                    Answer(error);
                }
            }
            if (entered)
                setup.Release();
        }
    }
}

internal sealed partial class SessionManager
{
    internal ConcurrentDictionary<string, AcpAttachment> AcpProjects { get; } = new();
}
