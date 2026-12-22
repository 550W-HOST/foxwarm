using System.Diagnostics;
using System.Net;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed class AnthropicMessagesService(
    HttpClient http,
    ResponsesClientOptions options,
    int timeoutMs = 300000,
    Action<string, ResponsesStreamProgress>? progress = null,
    TimeProvider? clock = null,
    bool allowContinuation = false
) : IChatService
{
    private TimeSpan RequestTimeout =>
        options.HardTimeoutMs == 0
            ? Timeout.InfiniteTimeSpan
            : TimeSpan.FromMilliseconds(options.HardTimeoutMs ?? timeoutMs);

    public async Task<ChatResult> ChatAsync(
        string sessionId,
        IReadOnlyList<JsonObject> history,
        CancellationToken cancellationToken
    )
    {
        var body = AnthropicRequestSerializer.BuildRequest(history, options);
        if (options.CompactPrewarm)
            // Keep max_tokens compatible with the normal thinking budget. The first
            // message_start reports input and cache usage; stop reading there.
            body["stream"] = true;
        if (options.AttemptPrepared is not null)
            await options.AttemptPrepared(body).ConfigureAwait(false);
        var thread = options.MessageThread;
        while (true)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var (headers, requestOptions) = Headers(body, thread is not null);
            var wire = thread?.Prepare(body, headers["anthropic-beta"], requestOptions);
            if (thread is not null && wire is null)
            {
                // The full request still belongs to the user (including extraFields).
                // Send it unchanged when its breakpoints exceed the thread limit.
                thread = null;
                continue;
            }
            try
            {
                return await SendAsync(
                        sessionId,
                        history,
                        body,
                        wire ?? body,
                        requestOptions,
                        headers,
                        thread,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            catch (AnthropicMessageThreads.ThreadError error) when (thread is not null)
            {
                if (!thread.Recover(error, out var plain))
                    throw error.Failure;
                if (plain)
                    thread = null;
            }
        }
    }

    private (Dictionary<string, string> Headers, ResponsesClientOptions Options) Headers(
        JsonObject body,
        bool threaded
    )
    {
        var headers = new Dictionary<string, string>
        {
            ["Content-Type"] = "application/json",
            ["anthropic-version"] = "2023-06-01",
            ["anthropic-beta"] = "interleaved-thinking-2025-05-14",
            ["user-agent"] = "foxwarm/" + ProductVersion.Value,
        };
        if (!string.IsNullOrEmpty(options.Token))
            headers["x-api-key"] = options.Token;
        // Reserve this beta at create time: adding it only on the first effort change
        // would break the fixed beta set, even though output_config stays unchanged.
        var effort =
            AnthropicMessageEffort.Uses(body)
            || threaded && MessageEffort.Replays(options, anthropic: true);
        var requestOptions = effort
            ? AnthropicMessageEffort.MergeBetaHeader(headers, options)
            : options;
        if (options.DropMismatchedThinking && AnthropicThinkingBinding.Uses(body))
            requestOptions = AnthropicMessageEffort.MergeBetaHeader(
                headers,
                requestOptions,
                AnthropicThinkingBinding.Beta
            );
        if (threaded)
            requestOptions = AnthropicMessageEffort.MergeBetaHeader(
                headers,
                requestOptions,
                AnthropicMessageThreads.Beta
            );
        return (headers, requestOptions);
    }

    private async Task<ChatResult> SendAsync(
        string sessionId,
        IReadOnlyList<JsonObject> history,
        JsonObject body,
        JsonObject wire,
        ResponsesClientOptions requestOptions,
        Dictionary<string, string> headers,
        AnthropicMessageThreads.Attempt? thread,
        CancellationToken cancellationToken
    )
    {
        var endpoint = new Uri(options.BaseUri.AbsoluteUri.TrimEnd('/') + "/v1/messages");
        using var request = ProviderHttpRequest.Create(endpoint, wire, requestOptions, headers);
        using var activity = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var streaming = body["stream"]!.GetValue<bool>();
        var reasoning = false;
        await using var timer = (clock ?? TimeProvider.System).CreateTimer(
            _ => activity.Cancel(),
            null,
            Timeout.InfiniteTimeSpan,
            Timeout.InfiniteTimeSpan
        );
        void ScheduleInactivity() =>
            timer.Change(
                TimeSpan.FromMilliseconds(
                    reasoning
                        ? Math.Max(options.StreamInactivityTimeoutMs ?? 60000, 600000)
                        : options.StreamInactivityTimeoutMs ?? 60000
                ),
                Timeout.InfiniteTimeSpan
            );
        if (streaming)
            timer.Change(TimeSpan.FromMilliseconds(180000), Timeout.InfiniteTimeSpan);
        else
            activity.CancelAfter(RequestTimeout);
        var watch = Stopwatch.StartNew();
        try
        {
            using var response = await http.SendAsync(
                request,
                HttpCompletionOption.ResponseHeadersRead,
                activity.Token
            );
            if (!streaming)
                activity.CancelAfter(RequestTimeout);
            await using var stream = await response.Content.ReadAsStreamAsync(activity.Token);
            using var registration = activity.Token.Register(() =>
            {
                try
                {
                    stream.Dispose();
                }
                catch { }
            });
            JsonNode? payload;
            double? inputContext = null;
            var responseHeaders = ProviderHttpRequest.ResponseHeaders(response);
            var responseStatus = $"{(int)response.StatusCode} {response.ReasonPhrase}";
            options.Diagnostics?.Response(responseStatus, responseHeaders, null);
            var success = response.StatusCode == HttpStatusCode.OK;
            if (streaming && success)
            {
                await using var decoded = Decode(
                    stream,
                    response.Content.Headers.ContentEncoding.LastOrDefault()
                );
                payload = await AnthropicSseCollector
                    .CollectAsync(
                        decoded,
                        activity.Token,
                        new ResponsesStreamCallbacks
                        {
                            OnProgress = update => progress?.Invoke(sessionId, update),
                            OnDecodedChunk = text => options.Diagnostics?.Chunk(text),
                            OnSseBlock = block => options.Diagnostics?.Block(block),
                            OnMeaningfulProgress = ScheduleInactivity,
                        },
                        active =>
                        {
                            reasoning = active;
                            ScheduleInactivity();
                        },
                        value => inputContext = value,
                        stopAfterStart: options.CompactPrewarm
                    )
                    .ConfigureAwait(false);
            }
            else
            {
                payload = await ReadJsonAsync(
                        stream,
                        success,
                        response.Content.Headers.ContentEncoding.LastOrDefault(),
                        (int)response.StatusCode,
                        thread is not null,
                        activity,
                        cancellationToken
                    )
                    .ConfigureAwait(false);
            }
            cancellationToken.ThrowIfCancellationRequested();
            activity.Token.ThrowIfCancellationRequested();
            options.Diagnostics?.Response(responseStatus, responseHeaders, payload);
            if (options.CompactPrewarm)
                return new ChatResult(null, AnthropicCanonicalConverter.Usage(payload));
            var assistant = AnthropicCanonicalConverter.ConvertAssistant(
                payload,
                options.ConcreteModelId,
                DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                watch.Elapsed.TotalMilliseconds
            );
            var responseBody = payload as JsonObject;
            var paused = SessionWait.Text(responseBody?["stop_reason"]) == "pause_turn";
            if (paused && !allowContinuation)
                throw new ModelAttemptFailure(
                    "Anthropic paused hosted web search. This single-request operation cannot continue pause_turn; use a Session turn.",
                    "response-error",
                    false,
                    false
                );
            if (
                paused
                && (
                    !AnthropicRequestSerializer.HasSearchTool(body)
                    || assistant is null
                    || (assistant?["parts"] as JsonArray)?.Any(part =>
                        part?["functionCall"] is not null
                    ) == true
                )
            )
                throw new ModelAttemptFailure(
                    "Anthropic pause_turn requires hosted web search and no pending client tools.",
                    "response-error",
                    false,
                    false
                );
            var hasSearchContent =
                (responseBody?["content"] as JsonArray)
                    ?.OfType<JsonObject>()
                    .Any(block =>
                        SessionWait.Text(block["type"]) == "web_search_tool_result"
                        || SessionWait.Text(block["type"]) == "server_tool_use"
                            && SessionWait.Text(block["name"]) == "web_search"
                    ) == true;
            var usage = AnthropicCanonicalConverter.Usage(payload);
            if (
                usage is not null
                && usage["contextTokens"] is null
                && (
                    hasSearchContent
                    || SessionWait.Number(
                        responseBody?["usage"]?["server_tool_use"]?["web_search_requests"]
                    ) > 0
                )
            )
            {
                // SSE starts with an exact input context, including prior encrypted
                // results. Only this response's new content needs estimating then.
                var context = inputContext is not null
                    ? (assistant is null ? [] : new[] { assistant })
                    : (assistant is null ? history : history.Append(assistant).ToArray());
                var systemText =
                    SessionWait.Text(body["system"])
                    ?? string.Join(
                        "\n",
                        (body["system"] as JsonArray ?? [])
                            .OfType<JsonObject>()
                            .Select(block => SessionWait.Text(block["text"]) ?? "")
                    );
                usage["contextTokens"] =
                    (
                        inputContext
                        ?? (double)CompactCandidateBuilder.Tokens(systemText)
                            + CompactCandidateBuilder.Tokens(body["tools"]?.ToJsonString() ?? "")
                    )
                    + HostedSearchSources
                        .Project(context)
                        .Sum(row => Foxwarm.Images.ImageTokenEstimate.Message(row).Tokens);
                usage["contextTokensSource"] = inputContext is null
                    ? "estimated"
                    : "reported-input-plus-estimate";
            }
            if (assistant is not null && usage is not null)
                assistant["__meta"]!["usage"] = usage.DeepClone();
            if (
                options.DisallowEmptyResponse
                && !paused
                && (
                    assistant is null
                    || !hasSearchContent && !OpenAIHttp.HasMeaningfulAssistant(assistant)
                )
            )
                throw ModelAttemptFailure.Empty(
                    AnthropicCanonicalConverter.StopReason(payload) is null ? null : ModelStop.MaxTokens
                );
            return new ChatResult(assistant, usage)
            {
                HistoryAppend = thread?.Completion(
                    body,
                    responseBody,
                    assistant,
                    options,
                    cancellationToken
                ),
                ContinueTurn = paused,
                ProviderContinuationPending =
                    paused
                    || allowContinuation
                        && SessionWait.Text(responseBody?["stop_reason"]) == "tool_use"
                        && AnthropicSearchHistory.HasPendingCalls(responseBody),
                FinishReason = SessionWait.Text(responseBody?["stop_reason"]) switch
                {
                    "end_turn" or "stop_sequence" => "stop",
                    "tool_use" => "tool_call",
                    "max_tokens" or "model_context_window_exceeded" => "length",
                    var other => other,
                },
                TruncatedStopReason = AnthropicCanonicalConverter.StopReason(payload),
            };
        }
        catch (Exception error)
            when (activity.IsCancellationRequested
                && !cancellationToken.IsCancellationRequested
                && error is OperationCanceledException or IOException or ObjectDisposedException
            )
        {
            throw new TimeoutException(
                streaming
                    ? "Anthropic streaming request timed out while waiting for model output activity."
                    : "Anthropic request timed out while waiting for headers or body bytes."
            );
        }
        catch (Exception error)
            when (cancellationToken.IsCancellationRequested
                && error is IOException or ObjectDisposedException
            )
        {
            throw new OperationCanceledException(
                "Anthropic request was cancelled.",
                error,
                cancellationToken
            );
        }
    }

    private static Stream Decode(Stream stream, string? encoding) =>
        encoding switch
        {
            "gzip" => new System.IO.Compression.GZipStream(
                stream,
                System.IO.Compression.CompressionMode.Decompress,
                leaveOpen: true
            ),
            "br" => new System.IO.Compression.BrotliStream(
                stream,
                System.IO.Compression.CompressionMode.Decompress,
                leaveOpen: true
            ),
            "deflate" => new System.IO.Compression.ZLibStream(
                stream,
                System.IO.Compression.CompressionMode.Decompress,
                leaveOpen: true
            ),
            _ => stream,
        };

    private async Task<JsonNode?> ReadJsonAsync(
        Stream stream,
        bool success,
        string? encoding,
        int statusCode,
        bool threaded,
        CancellationTokenSource activity,
        CancellationToken cancellationToken
    )
    {
        using var decoded = Decode(stream, encoding);
        using var buffer = new MemoryStream();
        var bytes = new byte[8192];
        var limit = success ? 32 * 1024 * 1024 : Net.BoundedResponse.ErrorBytes;
        while (true)
        {
            var count = await decoded.ReadAsync(bytes, activity.Token);
            if (count == 0) break;
            if (buffer.Length + count > limit)
                throw Net.BoundedResponse.TooLarge("model", "body", limit);
            activity.CancelAfter(RequestTimeout);
            buffer.Write(bytes, 0, count);
        }
        cancellationToken.ThrowIfCancellationRequested();
        activity.Token.ThrowIfCancellationRequested();
        var text = Encoding.UTF8.GetString(buffer.GetBuffer(), 0, (int)buffer.Length);
        if (text.StartsWith('\uFEFF'))
            text = text[1..];
        if (!success)
        {
            var diagnostic = ModelAttemptFailure.DiagnosticBody(text);
            options.Diagnostics?.ResponseBody(
                JsonValue.Create(diagnostic.Body),
                diagnostic.Truncated
            );
            if (
                threaded && AnthropicMessageThreads.ThreadError.Parse(statusCode, text) is { } error
            )
                throw error;
            throw ModelAttemptFailure.Http(statusCode, text);
        }
        try
        {
            return JsonNode.Parse(text);
        }
        catch (JsonException)
        {
            return JsonValue.Create(text);
        } // Fixed Axios silently retains non-JSON response text.
    }
}
