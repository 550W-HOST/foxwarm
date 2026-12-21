using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed class CompletionsChatService(
    HttpClient http,
    ResponsesClientOptions options,
    string reasoningField,
    string promptCacheKey,
    Action<string, ResponsesStreamProgress>? progress = null
) : IChatService
{
    public async Task<ChatResult> ChatAsync(
        string sessionId,
        IReadOnlyList<JsonObject> history,
        CancellationToken cancellationToken
    )
    {
        var body = CompletionsRequestSerializer.BuildRequest(
            history,
            options,
            reasoningField,
            promptCacheKey
        );
        if (options.CompactPrewarm)
        {
            if (body.ContainsKey("max_completion_tokens"))
            {
                body.Remove("max_tokens");
                body["max_completion_tokens"] = 1;
            }
            else
                body["max_tokens"] = 1;
        }
        if (options.AttemptPrepared is not null)
            await options.AttemptPrepared(body).ConfigureAwait(false);
        var endpoint = new Uri(
            options.BaseUri.ToString().TrimEnd('/') + "/chat/completions",
            UriKind.Absolute
        );
        var refused = false;
        var completed = await OpenAIHttp
            .RequestAsync(
                http,
                endpoint,
                body,
                options,
                sessionId,
                progress,
                "foxwarm/" + ProductVersion.Value,
                (stream, token, callbacks) =>
                    CompletionsSseCollector.CollectAsync(stream, token, callbacks, () => refused = true),
                cancellationToken
            )
            .ConfigureAwait(false);
        if (options.CompactPrewarm)
            return new ChatResult(null, CompletionsCanonicalConverter.Usage(completed.Payload));
        var assistant = CompletionsCanonicalConverter.ConvertAssistant(
            completed.Payload,
            options.ConcreteModelId,
            completed.CompletedAt,
            completed.DurationMs
        );
        var reason = SessionWait.Text(completed.Payload["choices"]?[0]?["finish_reason"]);
        ModelStop? stop = refused || reason == "content_filter" ? ModelStop.Refusal
            : reason == "length" ? ModelStop.MaxTokens : null;
        if (options.DisallowEmptyResponse && !OpenAIHttp.HasMeaningfulAssistant(assistant))
            throw ModelAttemptFailure.Empty(stop);
        return new ChatResult(assistant)
        {
            Stop = stop,
            FinishReason = reason switch
            {
                "tool_calls" or "function_call" => "tool_call",
                var other => other,
            },
        };
    }
}
