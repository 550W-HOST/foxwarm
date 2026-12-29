using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.ChatGpt;

internal sealed partial class ChatGptAccount
{
    internal const string CallbackPath = "/auth/callback";
    private const string Scopes =
        "openid profile email offline_access resource.invoke " + PlanScope;

    // Where the browser is sent when it can't reach this Main; nothing listens there.
    private const string PasteCallback = "http://127.0.0.1:18455" + CallbackPath;
    private static readonly TimeSpan SignInTime = TimeSpan.FromMinutes(10);

    // One attempt at a time, in memory only.
    private sealed record Attempt(
        string State,
        string Nonce,
        string Verifier,
        string RedirectUri,
        string AuthorizationUrl,
        string? ClientId,
        string? Subject,
        long Expires
    )
    {
        // waiting, completing, done or failed.
        internal string Phase { get; set; } = "waiting";
        internal string? Failure { get; set; }
    }

    private Attempt? attempt;

    /// <summary>
    /// Starts a sign-in and returns its status, including the page to open. The callback goes to
    /// the port of <paramref name="pageUrl"/> when that is this Main on a loopback address
    /// (directly, through a published container port or an SSH tunnel). Otherwise the user pastes
    /// the address the browser ends on.
    /// </summary>
    internal JsonObject BeginSignIn(string? pageUrl, bool another)
    {
        lock (gate)
        {
            var hostId = Text(account["hostId"]);
            if (hostId is null)
            {
                hostId = "urn:uuid:" + Guid.NewGuid();
                var next = (JsonObject)account.DeepClone();
                next["hostId"] = hostId;
                Save(next, tokens);
            }
            var clientId = another ? null : Text(account["clientId"]);
            var redirect = LoopbackCallback(pageUrl) ?? PasteCallback;
            var state = Random(32);
            var nonce = Random(32);
            var verifier = Random(48);
            var query = new Dictionary<string, string?>
            {
                ["client_id"] = clientId ?? "dynamic_agent_client",
                ["ext_agent_host_id"] = hostId,
                ["response_type"] = "code",
                ["redirect_uri"] = redirect,
                ["scope"] = Scopes,
                ["resource"] = Endpoints.Api,
                ["state"] = state,
                ["nonce"] = nonce,
                ["code_challenge_method"] = "S256",
                ["code_challenge"] = Base64Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier))),
            };
            if (clientId is null)
                query["agent_name_hint"] = "Foxwarm";
            else
            {
                if (Text(account["email"]) is { } email)
                    query["login_hint"] = email;
                // The user asked for the plan after leaving it out, so consent is shown again.
                if (tokens is not null && !Plan(account))
                    query["prompt"] = "consent";
            }
            attempt = new(
                state,
                nonce,
                verifier,
                redirect,
                QueryHelpers.AddQueryString(Endpoints.Authorize, query),
                clientId,
                clientId is null ? null : Text(account["subject"]),
                Now + (long)SignInTime.TotalMilliseconds
            );
            return SignInStatus()!;
        }
    }

    /// <summary>
    /// Stops waiting. A sign-in whose tokens were already accepted stays: the account is connected.
    /// </summary>
    internal void CancelSignIn()
    {
        lock (gate)
            attempt = null;
    }

    // Requires the gate.
    private JsonObject? SignInStatus()
    {
        if (attempt is not { } current)
            return null;
        if (current.Phase == "waiting" && Now >= current.Expires)
        {
            current.Phase = "failed";
            current.Failure = "expired";
        }
        return new JsonObject
        {
            ["phase"] = current.Phase,
            ["failure"] = current.Failure,
            ["paste"] = current.RedirectUri == PasteCallback,
            // Lets a reloaded page continue. It holds no token, only this attempt's state.
            ["authorizationUrl"] = current.Phase == "waiting" ? current.AuthorizationUrl : null,
        };
    }

    private static string? LoopbackCallback(string? pageUrl) =>
        Uri.TryCreate(pageUrl, UriKind.Absolute, out var page)
        && page.Scheme == "http"
        && page.Host is "127.0.0.1" or "localhost"
        && page.AbsolutePath == "/"
            ? "http://127.0.0.1:"
                + page.Port.ToString(System.Globalization.CultureInfo.InvariantCulture)
                + CallbackPath
            : null;

    /// <summary>
    /// Completes the sign-in from the address the user pasted. A wrong address leaves the
    /// attempt waiting.
    /// </summary>
    internal async Task CompletePastedAsync(string? address)
    {
        var query =
            Uri.TryCreate(address?.Trim(), UriKind.Absolute, out var uri)
            && uri.AbsolutePath == CallbackPath
                ? Query(uri.Query)
                : null;
        if (query is null || await CompleteAsync(query).ConfigureAwait(false) is null)
            throw new ChatGptException("address", "This isn't the address from this sign-in.");
    }

    internal static Dictionary<string, string> Query(string query) =>
        QueryHelpers
            .ParseQuery(query)
            .ToDictionary(pair => pair.Key, pair => pair.Value.ToString());

    /// <summary>
    /// Handles OpenAI's callback. Its random state is the only authority: the system browser has
    /// no Foxwarm cookie. Null when it doesn't belong to the waiting attempt, otherwise whether
    /// this attempt signed in; <see cref="Status"/> has the reason when it didn't.
    /// </summary>
    internal async Task<bool?> CompleteAsync(Dictionary<string, string> query)
    {
        Attempt current;
        lock (gate)
        {
            _ = SignInStatus();
            if (
                attempt is not { Phase: "waiting" } waiting
                || !CryptographicOperations.FixedTimeEquals(
                    Encoding.UTF8.GetBytes(query.GetValueOrDefault("state", "")),
                    Encoding.UTF8.GetBytes(waiting.State)
                )
            )
                return null;
            current = waiting;
            current.Phase = "completing";
        }
        string? failure;
        try
        {
            failure = await ExchangeAsync(current, query).ConfigureAwait(false);
        }
        catch (Exception error)
        {
            // Codes only: exception text could quote the address.
            MainLog.Diagnostic(
                "ChatGPT sign-in failed: "
                    + (error is ChatGptException known ? known.Code : error.GetType().Name),
                failure: true
            );
            failure = (error as ChatGptException)?.Code ?? "failed";
        }
        lock (gate)
        {
            current.Phase = failure is null ? "done" : "failed";
            current.Failure = failure;
        }
        return failure is null;
    }

    // Returns why the plan can't be used, or null when it can.
    private async Task<string?> ExchangeAsync(Attempt current, Dictionary<string, string> query)
    {
        if (query.TryGetValue("error", out var refused))
            return refused == "access_denied" ? "declined" : "failed";
        var issued = query.GetValueOrDefault("client_id");
        var clientId = current.ClientId ?? issued;
        if (
            string.IsNullOrEmpty(clientId)
            || clientId == "dynamic_agent_client"
            || issued is not null && issued != clientId
            || query.TryGetValue("iss", out var issuer) && issuer != Endpoints.Issuer
            || !query.TryGetValue("code", out var code)
        )
            return "failed";
        var reply = await SendAsync(
                HttpMethod.Post,
                Endpoints.Token,
                new()
                {
                    ["grant_type"] = "authorization_code",
                    ["client_id"] = clientId,
                    ["code"] = code,
                    ["code_verifier"] = current.Verifier,
                    ["redirect_uri"] = current.RedirectUri,
                    ["resource"] = Endpoints.Api,
                },
                null,
                CancellationToken.None
            )
            .ConfigureAwait(false);
        if (
            !reply.Ok
            || Text(reply.Body["access_token"]) is null
            || Text(reply.Body["id_token"]) is not { } idToken
        )
        {
            Log("sign-in", reply);
            return "failed";
        }
        // OAuth may have issued a renewable session even if the user cancelled while
        // the code was in flight. Only the sign-in committed under the gate keeps it.
        var unused = Text(reply.Body["refresh_token"]);
        bool plan;
        try
        {
            var keys = await SendAsync(
                    HttpMethod.Get,
                    Endpoints.Keys,
                    null,
                    null,
                    CancellationToken.None
                )
                .ConfigureAwait(false);
            var claims = ChatGptIdToken.Validate(
                idToken,
                keys.Body,
                Endpoints.Issuer,
                clientId,
                current.Nonce,
                clock.GetUtcNow()
            );
            if (current.Subject is { } expected && expected != Text(claims["sub"]))
                return "other-account";
            lock (gate)
            {
                // Cancelled or replaced while the code was exchanged.
                if (attempt != current)
                    return "cancelled";
                var next = new JsonObject
                {
                    ["version"] = 1,
                    ["hostId"] = account["hostId"]?.DeepClone(),
                    ["clientId"] = clientId,
                    ["subject"] = Text(claims["sub"]),
                    ["email"] = Text(claims["email"]),
                };
                if (Text(account["clientId"]) == clientId && account["models"] is { } models)
                {
                    next["models"] = models.DeepClone();
                    next["modelsAt"] = account["modelsAt"]?.DeepClone();
                    next["seen"] = account["seen"]?.DeepClone();
                }
                var accepted = Accept(next, reply.Body, null);
                generation++;
                renewal = null;
                retryRenewalAt = 0;
                unrevoked = null;
                Save(next, accepted);
                unused = null;
                if (next["models"] is null)
                {
                    catalog = [];
                    Interlocked.Increment(ref catalogVersion);
                }
                plan = Plan(next);
            }
        }
        finally
        {
            if (unused is not null)
                await RevokeAsync(unused, clientId).ConfigureAwait(false);
        }
        if (!plan)
            return "no-plan";
        try
        {
            await ListModelsAsync(CancellationToken.None).ConfigureAwait(false);
        }
        catch (ChatGptException error) when (error.Code == "models")
        {
            // Signed in; the model step loads the list again and shows why it can't.
        }
        catch (HttpRequestException) { }
        return null;
    }

    // A signed-out session that OpenAI hasn't confirmed ending; signing out again retries it.
    private (string Refresh, string ClientId)? unrevoked;

    /// <summary>
    /// Stops using the account at once, then ends its session at OpenAI. The registration stays
    /// for a later sign-in. Throws when either part couldn't be completed; calling it again
    /// retries what is left.
    /// </summary>
    internal async Task SignOutAsync()
    {
        bool saved;
        (string Refresh, string ClientId)? ending;
        lock (gate)
        {
            attempt = null;
            if (tokens is not null)
                unrevoked = (tokens.Refresh, Text(account["clientId"])!);
            ending = unrevoked;
            saved = End("signed-out");
        }
        if (
            ending is { } old
            && !await RevokeAsync(old.Refresh, old.ClientId).ConfigureAwait(false)
        )
            throw new ChatGptException(
                "not-revoked",
                "Foxwarm signed out, but ChatGPT didn't confirm it. Try again, or disconnect Foxwarm in ChatGPT settings."
            );
        lock (gate)
            if (unrevoked == ending)
                unrevoked = null;
        if (!saved)
            throw new ChatGptException(
                "not-saved",
                "ChatGPT is signed out, but Foxwarm couldn't save the change. Try again."
            );
    }

    private async Task<bool> RevokeAsync(string refresh, string clientId)
    {
        for (var tries = 0; tries < 2; tries++)
        {
            try
            {
                var reply = await SendAsync(
                        HttpMethod.Post,
                        Endpoints.Revoke,
                        new()
                        {
                            ["token"] = refresh,
                            ["token_type_hint"] = "refresh_token",
                            ["client_id"] = clientId,
                        },
                        null,
                        CancellationToken.None
                    )
                    .ConfigureAwait(false);
                if (reply.Ok)
                    return true;
                Log("sign-out", reply);
                if (reply.Status < 500)
                    return false;
            }
            catch (HttpRequestException error)
            {
                MainLog.Diagnostic(
                    "ChatGPT sign-out wasn't confirmed: " + error.GetType().Name,
                    failure: true
                );
            }
        }
        return false;
    }

    private static string Random(int bytes) => Base64Url(RandomNumberGenerator.GetBytes(bytes));

    private static string Base64Url(byte[] bytes) => WebEncoders.Base64UrlEncode(bytes);
}

/// <summary>Validation of the ID token that a sign-in returns.</summary>
internal static class ChatGptIdToken
{
    internal static JsonObject Validate(
        string token,
        JsonObject keys,
        string issuer,
        string clientId,
        string nonce,
        DateTimeOffset now
    )
    {
        try
        {
            var parts = token.Split('.');
            if (parts.Length != 3)
                throw Invalid();
            var header = Part(parts[0]);
            var claims = Part(parts[1]);
            var key = (keys["keys"] as JsonArray ?? [])
                .OfType<JsonObject>()
                .FirstOrDefault(item =>
                    SessionWait.Text(item["kid"]) == SessionWait.Text(header["kid"])
                    && SessionWait.Text(item["kty"]) == "RSA"
                );
            if (SessionWait.Text(header["alg"]) != "RS256" || key is null)
                throw Invalid();
            using var rsa = RSA.Create(
                new RSAParameters
                {
                    Modulus = WebEncoders.Base64UrlDecode(SessionWait.Text(key["n"]) ?? ""),
                    Exponent = WebEncoders.Base64UrlDecode(SessionWait.Text(key["e"]) ?? ""),
                }
            );
            var audience = claims["aud"] is JsonArray several
                ? several.Select(SessionWait.Text).ToArray()
                : [SessionWait.Text(claims["aud"])];
            if (
                !rsa.VerifyData(
                    Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]),
                    WebEncoders.Base64UrlDecode(parts[2]),
                    HashAlgorithmName.SHA256,
                    RSASignaturePadding.Pkcs1
                )
                || SessionWait.Text(claims["iss"]) != issuer
                || !audience.Contains(clientId)
                || SessionWait.Text(claims["nonce"]) != nonce
                || (SessionWait.Number(claims["exp"]) ?? 0) + 60 < now.ToUnixTimeSeconds()
                || string.IsNullOrEmpty(SessionWait.Text(claims["sub"]))
            )
                throw Invalid();
            return claims;
        }
        catch (Exception error)
            when (error is FormatException or JsonException or CryptographicException)
        {
            throw Invalid();
        }
    }

    private static JsonObject Part(string text) =>
        JsonNode.Parse(WebEncoders.Base64UrlDecode(text)) as JsonObject ?? throw Invalid();

    private static ChatGptException Invalid() =>
        new("identity", "ChatGPT's sign-in response couldn't be verified. Try again.");
}
