using System.Globalization;
using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.WebUtilities;

namespace Foxwarm.Hosted.Accounts;

internal sealed record AccountProfile(string Provider, string Subject, string Handle, bool Verified, string DisplayName, string? AvatarUrl);

internal sealed class AccountOAuth(string provider, string clientId, string secret, string callback, HttpClient client)
{
    internal static AccountOAuth Load(string provider, JsonObject settings, Uri origin, HttpClient client)
    {
        if (settings[provider] is not JsonObject section || section.Any(pair => pair.Key is not ("clientId" or "clientSecretFile"))
            || SessionWait.Text(section["clientId"]) is not { Length: > 0 } id
            || SessionWait.Text(section["clientSecretFile"]) is not { } path || !Path.IsPathFullyQualified(path))
            throw new InvalidDataException($"accounts.{provider} needs clientId and an absolute clientSecretFile.");
        var secret = File.ReadAllText(path).Trim();
        if (secret.Length == 0) throw new InvalidDataException($"accounts.{provider}.clientSecretFile is empty.");
        return new(provider, id, secret, new Uri(origin, $"/auth/{provider}/callback").AbsoluteUri, client);
    }

    internal string Start(string state, string verifier)
    {
        var query = new Dictionary<string, string?>
        {
            ["client_id"] = clientId, ["redirect_uri"] = callback, ["response_type"] = "code", ["state"] = state,
            ["code_challenge"] = AccountSecrets.Challenge(verifier), ["code_challenge_method"] = "S256",
        };
        if (provider == "github") return QueryHelpers.AddQueryString("https://github.com/login/oauth/authorize", query);
        query["scope"] = "openid email profile";
        query["nonce"] = AccountSecrets.Challenge("nonce:" + verifier);
        return QueryHelpers.AddQueryString("https://accounts.google.com/o/oauth2/v2/auth", query);
    }

    internal async Task<AccountProfile> ExchangeAsync(string code, string verifier, CancellationToken token)
    {
        var github = provider == "github";
        using var request = new HttpRequestMessage(HttpMethod.Post, github
            ? "https://github.com/login/oauth/access_token" : "https://oauth2.googleapis.com/token");
        request.Content = new FormUrlEncodedContent(new Dictionary<string, string>
        {
            ["grant_type"] = "authorization_code", ["client_id"] = clientId, ["client_secret"] = secret,
            ["redirect_uri"] = callback, ["code"] = code, ["code_verifier"] = verifier,
        });
        var tokens = await SendAsync(request, token);
        if (!github) return Google(Required(tokens, "id_token"), verifier);
        using var user = new HttpRequestMessage(HttpMethod.Get, "https://api.github.com/user");
        user.Headers.Authorization = new AuthenticationHeaderValue("Bearer", Required(tokens, "access_token"));
        var profile = await SendAsync(user, token);
        if (profile["id"] is not JsonValue id || !id.TryGetValue<long>(out var number) || number <= 0) throw Failed();
        return Profile(profile, number.ToString(CultureInfo.InvariantCulture), Required(profile, "login"), false, "avatar_url");
    }

    // Only the confidential client's direct, TLS-authenticated token endpoint response
    // is an input here (OIDC Core 3.1.3.7). No ID token from the browser is accepted.
    private AccountProfile Google(string jwt, string verifier)
    {
        if (jwt.Split('.') is not [_, var payload, { Length: > 0 }]) throw Failed();
        var claims = JsonNode.Parse(WebEncoders.Base64UrlDecode(payload)) as JsonObject ?? throw Failed();
        if (Required(claims, "iss") is not ("https://accounts.google.com" or "accounts.google.com")
            || Required(claims, "aud") != clientId || claims.ContainsKey("azp") && Required(claims, "azp") != clientId
            || Required(claims, "nonce") != AccountSecrets.Challenge("nonce:" + verifier)
            || claims["exp"] is not JsonValue expiry || !expiry.TryGetValue<long>(out var seconds)
            || seconds <= DateTimeOffset.UtcNow.ToUnixTimeSeconds()) throw Failed();
        var verified = claims["email_verified"] is JsonValue flag && flag.TryGetValue<bool>(out var value) && value;
        return Profile(claims, Required(claims, "sub"), Required(claims, "email"), verified, "picture");
    }

    private AccountProfile Profile(JsonObject data, string subject, string handle, bool verified, string picture)
    {
        var name = SessionWait.Text(data["name"]);
        var avatar = Uri.TryCreate(SessionWait.Text(data[picture]), UriKind.Absolute, out var uri)
            && uri.Scheme == "https" && uri.UserInfo == "" ? uri.AbsoluteUri : null;
        return new(provider, subject, handle, verified, string.IsNullOrWhiteSpace(name) ? handle : name, avatar);
    }

    private async Task<JsonObject> SendAsync(HttpRequestMessage request, CancellationToken token)
    {
        request.Headers.Accept.Add(new("application/json"));
        request.Headers.UserAgent.ParseAdd("Foxwarm/1.0");
        using var response = await client.SendAsync(request, token);
        if (!response.IsSuccessStatusCode) throw Failed();
        return JsonNode.Parse(await response.Content.ReadAsStringAsync(token)) as JsonObject ?? throw Failed();
    }

    private static string Required(JsonObject data, string field) => SessionWait.Text(data[field]) is { Length: > 0 } text ? text : throw Failed();
    internal static AccountError Failed() => new(502, "provider_failed");
}
