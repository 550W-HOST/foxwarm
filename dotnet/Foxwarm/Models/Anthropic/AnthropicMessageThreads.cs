using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

// Shared by Sessions, but a rejection applies only to the concrete leaf configuration.
internal sealed class AnthropicThreadAvailability
{
    private readonly Dictionary<string, string> disabled = [];

    private static string Configuration(ConcreteHostModel leaf)
    {
        var fields = (JsonObject)leaf.Configuration.DeepClone();
        fields.Remove("models"); // The provider's list includes unrelated sibling leaves.
        return ModelRoutingFingerprint.Hash(fields);
    }

    internal bool Allows(ConcreteHostModel leaf)
    {
        lock (disabled)
        {
            if (!disabled.TryGetValue(leaf.Key, out var configuration))
                return true;
            if (configuration == Configuration(leaf))
                return false;
            disabled.Remove(leaf.Key);
            return true;
        }
    }

    internal void Disable(ConcreteHostModel leaf, string code)
    {
        var configuration = Configuration(leaf);
        lock (disabled)
        {
            if (disabled.GetValueOrDefault(leaf.Key) == configuration)
                return;
            disabled[leaf.Key] = configuration;
        }
        MainLog.Diagnostic($"Anthropic message threads disabled for {leaf.Key}: {code}.");
    }
}

// One request owner per Session. Taking the previous completion before preparation makes a
// failed or interrupted ordinary attempt consume it; detached requests never take this slot.
internal sealed class AnthropicMessageThreads(
    AnthropicThreadAvailability availability,
    TimeProvider? clock = null
)
{
    internal const string Beta = "message-threads-2026-08-12";
    private readonly TimeProvider time = clock ?? TimeProvider.System;
    private Chain? next;

    internal sealed record Chain(
        string Session,
        string CacheKey,
        string Leaf,
        string Fixed,
        int Count,
        string Prefix,
        string Id,
        bool Paused,
        bool Replayed,
        long Completed,
        CancellationToken Caller
    );

    internal Attempt? Begin(ConcreteHostModel leaf, string session, string cacheKey)
    {
        var previous = Interlocked.Exchange(ref next, null);
        if (
            !availability.Allows(leaf)
            || !ModelRoutingFingerprint.True(leaf.Configuration["messageThreads"])
        )
            return null;
        if (
            previous is not null
            && (
                previous.Session != session
                || previous.CacheKey != cacheKey
                || previous.Leaf != leaf.Key
            )
        )
            previous = null;
        return new(this, availability, leaf, session, cacheKey, previous);
    }

    internal sealed class Attempt(
        AnthropicMessageThreads owner,
        AnthropicThreadAvailability availability,
        ConcreteHostModel leaf,
        string session,
        string cacheKey,
        Chain? previous
    )
    {
        private string invariant = "";
        private string? replayCause;

        internal JsonObject? Prepare(
            JsonObject body,
            string betas,
            ResponsesClientOptions requestOptions
        )
        {
            if (body["messages"] is not JsonArray messages)
                return null;
            invariant = Fingerprint(body, betas, requestOptions);
            if (
                previous is not null
                && (
                    previous.Fixed != invariant
                    || previous.Caller.IsCancellationRequested
                    || owner.time.GetElapsedTime(previous.Completed) >= TimeSpan.FromMinutes(5)
                    || messages.Count < previous.Count
                    || previous.Paused != (messages.Count == previous.Count)
                    || Prefix(messages.Take(previous.Count)) != previous.Prefix
                )
            )
                previous = null;
            var skip = previous?.Count ?? 0;
            if (Breakpoints(body, messages.Skip(skip)) > 4)
                return null;
            var wire = new JsonObject();
            foreach (var (key, value) in body)
            {
                if (previous is not null && key is "system" or "tools")
                    continue;
                wire[key] =
                    previous is not null && key == "messages"
                        ? new JsonArray(
                            messages.Skip(skip).Select(item => item?.DeepClone()).ToArray()
                        )
                        : value?.DeepClone();
            }
            wire["thread"] = previous is null
                ? new JsonObject { ["type"] = "create" }
                : new JsonObject { ["type"] = "continue", ["previous_message_id"] = previous.Id };
            MainLog.Diagnostic(
                new JsonObject
                {
                    ["providerType"] = "anthropic",
                    ["sessionId"] = session,
                    ["modelId"] = leaf.Key,
                    ["boundary"] = "dispatch",
                    ["thread"] = previous is null ? "create" : "continue",
                    ["fullMessages"] = messages.Count,
                    ["sentMessages"] = messages.Count - skip,
                    ["replayCause"] = replayCause,
                }.ToJsonText()
            );
            return wire;
        }

        internal bool Recover(ThreadError error, out bool plain)
        {
            plain =
                error.Code == "thread_unsupported_request"
                || previous is { Replayed: true } && error.Code == "thread_not_found";
            if (plain)
                availability.Disable(leaf, error.Code);
            else if (previous is null)
                return false;
            else if (error.Code == "thread_fingerprint_mismatch")
                MainLog.Diagnostic(
                    $"Anthropic message thread fingerprint mismatch for {leaf.Key}; replaying the full request."
                );
            previous = null;
            replayCause = error.Code;
            return true;
        }

        internal HistoryAppendFinalizer? Completion(
            JsonObject body,
            JsonObject? response,
            JsonObject? assistant,
            ResponsesClientOptions options,
            CancellationToken caller
        )
        {
            if (
                assistant is null
                || response is null
                || SessionWait.Text(response["id"]) is not { Length: > 0 } id
                || SessionWait.Text(response["stop_reason"]) is not { Length: > 0 } reason
                || reason == "refusal"
                || (response["usage"]?["iterations"] as JsonArray)
                    ?.OfType<JsonObject>()
                    .Any(item => SessionWait.Text(item["type"]) == "fallback_message") == true
            )
                return null;
            var messages = body["messages"]!.AsArray();
            var completed = owner.time.GetTimestamp();
            // Hash the response as our next full request would render it, including the
            // same-role merge when a resumed pause ends in two consecutive assistant rows.
            return new(rows =>
            {
                if (rows is not { Count: 1 } || caller.IsCancellationRequested)
                    return;
                // The redaction wrapper supplies the accepted row with the provider-form
                // assistant parts substituted back in. An edited append can't extend an ID.
                var row = rows[0];
                if (!JsonNode.DeepEquals(row["parts"], assistant["parts"]))
                    return;
                var appended = AnthropicRequestSerializer.ConvertHistory(
                    ConcreteRequestHistory.Prepare(
                        rows,
                        options.ConcreteModelId,
                        options.HistoryCompatibility
                    ),
                    options.BaseUri,
                    options.ConcreteModelId,
                    options.HistoryCompatibility
                );
                if (appended.Count != 1 || appended[0] is not JsonObject reply)
                    return;
                var count = messages.Count;
                if (
                    messages.LastOrDefault() is JsonObject last
                    && SessionWait.Text(last["role"]) == "assistant"
                )
                {
                    reply["content"] = AnthropicRequestSerializer.MergeContent(
                        last["content"],
                        reply["content"]
                    );
                    count--;
                }
                var chain = new Chain(
                    session,
                    cacheKey,
                    leaf.Key,
                    invariant,
                    count + 1,
                    Prefix(messages.Take(count).Append(reply)),
                    id,
                    reason == "pause_turn",
                    replayCause is not null,
                    completed,
                    caller
                );
                Interlocked.Exchange(ref owner.next, chain);
            });
        }
    }

    private static string Prefix(IEnumerable<JsonNode?> messages)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        foreach (var item in messages)
        {
            hash.AppendData(Encoding.UTF8.GetBytes(item?.ToJsonText() ?? "null"));
            hash.AppendData([0]); // A literal NUL cannot occur in JSON text.
        }
        return Convert.ToHexString(hash.GetHashAndReset());
    }

    private static string Fingerprint(JsonObject body, string betas, ResponsesClientOptions options)
    {
        var fields = new JsonObject
        {
            ["endpoint"] = options.BaseUri.AbsoluteUri,
            ["x-api-key"] = options.Token,
            ["betas"] = string.Join(',', betas.Split(',').Order(StringComparer.Ordinal)),
            ["fallbacksPresent"] = body.ContainsKey("fallbacks"),
        };
        foreach (var (header, value) in options.ExtraHeaders ?? [])
            if (header.ToLowerInvariant() is "x-api-key" or "authorization")
                fields[header.ToLowerInvariant()] = value?.ToString();
        foreach (
            var key in new[]
            {
                "model",
                "tool_choice",
                "thinking",
                "mcp_servers",
                "context_management",
                "output_config",
                "cache_control",
                "system",
                "tools",
            }
        )
            if (body.ContainsKey(key))
                fields[key] = body[key]?.DeepClone();
        if (fields["mcp_servers"] is JsonArray servers)
            foreach (var server in servers.OfType<JsonObject>())
                server.Remove("authorization_token");
        if (body["container"] is JsonObject container && container.ContainsKey("skills"))
            fields["skills"] = container["skills"]?.DeepClone();
        return Prefix([fields]);
    }

    private static int Breakpoints(JsonObject full, IEnumerable<JsonNode?> sent)
    {
        // Stored tools and system breakpoints count on every request. Only newly sent
        // message blocks count; arbitrary tool schemas and tool input are user data.
        static int Blocks(JsonNode? node)
        {
            if (node is not JsonArray blocks)
                return 0;
            var count = 0;
            foreach (var block in blocks.OfType<JsonObject>())
            {
                if (block["cache_control"] is not null)
                    count++;
                if (SessionWait.Text(block["type"]) == "tool_result")
                    count += Blocks(block["content"]);
                if (
                    block["source"] is JsonObject source
                    && SessionWait.Text(source["type"]) == "content"
                )
                    count += Blocks(source["content"]);
            }
            return count;
        }
        return (full["cache_control"] is null ? 0 : 1)
            + Blocks(full["tools"])
            + Blocks(full["system"])
            + sent.OfType<JsonObject>().Sum(message => Blocks(message["content"]));
    }

    internal sealed class ThreadError(string code, ModelAttemptFailure failure) : Exception(code)
    {
        internal string Code => Message;
        internal ModelAttemptFailure Failure => failure;

        internal static ThreadError? Parse(int status, string text)
        {
            if (status is not (400 or 404))
                return null;
            try
            {
                var error = (JsonNode.Parse(text) as JsonObject)?["error"] as JsonObject;
                var code = SessionWait.Text((error?["details"] as JsonObject)?["error_code"]);
                if (
                    status == 404 && code == "thread_not_found"
                    || status == 400
                        && code
                            is "thread_already_continued"
                                or "thread_continue_in_flight"
                                or "thread_fingerprint_mismatch"
                                or "thread_unsupported_request"
                )
                    return new(code, ModelAttemptFailure.Http(status, text));
            }
            catch (JsonException) { }
            return null;
        }
    }
}
