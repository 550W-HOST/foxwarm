using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Storage;

namespace Foxwarm.ChatGpt;

/// <summary>A sign-in, token or plan problem with a message that is safe to show.</summary>
internal sealed class ChatGptException(string code, string message, Exception? inner = null)
    : Exception(message, inner)
{
    internal const string SignInRequired = "sign-in-required";

    internal string Code => code;
}

/// <summary>Where OpenAI's sign-in and API live. Only tests use other addresses.</summary>
internal sealed record ChatGptEndpoints(string Issuer, string Api)
{
    internal static ChatGptEndpoints OpenAi { get; } =
        new("https://auth.openai.com", "https://api.openai.com/v1");

    internal string Authorize => Issuer + "/api/accounts/authorize";
    internal string Token => Issuer + "/api/accounts/oauth/token";
    internal string Revoke => Issuer + "/api/accounts/oauth/revoke";
    internal string Keys => Issuer + "/.well-known/jwks.json";

    internal static ChatGptEndpoints Current
    {
        get
        {
#if DEBUG
            // Browser tests run a Debug Main against a loopback stand-in for OpenAI.
            if (
                Environment.GetEnvironmentVariable("FOXWARM_TEST_CHATGPT_ORIGIN")
                    is { Length: > 0 } origin
                && Uri.TryCreate(origin, UriKind.Absolute, out var uri)
                && uri.IsLoopback
            )
                return new(origin, origin + "/v1");
#endif
            return OpenAi;
        }
    }
}

/// <summary>
/// The installation's one ChatGPT account, signed in through Sign in with ChatGPT's open-source
/// flow. It alone reads, renews and removes the tokens. Requests take the current access token
/// from <see cref="AccessAsync"/>; nothing else about the credentials leaves this class.
/// </summary>
internal sealed partial class ChatGptAccount
{
    internal const string ServiceId = "chatgpt";
    internal const string PlanScope = "chatgpt.tokens.use.direct";
    private const string KeyPurpose = "chatgpt-account";

    private sealed record Tokens(string Access, string Refresh);

    private readonly object gate = new();
    private readonly IStateDocument document;
    private readonly InstanceSecrets secrets;
    private readonly HttpClient http;
    private readonly TimeProvider clock;
    private JsonObject account;
    private Tokens? tokens;

    // The record in memory is newer than the file, because writing it failed.
    private bool unsaved;

    // Advances when a sign-in or the end of one replaces the tokens. Work that started before
    // neither publishes its result nor continues with the new account.
    private long generation;

    internal ChatGptEndpoints Endpoints { get; }

    internal ChatGptAccount(
        IStateDocuments documents,
        InstanceSecrets secrets,
        ChatGptEndpoints? endpoints = null,
        HttpClient? http = null,
        TimeProvider? clock = null
    )
    {
        document = documents.Open(StateDocumentName.ChatGptAccount);
        this.secrets = secrets;
        this.clock = clock ?? TimeProvider.System;
        Endpoints = endpoints ?? ChatGptEndpoints.Current;
        this.http =
            http
            ?? Net.EgressHttp.Client(
                Net.EgressHttp.Handler(
                    Net.EgressPolicy.Unguarded,
                    Net.EgressPurpose.Model,
                    new() { AllowAutoRedirect = false, UseCookies = false }
                )
            );
        account = Load();
        tokens = Unseal(account);
        catalog = ChatGptModel.ParseSaved(account["models"]);
        secrets.AddSource("chatgpt", KnownSecrets);
    }

    /// <summary>Counts changes of the model list, for catalogs resolved from it.</summary>
    internal long CatalogVersion => Interlocked.Read(ref catalogVersion);

    /// <summary>Whether requests can use the plan now.</summary>
    internal bool Connected
    {
        get
        {
            lock (gate)
                return tokens is not null && Plan(account);
        }
    }

    /// <summary>
    /// <c>connected</c>, <c>no-plan</c> (signed in without permission to use the plan),
    /// <c>disconnected</c> (OpenAI ended the connection) or <c>signed-out</c>.
    /// </summary>
    internal JsonObject Status()
    {
        lock (gate)
            return new JsonObject
            {
                ["state"] = tokens is null
                    ? Text(account["ended"]) == "disconnected"
                        ? "disconnected"
                        : "signed-out"
                    : Plan(account)
                        ? "connected"
                        : "no-plan",
                ["email"] = account["email"]?.DeepClone(),
                ["registered"] = account["clientId"] is not null,
                ["signIn"] = SignInStatus(),
                ["models"] = new JsonArray(
                    catalog.Select(model => (JsonNode?)model.ToJson()).ToArray()
                ),
                ["newModels"] = new JsonArray(
                    account["seen"] is JsonArray seen
                        ? catalog
                            .Where(model => !seen.Any(id => Text(id) == model.Id))
                            .Select(model => (JsonNode?)model.Id)
                            .ToArray()
                        : []
                ),
            };
    }

    private static bool Plan(JsonObject value) =>
        (value["scopes"] as JsonArray ?? []).Any(scope => Text(scope) == PlanScope);

    private static string? Text(JsonNode? node) => SessionWait.Text(node);

    private long Now => clock.GetUtcNow().ToUnixTimeMilliseconds();

    private IEnumerable<KnownSecret> KnownSecrets()
    {
        lock (gate)
        {
            var values = new List<KnownSecret>();
            if (tokens is not null)
            {
                values.Add(new("chatgpt.access-token", tokens.Access));
                values.Add(new("chatgpt.refresh-token", tokens.Refresh));
            }
            if (unrevoked is { } old)
                values.Add(new("chatgpt.old-refresh-token", old.Refresh));
            return values;
        }
    }

    private JsonObject Load()
    {
        try
        {
            if (document.ReadText() is { } text && JsonNode.Parse(text) is JsonObject saved)
                return saved;
        }
        catch (Exception error)
            when (error is IOException or UnauthorizedAccessException or JsonException)
        {
            MainLog.Diagnostic(
                "ChatGPT account is unreadable: " + error.GetType().Name,
                failure: true
            );
        }
        return new JsonObject { ["version"] = 1 };
    }

    // Requires the gate. A rotated refresh token is the only usable one even when it can't be
    // saved, so the new state applies first; AccessAsync writes it again.
    private bool Save(JsonObject next, Tokens? nextTokens)
    {
        next.Remove("sealed");
        account = next;
        tokens = nextTokens;
        unsaved = true;
        secrets.Invalidate();
        return Write();
    }

    // Requires the gate. The tokens are sealed with a key derived from the instance key, so a
    // copy of the state directory alone doesn't contain them.
    private bool Write()
    {
        try
        {
            var saved = (JsonObject)account.DeepClone();
            if (tokens is not null)
                saved["sealed"] = Seal(tokens);
            document.ReplaceText(saved.ToJsonText());
            unsaved = false;
            return true;
        }
        catch (Exception error)
            when (error
                    is IOException
                        or UnauthorizedAccessException
                        or CryptographicException
                        or InvalidDataException
                        or SecretStoreLockedException
            )
        {
            MainLog.Diagnostic(
                "ChatGPT sign-in couldn't be saved: " + error.GetType().Name,
                failure: true
            );
            return false;
        }
    }

    private JsonObject Seal(Tokens value)
    {
        var (key, keyId) = secrets.DeriveKey(KeyPurpose);
        var nonce = RandomNumberGenerator.GetBytes(12);
        var input = Encoding.UTF8.GetBytes(
            new JsonObject { ["access"] = value.Access, ["refresh"] = value.Refresh }.ToJsonText()
        );
        var output = new byte[input.Length + 16];
        using var aes = new AesGcm(key, 16);
        aes.Encrypt(
            nonce,
            input,
            output.AsSpan(0, input.Length),
            output.AsSpan(input.Length),
            Encoding.UTF8.GetBytes(KeyPurpose + "\0" + keyId)
        );
        return new JsonObject
        {
            ["keyId"] = keyId,
            ["nonce"] = Convert.ToBase64String(nonce),
            ["ciphertext"] = Convert.ToBase64String(output),
        };
    }

    private Tokens? Unseal(JsonObject value)
    {
        if (value["sealed"] is not JsonObject box)
            return null;
        try
        {
            var (key, keyId) = secrets.DeriveKey(KeyPurpose);
            var data = Convert.FromBase64String(Text(box["ciphertext"]) ?? "");
            var output = new byte[Math.Max(0, data.Length - 16)];
            using var aes = new AesGcm(key, 16);
            aes.Decrypt(
                Convert.FromBase64String(Text(box["nonce"]) ?? ""),
                data.AsSpan(0, output.Length),
                data.AsSpan(output.Length),
                output,
                Encoding.UTF8.GetBytes(KeyPurpose + "\0" + keyId)
            );
            return
                JsonNode.Parse(output) is JsonObject plain
                && Text(plain["access"]) is { } access
                && Text(plain["refresh"]) is { } refresh
                ? new(access, refresh)
                : null;
        }
        catch (Exception error)
            when (error
                    is CryptographicException
                        or FormatException
                        or ArgumentException
                        or JsonException
                        or IOException
                        or UnauthorizedAccessException
                        or InvalidDataException
                        or SecretStoreLockedException
            )
        {
            // Another key wrote them, or it is gone: the user signs in again.
            value["ended"] = "disconnected";
            MainLog.Diagnostic(
                "ChatGPT sign-in can't be opened: " + error.GetType().Name,
                failure: true
            );
            return null;
        }
    }

    private sealed record Reply(int Status, JsonObject Body, string? RequestId)
    {
        internal bool Ok => Status is >= 200 and < 300;

        /// <summary>OAuth's <c>error</c> string, or the code of an API error object.</summary>
        internal string? Error =>
            Text(Body["error"])
            ?? Text((Body["error"] as JsonObject)?["code"])
            ?? Text((Body["detail"] as JsonObject)?["error_code"]);
    }

    private async Task<Reply> SendAsync(
        HttpMethod method,
        string url,
        Dictionary<string, string>? form,
        string? bearer,
        CancellationToken token
    )
    {
        try
        {
            return await SendCoreAsync(method, url, form, bearer, token).ConfigureAwait(false);
        }
        catch (OperationCanceledException error) when (!token.IsCancellationRequested)
        {
            throw new HttpRequestException("ChatGPT didn't answer in time.", error);
        }
    }

    private async Task<Reply> SendCoreAsync(
        HttpMethod method,
        string url,
        Dictionary<string, string>? form,
        string? bearer,
        CancellationToken token
    )
    {
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(TimeSpan.FromSeconds(30));
        using var request = new HttpRequestMessage(method, url);
        request.Headers.UserAgent.ParseAdd(UserAgent);
        request.Headers.Accept.ParseAdd("application/json");
        if (bearer is not null)
            request.Headers.Authorization = new("Bearer", bearer);
        if (form is not null)
            request.Content = new FormUrlEncodedContent(form);
        using var response = await http.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                deadline.Token
            )
            .ConfigureAwait(false);
        var text = await Net
            .BoundedResponse.ReadTextAsync(
                response.Content,
                Net.BoundedResponse.JsonBytes,
                "ChatGPT",
                deadline.Token
            )
            .ConfigureAwait(false);
        JsonObject? body = null;
        try
        {
            body = JsonNode.Parse(text) as JsonObject;
        }
        catch (JsonException) { }
        return new(
            (int)response.StatusCode,
            body ?? new JsonObject(),
            response.Headers.TryGetValues("x-request-id", out var ids) ? ids.FirstOrDefault() : null
        );
    }

    internal static string UserAgent => "foxwarm/" + ProductVersion.Value;

    // Only the status, OpenAI's error code and the request ID: response text can hold credentials.
    private static void Log(string action, Reply reply) =>
        MainLog.Diagnostic(
            $"ChatGPT {action} failed: HTTP {reply.Status} {SafeCode(reply.Error)} {SafeCode(reply.RequestId)}".TrimEnd(),
            failure: true
        );

    private static string SafeCode(string? value) =>
        value is { Length: <= 100 }
        && value.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '.')
            ? value
            : "";
}
