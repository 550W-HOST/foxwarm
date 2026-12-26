using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using static Foxwarm.AcpWire;

namespace Foxwarm.Sessions;

// A pending request is a live, private return channel. Neither the display code nor
// the administrator's request ID can redeem a credential on another connection.
internal sealed class AcpPairing(SessionManager sessions, ModelConfiguration configuration)
{
    private sealed record Request(string Device, string Code, string? Rotate, AccessIdentity? Original, CancellationToken Lifetime)
    {
        internal readonly TaskCompletionSource<JsonObject?> Decision = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal readonly TaskCompletionSource<bool> Installed = new(TaskCreationOptions.RunContinuationsAsynchronously);
    }

    private readonly Dictionary<string, Request> pending = new();
    private AccessConfiguration Access => configuration.Access;
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, Task<bool>> proposals = new();

    // A reconnect after a lost install result must not mistake a still-committing
    // credential for a rejected one and discard the only copy.
    internal Task AwaitInstallAsync(HttpContext context)
    {
        var header = context.Request.Headers.Authorization.ToString();
        return header.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
            && proposals.TryGetValue(header[7..], out var result)
            ? result.WaitAsync(context.RequestAborted) : Task.CompletedTask;
    }

    internal async Task AcceptAsync(HttpContext context, CancellationToken stopping)
    {
        var headers = context.Request.Headers;
        if (!Access.AcpRuntimeAvailable || headers.ContainsKey("Origin") || context.Request.QueryString.HasValue
            || !context.WebSockets.IsWebSocketRequest || !context.WebSockets.WebSocketRequestedProtocols.Contains(Protocol))
        {
            context.Response.StatusCode = 400;
            return;
        }
        var bearer = headers.Authorization.ToString();
        var previous = Access.Snapshot.FirstOrDefault(pair => pair.Value.Acp is not null
            && bearer.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
            && AccessConfiguration.Equal(bearer[7..], pair.Value.Token));
        if (headers.ContainsKey("Authorization") && previous.Value is null)
        {
            context.Response.StatusCode = 401;
            return;
        }
        using var socket = await context.WebSockets.AcceptWebSocketAsync(Protocol);
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(context.RequestAborted, stopping);
        var token = lifetime.Token;
        var id = Guid.NewGuid().ToString("N");
        Request? request = null;
        string? proposal = null;
        try
        {
            lifetime.CancelAfter(TimeSpan.FromSeconds(10));
            if (await ReadAsync(socket, token, 1024) is not { } frame)
                return;
            var device = Required(frame, "device");
            if (!AccessConfiguration.ValidDevice(device))
                return;
            lifetime.CancelAfter(TimeSpan.FromMinutes(5));
            lock (pending)
            {
                if (pending.Values.Count(item => (item.Rotate is null) == (previous.Value is null)) >= 32)
                    return;
                string code;
                do code = RandomNumberGenerator.GetInt32(1000000).ToString("D6");
                while (pending.Values.Any(item => item.Code == code));
                pending.Add(id, request = new(device, code, previous.Key, previous.Value, token));
            }
            await WriteAsync(socket, new JsonObject { ["code"] = request.Code }, token);
            var disconnected = ReadAsync(socket, token, 1024);
            if (await Task.WhenAny(disconnected, request.Decision.Task) == disconnected)
            {
                await disconnected;
                return;
            }
            var changes = await request.Decision.Task;
            if (changes is null)
            {
                await WriteAsync(socket, new JsonObject { ["declined"] = true }, token);
                return;
            }
            // Only the socket that received this proposal can acknowledge it. Do not hold
            // the configuration mutation lane while waiting for a device to save it.
            proposal = Required(changes, "token");
            proposals[proposal] = request.Installed.Task;
            var receipt = Guid.NewGuid().ToString("N");
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(15));
            await WriteAsync(socket, new JsonObject { ["credential"] = Text(changes["token"]), ["receipt"] = receipt }, timeout.Token);
            if (Text((await disconnected.WaitAsync(timeout.Token))?["saved"]) != receipt)
                return;
            await EditAsync(request.Rotate ?? "editor-" + id[..12], request.Original, changes, request.Lifetime);
            request.Installed.TrySetResult(true);
            await WriteAsync(socket, new JsonObject { ["installed"] = true }, token);
            await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, token);
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException or JsonException or InvalidDataException or InvalidOperationException or IOException) { }
        finally
        {
            request?.Installed.TrySetResult(false);
            if (proposal is not null)
                proposals.TryRemove(proposal, out _);
            lock (pending) pending.Remove(id);
            lifetime.Cancel();
        }
    }

    private string[] Agents() => sessions.Agents().Where(id => !sessions.AgentCatalog.FrozenForTransfer(id)).ToArray();

    internal async Task<IResult> ManageAsync(HttpContext context)
    {
        if (context.Features.Get<BrowserPrincipal>()?.Administrator != true)
            return Results.StatusCode(403);
        context.Response.Headers.CacheControl = "no-store";
        if (!Access.AcpRuntimeAvailable)
            return Results.NotFound();
        if (context.Request.Method == "GET")
        {
            var waiting = new JsonArray();
            lock (pending)
                foreach (var (id, item) in pending)
                    waiting.Add(new JsonObject { ["id"] = id, ["device"] = item.Device, ["code"] = item.Code, ["rotate"] = item.Rotate });
            var editors = new JsonArray();
            foreach (var (id, identity) in Access.Snapshot.OrderBy(x => x.Key))
                if (identity.Acp is { } grant)
                    editors.Add(new JsonObject
                    {
                        ["id"] = id, ["device"] = grant.Device ?? id, ["grantId"] = grant.GrantId,
                        ["agents"] = JsonData.WebNode(grant.Agents.Order().ToArray()),
                        ["usage"] = grant.Usage, ["modelSelection"] = grant.ModelSelection,
                    });
            return Results.Json(new JsonObject { ["pending"] = waiting, ["editors"] = editors, ["agents"] = JsonData.WebNode(Agents()) });
        }
        Request? request = null;
        try
        {
            var body = await context.Request.ReadFromJsonAsync<JsonObject>() ?? throw new InvalidDataException();
            var action = Required(body, "action");
            var id = Required(body, "id");
            if (action == "revoke")
            {
                if (!Access.Snapshot.TryGetValue(id, out var original) || original.Acp?.GrantId != Required(body, "grantId"))
                    return Results.Conflict();
                await EditAsync(id, original, null, context.RequestAborted);
            }
            else if (action is "approve" or "reject")
            {
                lock (pending)
                    if (!pending.Remove(id, out request))
                        return Results.Conflict();
                if (action == "approve")
                {
                    var credential = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
                    var changes = new JsonObject { ["token"] = credential };
                    if (request.Rotate is null)
                    {
                        var available = Agents();
                        if (body["agents"] is not JsonArray { Count: > 0 } agents || agents.Any(a => !available.Contains(Text(a))))
                            return Results.BadRequest();
                        changes["surfaces"] = new JsonObject
                        {
                            ["acp"] = new JsonObject
                            {
                                ["grantId"] = Guid.NewGuid().ToString("N"), ["device"] = request.Device,
                                ["agents"] = agents.DeepClone(), ["usage"] = body["usage"]?.DeepClone() ?? false,
                                ["modelSelection"] = body["modelSelection"]?.DeepClone() ?? false,
                            },
                        };
                    }
                    request.Decision.TrySetResult(changes);
                    if (!await request.Installed.Task)
                        return Results.Conflict();
                }
            }
            else return Results.BadRequest();
            return Results.Json(new JsonObject());
        }
        catch (Exception e) when (e is InvalidDataException or InvalidOperationException or JsonException or OperationCanceledException)
        {
            return Results.Conflict();
        }
        finally { request?.Decision.TrySetResult(null); }
    }

    private Task EditAsync(string id, AccessIdentity? original, JsonObject? changes, CancellationToken token) =>
        configuration.InstallAsync("config", _ =>
        {
            token.ThrowIfCancellationRequested();
            var raw = configuration.ReadCurrentAppRaw();
            var app = ConfigurationYaml.Parse(raw, "app config");
            var saved = AccessConfiguration.Normalize(app["access"], app.ContainsKey("access"));
            bool Matches(AccessIdentity? value) => original is null ? value is null : AccessConfiguration.SameAcp(original, value);
            if (!Matches(saved.GetValueOrDefault(id)) || !Matches(Access.Snapshot.GetValueOrDefault(id)))
                throw new InvalidOperationException();
            var next = new ChannelDocument(raw).EditIdentity(id, changes);
            return Task.FromResult(Encoding.UTF8.GetBytes(next));
        }, token: token, acceptCommittedApp: true);
}
