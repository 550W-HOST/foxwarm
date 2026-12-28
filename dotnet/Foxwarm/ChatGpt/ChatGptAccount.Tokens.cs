using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.ChatGpt;

/// <summary>An access token and the sign-in it belongs to.</summary>
internal sealed record ChatGptAccess(string Token, long Generation);

internal sealed partial class ChatGptAccount
{
    private static readonly TimeSpan RenewalRetry = TimeSpan.FromMinutes(1);
    private static readonly TimeSpan CatalogAge = TimeSpan.FromDays(1);

    // Refresh errors after which the refresh token can never work again.
    private static readonly HashSet<string> TerminalErrors = new(StringComparer.Ordinal)
    {
        "invalid_grant",
        "invalid_client",
        "invalid_refresh_token",
        "token_expired",
        "refresh_token_expired",
        "refresh_token_invalidated",
        "refresh_token_reused",
    };

    private Task? renewal;
    private long retryRenewalAt;
    private IReadOnlyList<ChatGptModel> catalog;
    private long catalogVersion;
    private int refreshingCatalog;

    internal static ChatGptException SignInAgain() =>
        new(
            ChatGptException.SignInRequired,
            "ChatGPT is disconnected. Sign in again in Management › Models."
        );

    /// <summary>
    /// The access token for one request, renewed first when OpenAI allows it. Stopping the
    /// caller stops only its wait: other requests share the renewal, and its result must be kept.
    /// </summary>
    internal async Task<ChatGptAccess> AccessAsync(CancellationToken token)
    {
        ChatGptAccess current;
        Task running;
        lock (gate)
        {
            if (unsaved)
                Write();
            current = Current(generation);
            if (
                Now < Number(account["refreshAt"])
                || renewal is null && Now < retryRenewalAt && Fresh()
            )
                return current;
            running = Renew();
        }
        try
        {
            await running.WaitAsync(token).ConfigureAwait(false);
        }
        catch (HttpRequestException)
        {
            // Not reaching the sign-in server doesn't end a token that is still valid.
            lock (gate)
            {
                var kept = Current(current.Generation);
                if (Fresh())
                    return kept;
            }
            throw;
        }
        RefreshOldCatalog();
        lock (gate)
            return Current(current.Generation);
    }

    /// <summary>
    /// The token to resend a request with after OpenAI rejected <paramref name="rejected"/> with
    /// 401. Another request may have renewed it already.
    /// </summary>
    internal async Task<ChatGptAccess> ReplaceAsync(ChatGptAccess rejected, CancellationToken token)
    {
        Task? running = null;
        lock (gate)
        {
            var current = Current(rejected.Generation);
            if (current.Token != rejected.Token)
                return current;
            running = Renew();
        }
        await running.WaitAsync(token).ConfigureAwait(false);
        lock (gate)
            return Current(rejected.Generation);
    }

    /// <summary>OpenAI refused a token it had just issued: the connection has ended.</summary>
    internal void MarkDisconnected(ChatGptAccess rejected)
    {
        lock (gate)
            if (generation == rejected.Generation && tokens?.Access == rejected.Token)
                End("disconnected");
    }

    // Requires the gate. The token now, if the sign-in is still the one the caller started with.
    private ChatGptAccess Current(long expected) =>
        tokens is null || !Plan(account) ? throw SignInAgain()
        : generation != expected
            ? throw new ChatGptException(
                "replaced",
                "The ChatGPT account changed while this request was running. Try again."
            )
        : new(tokens.Access, generation);

    private bool Fresh() => Now < Number(account["expiresAt"]) - 30_000;

    private static double Number(JsonNode? node) => SessionWait.Number(node) ?? 0;

    // Requires the gate.
    private Task Renew()
    {
        if (renewal is { } running)
            return running;
        var (old, clientId, current) = (tokens!, Text(account["clientId"])!, generation);
        var started = Task.Run(() => RenewAsync(old, clientId, current));
        renewal = started;
        // Registered on the task itself, so waiters that stopped don't leave it published.
        _ = started.ContinueWith(
            finished =>
            {
                _ = finished.Exception;
                lock (gate)
                    if (renewal == started)
                        renewal = null;
            },
            CancellationToken.None,
            TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default
        );
        return started;
    }

    private async Task RenewAsync(Tokens old, string clientId, long started)
    {
        Reply reply;
        try
        {
            reply = await SendAsync(
                    HttpMethod.Post,
                    Endpoints.Token,
                    new()
                    {
                        ["grant_type"] = "refresh_token",
                        ["client_id"] = clientId,
                        ["refresh_token"] = old.Refresh,
                        ["resource"] = Endpoints.Api,
                    },
                    null,
                    CancellationToken.None
                )
                .ConfigureAwait(false);
        }
        catch
        {
            lock (gate)
                retryRenewalAt = Now + (long)RenewalRetry.TotalMilliseconds;
            throw;
        }
        string? discard = null;
        lock (gate)
        {
            // The old refresh token may already have been consumed when sign-out revoked it.
            if (generation != started)
            {
                if (reply.Ok)
                    discard = Text(reply.Body["refresh_token"]);
            }
            else if (reply.Ok && Text(reply.Body["access_token"]) is not null)
            {
                var next = (JsonObject)account.DeepClone();
                var renewed = Accept(next, reply.Body, old);
                Save(next, renewed);
                retryRenewalAt = 0;
                return;
            }
            else
            {
                Log("renewal", reply);
                if (reply.Error is { } code && TerminalErrors.Contains(code))
                    End("disconnected");
                else
                    retryRenewalAt = Now + (long)RenewalRetry.TotalMilliseconds;
            }
        }
        if (discard is not null)
            await RevokeAsync(discard, clientId).ConfigureAwait(false);
        lock (gate)
            _ = Current(started);
        throw new HttpRequestException(
            "ChatGPT sign-in couldn't be renewed (HTTP "
                + reply.Status.ToString(CultureInfo.InvariantCulture)
                + ").",
            null,
            (System.Net.HttpStatusCode)reply.Status
        );
    }

    // Requires the gate. Keeps the registration so the same account can sign in again.
    private bool End(string reason)
    {
        generation++;
        renewal = null;
        var next = (JsonObject)account.DeepClone();
        next["ended"] = reason;
        next.Remove("expiresAt");
        next.Remove("refreshAt");
        return Save(next, null);
    }

    // Copies a token response into the record. A renewal may omit what didn't change.
    private Tokens Accept(JsonObject next, JsonObject body, Tokens? old)
    {
        var now = Now;
        var lifetime = Math.Max(
            60,
            Number(body["expires_in"]) is > 0 and var seconds ? seconds : 3600
        );
        var expires = now + (long)(lifetime * 1000);
        var renewAt = Time(body["earliest_refresh_at"]) ?? expires - 360_000;
        next["expiresAt"] = expires;
        // At least a minute before the end, whatever the server reports.
        next["refreshAt"] = Math.Clamp(
            renewAt,
            now,
            expires - 60_000 > now ? expires - 60_000 : now
        );
        next.Remove("ended");
        if (Text(body["scope"]) is { } scope)
            next["scopes"] = new JsonArray(
                scope
                    .Split(' ', StringSplitOptions.RemoveEmptyEntries)
                    .Select(item => (JsonNode?)item)
                    .ToArray()
            );
        return new(
            Text(body["access_token"])!,
            Text(body["refresh_token"])
                ?? old?.Refresh
                ?? throw new ChatGptException(
                    "failed",
                    "ChatGPT returned an incomplete sign-in. Try again."
                )
        );
    }

    // Unix seconds, milliseconds or an ISO time.
    private static long? Time(JsonNode? node) =>
        SessionWait.Number(node) is { } number
            ? (long)(number < 100_000_000_000 ? number * 1000 : number)
        : DateTimeOffset.TryParse(
            Text(node),
            CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal,
            out var time
        )
            ? time.ToUnixTimeMilliseconds()
        : null;

    /// <summary>The account's models as last listed, in OpenAI's order.</summary>
    internal IReadOnlyList<ChatGptModel> Catalog
    {
        get
        {
            lock (gate)
                return catalog;
        }
    }

    internal ChatGptModel? FindModel(string id) => Catalog.FirstOrDefault(model => model.Id == id);

    /// <summary>Lists the account's models and keeps the result for model settings.</summary>
    internal async Task<IReadOnlyList<ChatGptModel>> ListModelsAsync(CancellationToken token)
    {
        var access = await AccessAsync(token).ConfigureAwait(false);
        Task<Reply> ListAsync() =>
            SendAsync(HttpMethod.Get, Endpoints.Api + "/models", null, access.Token, token);
        var reply = await ListAsync().ConfigureAwait(false);
        if (reply.Status == 401)
        {
            access = await ReplaceAsync(access, token).ConfigureAwait(false);
            reply = await ListAsync().ConfigureAwait(false);
            if (reply.Status == 401)
            {
                MarkDisconnected(access);
                throw SignInAgain();
            }
        }
        if (!reply.Ok || reply.Body["models"] is not JsonArray rows)
        {
            Log("model list", reply);
            throw reply.Error == "subscription_sharing_user_not_eligible"
                ? new ChatGptException(
                    "not-eligible",
                    "This ChatGPT account can't use its plan in Foxwarm."
                )
                : new ChatGptException(
                    "models",
                    "ChatGPT's model list couldn't be loaded. Try again."
                );
        }
        var listed = ChatGptModel.ParseListed(rows);
        lock (gate)
        {
            // The list belongs to the account it was read from.
            _ = Current(access.Generation);
            var next = (JsonObject)account.DeepClone();
            next["models"] = new JsonArray(
                listed.Select(model => (JsonNode?)model.ToJson()).ToArray()
            );
            next["modelsAt"] = Now;
            // Everything in the first list was offered; later additions are announced.
            next["seen"] ??= Ids(listed);
            var changed = !JsonNode.DeepEquals(next["models"], account["models"]);
            Save(next, tokens);
            if (!changed)
                return catalog;
            catalog = listed;
            Interlocked.Increment(ref catalogVersion);
        }
        return listed;
    }

    /// <summary>The user has seen the current list, so none of it is new any more.</summary>
    internal void MarkModelsSeen()
    {
        lock (gate)
        {
            var next = (JsonObject)account.DeepClone();
            next["seen"] = Ids(catalog);
            if (!JsonNode.DeepEquals(next["seen"], account["seen"]))
                Save(next, tokens);
        }
    }

    private static JsonArray Ids(IReadOnlyList<ChatGptModel> models) =>
        new(models.Select(model => (JsonNode?)model.Id).ToArray());

    // The list is also refreshed when Setup shows it; this keeps limits current without a visit.
    private void RefreshOldCatalog()
    {
        lock (gate)
            if (Now - Number(account["modelsAt"]) < CatalogAge.TotalMilliseconds)
                return;
        if (Interlocked.Exchange(ref refreshingCatalog, 1) == 1)
            return;
        _ = Task.Run(async () =>
        {
            try
            {
                await ListModelsAsync(CancellationToken.None).ConfigureAwait(false);
            }
            catch (Exception error)
                when (error
                        is ChatGptException
                            or HttpRequestException
                            or OperationCanceledException
                            or IOException
                )
            {
                MainLog.Diagnostic(
                    "ChatGPT model list wasn't refreshed: " + error.GetType().Name,
                    failure: true
                );
            }
            finally
            {
                Volatile.Write(ref refreshingCatalog, 0);
            }
        });
    }
}
