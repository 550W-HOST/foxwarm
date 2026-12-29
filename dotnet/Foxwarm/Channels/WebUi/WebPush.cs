using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm.Channels.WebUi;

/// <summary>Browser devices for one installation or the serving tenant generation.</summary>
internal sealed partial class WebPush(
    WebPushStore store,
    WebPushSender sender,
    string instanceKey,
    IHttpAuthentication? authentication,
    CancellationToken stopping)
{
    private static long Now => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private static string? Text(JsonNode? node) => SessionWait.Text(node);
    private static string Stamp(string token) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(token)));

    internal void Register(WebApplication app, WebUiAccess access)
    {
        Connect(access);
        app.Lifetime.ApplicationStopping.Register(() => access.Manager.Alert -= Enqueue);
        app.Lifetime.ApplicationStopped.Register(sender.Dispose);
        app.MapPost("/api/push/{operation}", HandleAsync);
    }

    internal async Task<IResult> HandleAsync(string operation, HttpRequest request)
    {
        var context = request.HttpContext;
        context.Response.Headers.CacheControl = "no-store";
        var principal = context.Features.GetRequiredFeature<BrowserPrincipal>();
        if (principal.Viewer is not { } viewer) return Results.StatusCode(403);
        if (!request.HasJsonContentType() || request.ContentLength is > 65536) return Results.BadRequest();
        var size = context.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>();
        if (size is { IsReadOnly: false }) size.MaxRequestBodySize = 65536;
        JsonObject body;
        try
        {
            if (await JsonNode.ParseAsync(request.Body, cancellationToken: request.HttpContext.RequestAborted) is not JsonObject json)
                return Results.BadRequest();
            body = json;
        }
        catch (JsonException) { return Results.BadRequest(); }
        var proof = principal.Kind switch
        {
            "instance" => Stamp(instanceKey),
            "identity" when WebUiAccess.Request(request) is { Current: true } scoped => Stamp(scoped.Token),
            "account" when authentication?.LoginDigest(context) is { } digest => Convert.ToHexString(digest),
            _ => null,
        };
        if (proof is null) return Results.StatusCode(403);
        try
        {
            if (operation == "reset")
            {
                if (!principal.Administrator) return Results.StatusCode(403);
                return store.ResetUnreadable() ? Results.NoContent() : Results.Conflict();
            }
            return await OperateAsync(operation, viewer, proof, body, request);
        }
        catch (WebPushStore.UnreadableException) when (principal.Administrator)
        {
            return Error(503, "unreadable");
        }
        catch (Exception) when (!context.RequestAborted.IsCancellationRequested)
        {
            // A locked key ring or an unavailable store must never expose credentials.
            return Results.StatusCode(503);
        }
    }

    private async Task<IResult> OperateAsync(string operation, string viewer, string proof, JsonObject body, HttpRequest request)
    {
        var principal = request.HttpContext.Features.GetRequiredFeature<BrowserPrincipal>();
        if (operation == "seen") return Seen(viewer, body);
        if (operation == "prepare")
            return Results.Ok(new JsonObject { ["publicKey"] = Text(store.Prepare()["publicKey"]) });
        var state = store.Read();
        var devices = state?["devices"] as JsonObject;
        var id = Text(body["id"]) ?? "";
        var device = devices?[id] as JsonObject;
        if (Text(device?["viewer"]) != viewer) device = null;
        var local = device is not null && Text(device["proof"]) == proof;
        if (operation == "status")
        {
            var list = new JsonArray();
            if (devices is not null)
                foreach (var (key, entry) in devices)
                    if (Text(entry?["viewer"]) == viewer)
                        list.Add(new JsonObject
                        {
                            ["id"] = key, ["platform"] = Text(entry?["platform"]),
                            ["updated"] = entry?["updated"]?.DeepClone(), ["error"] = Text(entry?["error"]),
                        });
            return Results.Ok(new JsonObject
            {
                ["devices"] = list, ["publicKey"] = Text(state?["publicKey"]),
                ["current"] = local ? device!["preferences"]?.DeepClone() : null,
                ["matches"] = local && Text(body["endpoint"]) == Text(device!["endpoint"]),
            });
        }
        if (operation == "remove" && device is not null)
        {
            store.Change(next => Text(next["devices"]?[id]?["viewer"]) == viewer && next["devices"]!.AsObject().Remove(id));
            return Results.NoContent();
        }
        if (operation == "subscribe" && state is not null)
        {
            if (Text(body["publicKey"]) != Text(state["publicKey"]) || !WebPushSender.Allows(Text(body["endpoint"]))
                || !WebPushSender.ValidKeys(Text(body["p256dh"]), Text(body["auth"]))
                || Preferences(body) is not { } preferences) return Results.BadRequest();
            var endpoint = Text(body["endpoint"]);
            var deviceId = Guid.NewGuid().ToString("N");
            var conflict = "deviceLimit";
            var saved = store.Change(next =>
            {
                var all = next["devices"]!.AsObject();
                var existing = all.FirstOrDefault(pair => Text(pair.Value?["endpoint"]) == endpoint);
                if (existing.Value is not null)
                {
                    if (Text(existing.Value["viewer"]) != viewer || Text(existing.Value["auth"]) != Text(body["auth"]))
                    {
                        conflict = "deviceInUse";
                        return false;
                    }
                    deviceId = existing.Key;
                }
                else if (all.Count(pair => Text(pair.Value?["viewer"]) == viewer) >= 12) return false;
                all[deviceId] = new JsonObject
                {
                    ["viewer"] = viewer, ["proof"] = proof, ["endpoint"] = endpoint,
                    ["auth"] = Text(body["auth"]), ["p256dh"] = Text(body["p256dh"]),
                    ["platform"] = Text(body["platform"]) is "iphone" or "ipad" or "android" ? Text(body["platform"]) : "desktop",
                    ["preferences"] = preferences, ["updated"] = Now,
                    ["expires"] = SessionWait.Number(body["expirationTime"]),
                };
                return true;
            });
            return saved ? Results.Ok(new JsonObject { ["id"] = deviceId }) : Error(409, conflict);
        }
        if (operation == "resolve") return await ResolveAsync(principal, body, request.HttpContext.RequestAborted);
        if (!local) return Results.NotFound();
        if (operation == "covered") return Results.Ok(new JsonObject
        {
            ["covered"] = Text(body["session"]) is { } session && Visible(principal, session) && Covered(device!, viewer, body),
        });
        if (operation == "preferences" && Preferences(body) is { } updated)
        {
            var saved = store.Change(next =>
            {
                if (next["devices"]?[id] is not JsonObject current || Text(current["proof"]) != proof) return false;
                current["preferences"] = updated;
                current["updated"] = Now;
                return true;
            });
            return saved ? Results.NoContent() : Results.NotFound();
        }
        if (operation == "test")
        {
            if (!store.Change(next =>
            {
                if (next["devices"]?[id] is not JsonObject current || Text(current["proof"]) != proof
                    || Now - ((long?)current["lastTest"] ?? 0) < 10000) return false;
                current["lastTest"] = Now;
                return true;
            })) return Error(429, "rateLimited");
            var payload = new JsonObject
            {
                ["title"] = "Foxwarm", ["tag"] = "test",
                ["body"] = Text(device!["preferences"]?["locale"]) == "zh-CN" ? "推送已开启" : "Push notifications are on",
            };
            var error = await DeliverAsync(id, device, payload, request.HttpContext.RequestAborted);
            return error is null ? Results.NoContent() : Error(502, error);
        }
        return Results.BadRequest();
    }

    private static JsonObject? Preferences(JsonObject body)
    {
        if (body["preferences"] is not JsonObject source || Text(source["questions"]) is not ("all" or "watched" or "off")
            || source["watched"] is not JsonArray { Count: <= 512 } watched
            || watched.Any(node => Text(node) is not { Length: > 0 and <= 512 })) return null;
        return new()
        {
            ["questions"] = Text(source["questions"]), ["watched"] = watched.DeepClone(),
            ["locale"] = Text(source["locale"]) == "zh-CN" ? "zh-CN" : "en",
            ["completion"] = source["completion"]?.GetValueKind() == JsonValueKind.True,
            ["preview"] = source["preview"]?.GetValueKind() == JsonValueKind.True,
        };
    }

    private static IResult Error(int status, string error) =>
        Results.Json(new JsonObject { ["error"] = error }, statusCode: status);

    private async Task<string?> DeliverAsync(string id, JsonObject device, JsonObject payload, CancellationToken token)
    {
        var state = store.Read()!;
        if (stopping.IsCancellationRequested || Text(state["devices"]?[id]?["proof"]) != Text(device["proof"])
            || !JsonNode.DeepEquals(state["devices"]?[id]?["preferences"], device["preferences"])) return "expired";
        using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(token, stopping);
        var status = await sender.SendAsync(state, device, payload, lifetime.Token);
        var error = status switch
        {
            >= HttpStatusCode.OK and < HttpStatusCode.MultipleChoices => null,
            HttpStatusCode.NotFound or HttpStatusCode.Gone => "expired",
            HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden => "rejected",
            HttpStatusCode.TooManyRequests => "rateLimited",
            _ => "unreachable",
        };
        if (error == Text(device["error"])) return error;
        store.Change(next =>
        {
            if (next["devices"]?[id] is not JsonObject current || Text(current["proof"]) != Text(device["proof"])) return false;
            if (error == "expired") return next["devices"]!.AsObject().Remove(id);
            current["error"] = error;
            return true;
        });
        return error;
    }
}
