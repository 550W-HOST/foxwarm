using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.ChatGpt;

/// <summary>Administrator routes of the ChatGPT account, and OpenAI's public loopback callback.</summary>
internal static class ChatGptRoutes
{
    private const string Prefix = "/api/setup/chatgpt";

    internal static bool IsPublic(HttpRequest request) =>
        request.Method == "GET" && request.Path == ChatGptAccount.CallbackPath;

    internal static void Register(WebApplication app, ChatGptAccount account)
    {
        app.MapGet(Prefix, () => Results.Ok(account.Status()));
        app.MapPost(
            Prefix + "/sign-in",
            (HttpRequest request) =>
                RunAsync(async () =>
                {
                    var input = await BodyAsync(request);
                    return account.BeginSignIn(
                        SessionWait.Text(input["pageUrl"]),
                        input["another"] is JsonValue value
                            && value.TryGetValue<bool>(out var another)
                            && another
                    );
                })
        );
        app.MapPost(
            Prefix + "/sign-in/complete",
            (HttpRequest request) =>
                RunAsync(async () =>
                {
                    await account.CompletePastedAsync(
                        SessionWait.Text((await BodyAsync(request))["address"])
                    );
                    return account.Status();
                })
        );
        app.MapPost(
            Prefix + "/sign-in/cancel",
            () =>
            {
                account.CancelSignIn();
                return Results.Ok(account.Status());
            }
        );
        app.MapPost(
            Prefix + "/sign-out",
            () =>
                RunAsync(async () =>
                {
                    var revoked = await account.SignOutAsync();
                    var status = account.Status();
                    status["revoked"] = revoked;
                    return status;
                })
        );
        app.MapPost(
            Prefix + "/models",
            (CancellationToken token) =>
                RunAsync(async () =>
                {
                    await account.ListModelsAsync(token);
                    return account.Status();
                })
        );
        app.MapPost(
            Prefix + "/models/seen",
            () =>
            {
                account.MarkModelsSeen();
                return Results.Ok(account.Status());
            }
        );
        app.MapGet(
            ChatGptAccount.CallbackPath,
            async (HttpContext context) =>
            {
                context.Response.Headers.CacheControl = "no-store";
                context.Response.Headers["Referrer-Policy"] = "no-referrer";
                context.Response.Headers.ContentSecurityPolicy =
                    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";
                var completed =
                    await account.CompleteAsync(
                        ChatGptAccount.Query(context.Request.QueryString.Value ?? "")
                    ) && account.Connected;
                var chinese = context
                    .Request.Headers.AcceptLanguage.ToString()
                    .StartsWith("zh", StringComparison.OrdinalIgnoreCase);
                return Results.Content(Page(completed, chinese), "text/html; charset=utf-8");
            }
        );
    }

    private static async Task<JsonObject> BodyAsync(HttpRequest request) =>
        await JsonNode.ParseAsync(
            request.Body,
            cancellationToken: request.HttpContext.RequestAborted
        ) as JsonObject
        ?? throw new ChatGptException("request", "Use a JSON object for this action.");

    private static async Task<IResult> RunAsync(Func<Task<JsonObject>> action)
    {
        try
        {
            return Results.Ok(await action());
        }
        catch (ChatGptException error)
        {
            return Results.BadRequest(
                new JsonObject { ["error"] = error.Message, ["code"] = error.Code }
            );
        }
        catch (JsonException)
        {
            return Results.BadRequest(
                new JsonObject
                {
                    ["error"] = "Use a JSON object for this action.",
                    ["code"] = "request",
                }
            );
        }
        catch (HttpRequestException)
        {
            return Results.BadRequest(
                new JsonObject
                {
                    ["error"] = "ChatGPT can't be reached. Try again.",
                    ["code"] = "connection",
                }
            );
        }
    }

    // Fixed text only; the script drops the code and state from the address and history.
    internal static string Page(bool completed, bool chinese)
    {
        var (title, detail) = (completed, chinese) switch
        {
            (true, true) => ("已连接 ChatGPT", "可以关闭这个页面，回到 Foxwarm。"),
            (true, false) => (
                "ChatGPT is connected",
                "You can close this page and return to Foxwarm."
            ),
            (false, true) => ("没有完成登录", "请回到 Foxwarm 查看，或重新开始。"),
            (false, false) => (
                "Sign-in didn't finish",
                "Return to Foxwarm to see why, or start again."
            ),
        };
        return $$"""
            <!doctype html><html lang="{{(
                chinese ? "zh-CN" : "en"
            )}}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>{{title}}</title>
            <style>:root{color-scheme:light dark}body{font:16px/1.6 system-ui,sans-serif;max-width:32rem;margin:20vh auto 0;padding:0 1.5rem}h1{font-size:1.4rem}</style>
            <script>history.replaceState(null,'',location.pathname)</script></head><body><h1>{{title}}</h1><p>{{detail}}</p></body></html>
            """;
    }
}
