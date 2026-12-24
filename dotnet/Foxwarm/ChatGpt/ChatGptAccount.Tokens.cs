using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.ChatGpt;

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
    internal async Task<string> AccessAsync(CancellationToken token)
    {
        string current;
        Task running;
        lock (gate)
        {
            current = Usable().Access;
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
        catch (Exception error)
            when (error is HttpRequestException or TaskCanceledException
                && !token.IsCancellationRequested
            )
        {
            // Not reaching the sign-in server doesn't end a token that is still valid.
            lock (gate)
                if (tokens is not null && Fresh())
                    return Usable().Access;
            throw;
        }
        RefreshOldCatalog();
        lock (gate)
            return Usable().Access;
    }

    /// <summary>
    /// The token to resend a request with after OpenAI rejected <paramref name="rejected"/> with
    /// 401. Another request may have renewed it already.
    /// </summary>
    internal async Task<string> ReplaceAsync(string rejected, CancellationToken token)
    {
        Task? running = null;
        lock (gate)
            if (Usable().Access == rejected)
                running = Renew();
        if (running is not null)
            await running.WaitAsync(token).ConfigureAwait(false);
        lock (gate)
            return Usable().Access;
    }

    /// <summary>OpenAI refused a token it had just issued: the connection has ended.</summary>
    internal void MarkDisconnected(string rejected)
    {
        lock (gate)
            if (tokens?.Access == rejected)
                End("disconnected");
    }

    private Tokens Usable() => tokens is not null && Plan(account) ? tokens : throw SignInAgain();

    private bool Fresh() => Now < Number(account["expiresAt"]) - 30_000;

    private static double Number(JsonNode? node) => SessionWait.Number(node) ?? 0;

    // Requires the gate.
    private Task Renew()
    {
        if (renewal is { } running)
            return running;
        var started = Task.Run(() => RenewAsync(tokens!, Text(account["clientId"])!, generation));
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
        var ended = false;
        lock (gate)
        {
            if (generation != started)
                return;
            if (reply.Ok && Text(reply.Body["access_token"]) is not null)
            {
                var next = (JsonObject)account.DeepClone();
                var renewed = Accept(next, reply.Body, old);
                try
                {
                    Save(next, renewed);
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    MainLog.Diagnostic(
                        "ChatGPT sign-in couldn't be saved: " + error.GetType().Name,
                        failure: true
                    );
                }
                retryRenewalAt = 0;
                return;
            }
            Log("renewal", reply);
            if (reply.Error is { } code && TerminalErrors.Contains(code))
            {
                End("disconnected");
                ended = true;
            }
            else
                retryRenewalAt = Now + (long)RenewalRetry.TotalMilliseconds;
        }
        if (!ended)
            throw new HttpRequestException(
                "ChatGPT sign-in couldn't be renewed (HTTP "
                    + reply.Status.ToString(CultureInfo.InvariantCulture)
                    + ").",
                null,
                (System.Net.HttpStatusCode)reply.Status
            );
        throw SignInAgain();
    }

    // Requires the gate. Keeps the registration so the same account can sign in again.
    private void End(string reason)
    {
        generation++;
        renewal = null;
        var next = (JsonObject)account.DeepClone();
        next["ended"] = reason;
        next.Remove("expiresAt");
        next.Remove("refreshAt");
        Save(next, null);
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
                ),
            Text(body["id_token"]) ?? old?.Id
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
        var reply = await SendAsync(HttpMethod.Get, Endpoints.Api + "/models", null, access, token)
            .ConfigureAwait(false);
        if (reply.Status == 401)
        {
            access = await ReplaceAsync(access, token).ConfigureAwait(false);
            reply = await SendAsync(HttpMethod.Get, Endpoints.Api + "/models", null, access, token)
                .ConfigureAwait(false);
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
            if (tokens is null)
                throw SignInAgain();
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
