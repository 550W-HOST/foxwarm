using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed class ResponsesWsTransport(
    // The runtime's policy; file mode passes EgressPolicy.Unguarded.
    Foxwarm.Net.EgressPolicy egress,
    TimeProvider? clock = null,
    Action<JsonObject>? diagnostics = null,
    ModelConfiguration? configuration = null
) : IAsyncDisposable
{
    private readonly Foxwarm.Net.EgressPolicy egress = egress;

    internal Foxwarm.Net.EgressPolicy Egress => egress;

    internal TimeProvider Clock { get; } = clock ?? TimeProvider.System;
    private readonly object gate = new();
    private readonly List<Chain> idle = [];
    private readonly HashSet<ResponsesWsResource> resources = [];
    private readonly HashSet<Task> closing = [];
    private bool disposed;

    private sealed record Chain(
        ResponsesWsResource Resource,
        string ConcreteIdentity,
        string Connection,
        string Invariant,
        WsPrefix Expected,
        string PreviousId,
        DateTimeOffset Created,
        DateTimeOffset LastUsed
    )
    {
        internal ITimer? Timer;
    }

    internal void BeginShutdown()
    {
        lock (gate)
            disposed = true;
    }

    internal int IdleCount
    {
        get
        {
            lock (gate)
                return idle.Count;
        }
    }
    internal void Log(
        ResponsesWsResource resource,
        string boundary,
        string cause,
        string? origin = null,
        int? code = null,
        bool failure = false,
        JsonObject? details = null
    )
    {
        try
        {
            var data = new JsonObject
            {
                ["providerType"] = "openai-ws",
                ["socketId"] = resource.Id,
                ["boundary"] = boundary,
                ["cause"] = cause,
                ["phase"] = resource.Phase.ToString().ToLowerInvariant(),
            };
            foreach (var (key, value) in resource.Summary())
                data[key] = value?.DeepClone();
            if (details is not null)
                foreach (var (key, value) in details)
                    data[key] = value?.DeepClone();
            if (origin is not null)
                data["closeOrigin"] = origin;
            if (code is not null)
                data["closeCode"] = code;
            if (diagnostics is not null)
                diagnostics(data);
            else
                MainLog.Diagnostic(data.ToJsonText(), failure);
        }
        catch { }
    }

    internal void Remove(ResponsesWsResource resource)
    {
        Chain[] removed;
        lock (gate)
        {
            removed = idle.Where(chain => ReferenceEquals(chain.Resource, resource)).ToArray();
            idle.RemoveAll(chain => ReferenceEquals(chain.Resource, resource));
        }
        foreach (var chain in removed)
            chain.Timer?.Dispose();
    }

    internal void Unregister(ResponsesWsResource resource)
    {
        Remove(resource);
        lock (gate)
            resources.Remove(resource);
    }

    private void Close(ResponsesWsResource resource, string cause)
    {
        var task = resource.CloseIdleAsync(cause);
        lock (gate)
            closing.Add(task);
        _ = FinishAsync(task);
        async Task FinishAsync(Task pending)
        {
            try
            {
                await pending.ConfigureAwait(false);
            }
            catch { }
            finally
            {
                lock (gate)
                    closing.Remove(pending);
            }
        }
    }

    private Chain? Take(
        string concreteIdentity,
        string connection,
        WsFingerprint fingerprint,
        int maxAgeMs
    )
    {
        var now = Clock.GetUtcNow();
        Chain? chosen;
        Chain[] expired;
        lock (gate)
        {
            if (disposed)
                throw new ObjectDisposedException(nameof(ResponsesWsTransport));
            expired = idle.Where(chain =>
                    chain.ConcreteIdentity == concreteIdentity
                    && now - chain.Created >= TimeSpan.FromMilliseconds(maxAgeMs)
                )
                .ToArray();
            foreach (var old in expired)
                idle.Remove(old);
            chosen = idle.Where(chain =>
                    chain.Connection == connection
                    && chain.Invariant == fingerprint.Invariant
                    && fingerprint.Prefixes.Any(prefix =>
                        prefix.ItemCount == chain.Expected.ItemCount
                        && prefix.Hash == chain.Expected.Hash
                    )
                )
                .OrderByDescending(chain => chain.Expected.ItemCount)
                .ThenByDescending(chain => chain.LastUsed)
                .FirstOrDefault();
            if (chosen is not null)
                idle.Remove(chosen);
        }
        foreach (var old in expired)
        {
            old.Timer?.Dispose();
            Close(old.Resource, "age-expired");
        }
        chosen?.Timer?.Dispose();
        return chosen;
    }

    private void Release(Chain chain, ResponsesWsSettings settings)
    {
        Chain[] evicted;
        var admitted = false;
        lock (gate)
        {
            if (!disposed && chain.Resource.Phase == WsPhase.Idle)
            {
                idle.Add(chain);
                // Release order is LRU order, including releases with the same timestamp.
                evicted = idle.Where(old => old.ConcreteIdentity == chain.ConcreteIdentity)
                    .Reverse()
                    .Skip(settings.MaxIdleConnections)
                    .ToArray();
                foreach (var old in evicted)
                    idle.Remove(old);
                admitted = idle.Contains(chain);
            }
            else
                evicted = [chain];
        }
        foreach (var old in evicted)
        {
            old.Timer?.Dispose();
            Close(old.Resource, "lru-or-shutdown");
        }
        if (!admitted)
            return;
        var timer = Clock.CreateTimer(
            _ =>
            {
                var removed = false;
                lock (gate)
                    removed = idle.Remove(chain);
                if (removed)
                    Close(chain.Resource, "idle-timeout");
            },
            null,
            TimeSpan.FromMilliseconds(settings.IdleTimeoutMs),
            Timeout.InfiniteTimeSpan
        );
        bool keepTimer;
        lock (gate)
        {
            keepTimer = idle.Contains(chain);
            if (keepTimer)
                chain.Timer = timer;
        }
        if (!keepTimer)
            timer.Dispose();
    }

    internal async Task<WsPendingCompletion> RequestAsync(
        Uri endpoint,
        IReadOnlyDictionary<string, string> headers,
        string concreteIdentity,
        JsonObject body,
        ResponsesStreamCallbacks callbacks,
        int? inactivityMs,
        CancellationToken caller,
        string? sessionId = null,
        string purpose = "low-level",
        CancellationToken? lifetimeCaller = null,
        ResponsesWsSettings? capturedSettings = null,
        bool backgroundPlanner = false,
        ResponsesWsSteering? steering = null,
        RequestSizeDiagnostics.WireSize? wireSize = null,
        bool chatGptPlan = false
    )
    {
        caller.ThrowIfCancellationRequested();
        var url = new UriBuilder(endpoint);
        url.Scheme = endpoint.Scheme switch
        {
            "https" => "wss",
            "http" => "ws",
            "ws" or "wss" => endpoint.Scheme,
            _ => throw new ModelPreparationException(
                "WebSocket provider requires an HTTP(S) or WS(S) URL."
            ),
        };
        var uri = url.Uri;
        var headerData = new JsonObject();
        foreach (var (name, value) in headers)
            headerData[name] = value;
        var connection = ModelRoutingFingerprint.Hash(
            new JsonObject
            {
                ["url"] = uri.ToString(),
                ["headers"] = headerData,
                ["concreteIdentity"] = concreteIdentity,
                ["backgroundPlanner"] = backgroundPlanner,
            }
        );
        var fingerprint = ResponsesWsState.Fingerprint(body);
        ResponsesWsSettings Settings() =>
            configuration?.PublishedWsSettings(concreteIdentity)
            ?? capturedSettings
            ?? ResponsesWsSettings.Default;
        var settings = Settings();
        var matched = Take(concreteIdentity, connection, fingerprint, settings.MaxAgeMs);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(caller);
        using var watchdog = new StreamActivityWatchdog(deadline, inactivityMs, Clock);
        ResponsesStreamCallbacks Watch(ResponsesStreamCallbacks callbacks) =>
            new()
            {
                OnProgress = callbacks.OnProgress,
                OnOutputItemDone = callbacks.OnOutputItemDone,
                OnResponseCompleted = callbacks.OnResponseCompleted,
                OnDecodedChunk = callbacks.OnDecodedChunk,
                OnSseBlock = callbacks.OnSseBlock,
                OnMeaningfulProgress = () =>
                {
                    watchdog.Progress();
                    callbacks.OnMeaningfulProgress?.Invoke();
                },
                OnImageGenerationActivity = () =>
                {
                    watchdog.ExtendedActivity();
                    callbacks.OnImageGenerationActivity?.Invoke();
                },
                OnSafetyBuffering = value =>
                {
                    watchdog.ExtendedActivity();
                    callbacks.OnSafetyBuffering?.Invoke(value);
                },
            };
        var resource = matched?.Resource;
        try
        {
            if (resource is null)
            {
                var socket = Foxwarm.Net.EgressHttp.WebSocket();
                socket.Options.KeepAliveInterval =
                    settings.KeepAliveMs == 0
                        ? Timeout.InfiniteTimeSpan
                        : TimeSpan.FromMilliseconds(settings.KeepAliveMs);
                socket.Options.DangerousDeflateOptions = new WebSocketDeflateOptions();
                socket.Options.CollectHttpResponseDetails = true;
                foreach (var (name, value) in headers)
                    socket.Options.SetRequestHeader(name, value);
                var handshake = WsHandshakeHeaders.Create(headers, egress, chatGptPlan);
                var invoker = new HttpMessageInvoker(handshake);
                resource = new ResponsesWsResource(
                    this,
                    socket,
                    Guid.NewGuid().ToString("N"),
                    invoker
                );
                bool admitted;
                lock (gate)
                {
                    admitted = !disposed;
                    if (admitted)
                        resources.Add(resource);
                }
                if (!admitted)
                {
                    resource.Abort("shutdown-admission");
                    throw new ObjectDisposedException(nameof(ResponsesWsTransport));
                }
                try
                {
                    await Foxwarm.Net.EgressHttp
                        .ConnectWebSocketAsync(
                            egress,
                            Foxwarm.Net.EgressPurpose.Model,
                            socket,
                            uri,
                            invoker,
                            deadline.Token
                        )
                        .ConfigureAwait(false);
                }
                catch (Exception error)
                    when (
                        !caller.IsCancellationRequested
                        && !deadline.IsCancellationRequested
                        && Foxwarm.Net.EgressDeniedException.Find(error) is { } denied
                    )
                {
                    throw ModelAttemptFailure.Refused(
                        denied,
                        "OpenAI Responses WebSocket handshake failed."
                    );
                }
                catch (Exception error)
                    when (!caller.IsCancellationRequested && !deadline.IsCancellationRequested)
                {
                    if (handshake.Rejection is { } rejected)
                        throw rejected;
                    throw new ModelAttemptFailure(
                        "OpenAI Responses WebSocket handshake failed"
                            + (
                                socket.HttpStatusCode != 0
                                    ? " (HTTP " + (int)socket.HttpStatusCode + ")."
                                    : "."
                            )
                            + (
                                Foxwarm.Net.EgressCertificateException.Find(error) is { } chain
                                    ? " " + chain.Message
                                    : ""
                            ),
                        "request-error",
                        true,
                        true,
                        null,
                        error,
                        socket.HttpStatusCode != 0
                            ? ModelAttemptFailure.ConfigurationCause((int)socket.HttpStatusCode, "")
                            : null
                    );
                }
                resource.StartPump();
            }
            var lease = resource.Begin(
                Watch(callbacks),
                lifetimeCaller ?? caller,
                watchdog.Finish,
                steering is not null
            );
            using var abortDeadline = deadline.Token.Register(() =>
                resource.Abort(
                    (lifetimeCaller ?? caller).IsCancellationRequested
                        ? "caller-abort"
                        : "attempt-timeout"
                )
            );
            var wire = (JsonObject)body.DeepClone();
            wire.Remove("stream");
            wire.Remove("previous_response_id");
            var input = body["input"] as JsonArray ?? [];
            wire["input"] = new JsonArray(
                input
                    .Skip(matched?.Expected.ItemCount ?? 0)
                    .Select(item => item?.DeepClone())
                    .ToArray()
            );
            if (matched is not null)
            {
                wire["previous_response_id"] = matched.PreviousId;
                wire.Remove("max_output_tokens");
            }
            var envelope = new JsonObject { ["type"] = "response.create" };
            foreach (var (name, value) in wire)
                envelope[name] = value?.DeepClone();
            resource.SessionId = sessionId;
            resource.Purpose = purpose;
            resource.FullItems = input.Count;
            resource.SentItems = input.Count - (matched?.Expected.ItemCount ?? 0);
            resource.ConnectionMode = matched is null ? "fresh" : "reused";
            resource.MarkSent();
            Log(resource, "dispatch", resource.ConnectionMode);
            var encoded = Encoding.UTF8.GetBytes(EcmaJson.Stringify(envelope));
            if (wireSize is not null)
            {
                wireSize.JsonBytes = encoded.Length;
                wireSize.Suffix = matched is not null;
            }
            await resource
                .Socket.SendAsync(
                    encoded.AsMemory(),
                    WebSocketMessageType.Text,
                    WebSocketMessageFlags.EndOfMessage | WebSocketMessageFlags.DisableCompression,
                    deadline.Token
                )
                .ConfigureAwait(false);
            JsonObject response;
            if (steering is null)
                response = await lease
                    .Completion.Task.WaitAsync(deadline.Token)
                    .ConfigureAwait(false);
            else
            {
                response = await steering.ReadAsync(
                    lease.Frames!.Reader,
                    resource.Socket,
                    Watch(callbacks),
                    child =>
                    {
                        watchdog.Restart(inactivityMs);
                        return Watch(child);
                    },
                    body,
                    Clock,
                    (outcome, details) => Log(resource, "steer", outcome, details: details),
                    deadline.Token
                );
                resource.FinishSteeringRead(lease);
                if (steering.Sent)
                {
                    if (!steering.ConfirmedParent)
                        caller.ThrowIfCancellationRequested();
                    resource.Abort("steering-finished");
                    return new WsPendingCompletion(response, _ => { });
                }
            }
            caller.ThrowIfCancellationRequested();
            var responseId = SessionWait.Text(response["id"]);
            if (
                resource.Phase != WsPhase.Pending
                || resource.Socket.State != WebSocketState.Open
                || string.IsNullOrWhiteSpace(responseId)
                || (
                    CompletionsRequestSerializer.Truthy(response["status"])
                    && SessionWait.Text(response["status"]) != "completed"
                )
            )
                throw new IOException(
                    "OpenAI Responses WebSocket returned an incomplete completion or omitted its response id."
                );
            Log(resource, "completion", "response-completed");
            var captured = resource;
            var settled = 0;
            return new WsPendingCompletion(
                response,
                items =>
                {
                    if (Interlocked.Exchange(ref settled, 1) != 0)
                        return;
                    WsPrefix? expected = null;
                    try
                    {
                        if (items is not null)
                            expected = ResponsesWsState.Extend(fingerprint.Final, items);
                    }
                    catch
                    {
                        captured.Abort("replay-failure");
                        throw;
                    }
                    if (
                        items is null
                        || (lifetimeCaller ?? caller).IsCancellationRequested
                        || !captured.Release(lease)
                    )
                    {
                        captured.Abort("finalizer-discard");
                        return;
                    }
                    var now = Clock.GetUtcNow();
                    Release(
                        new Chain(
                            captured,
                            concreteIdentity,
                            connection,
                            fingerprint.Invariant,
                            expected!,
                            responseId.Trim(),
                            matched?.Created ?? now,
                            now
                        ),
                        Settings()
                    );
                }
            );
        }
        catch (Exception error)
        {
            resource?.Abort(
                (lifetimeCaller ?? caller).IsCancellationRequested ? "caller-abort"
                : caller.IsCancellationRequested || deadline.IsCancellationRequested
                    ? "attempt-timeout"
                : "request-failure"
            );
            // The resource observes the original caller before linked attempt callbacks may run.
            if (lifetimeCaller is { IsCancellationRequested: true } original)
                throw new OperationCanceledException(original);
            if (caller.IsCancellationRequested)
                throw new OperationCanceledException(caller);
            if (deadline.IsCancellationRequested)
                throw new TimeoutException("OpenAI Responses WebSocket request timed out.", error);
            // A close frame can interrupt a send, the completion task or a steering read.
            // Preserve the peer's signal for the request owner's size policy in all three cases.
            if (resource?.Socket.CloseStatus == WebSocketCloseStatus.MessageTooBig)
                throw new ModelAttemptFailure(
                    "OpenAI Responses WebSocket closed with code 1009 (Message Too Big).",
                    "request-error",
                    true,
                    true,
                    inner: error
                ) { LimitCode = "1009" };
            throw;
        }
    }

    public async ValueTask DisposeAsync()
    {
        ResponsesWsResource[] all;
        lock (gate)
        {
            disposed = true;
            all = resources.ToArray();
        }
        foreach (var resource in all)
        {
            if (resource.Phase == WsPhase.Idle)
                Close(resource, "pool-clear");
            else
                resource.Abort("shutdown");
        }
        Task[] tasks;
        lock (gate)
            tasks = closing.ToArray();
        await Task.WhenAll(tasks.Concat(all.Select(resource => resource.Pump)))
            .ConfigureAwait(false);
    }
}

internal sealed record WsPendingCompletion(
    JsonObject Response,
    Action<IReadOnlyList<JsonNode?>?> Finalize
);

internal sealed class WsHandshakeHeaders(
    IReadOnlyDictionary<string, string> headers,
    HttpMessageHandler inner,
    bool chatGptPlan
) : DelegatingHandler(inner)
{
    internal ResponsesHttpException? Rejection { get; private set; }

    internal static WsHandshakeHeaders Create(
        IReadOnlyDictionary<string, string> headers,
        Foxwarm.Net.EgressPolicy egress,
        bool chatGptPlan = false
    ) =>
        new(
            headers,
            Foxwarm.Net.EgressHttp.Handler(
                egress,
                Foxwarm.Net.EgressPurpose.Model,
                new Foxwarm.Net.EgressHandlerOptions { UseCookies = false }
            ),
            chatGptPlan
        );

    protected override async Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request,
        CancellationToken token
    )
    {
        foreach (var (name, value) in headers)
        {
            if (
                request.Headers.Any(header =>
                    header.Key.Equals(name, StringComparison.OrdinalIgnoreCase)
                ) || request.Headers.TryAddWithoutValidation(name, value)
            )
                continue;
            request.Content ??= new ByteArrayContent([]);
            request.Content.Headers.Remove(name);
            request.Content.Headers.TryAddWithoutValidation(name, value);
        }
        var response = await base.SendAsync(request, token).ConfigureAwait(false);
        // ClientWebSocket exposes the status, but discards the body that distinguishes
        // an exhausted plan from a transient 429. Capture it before returning the response.
        if (chatGptPlan && (int)response.StatusCode is >= 400 and < 500)
        {
            try
            {
                var body = await Foxwarm.Net.BoundedResponse.ReadTextAsync(
                    response.Content, Foxwarm.Net.BoundedResponse.ErrorBytes, "model", token
                ).ConfigureAwait(false);
                Rejection = new ResponsesHttpException(response.StatusCode, body, false);
            }
            catch
            {
                response.Dispose();
                throw;
            }
        }
        return response;
    }
}
