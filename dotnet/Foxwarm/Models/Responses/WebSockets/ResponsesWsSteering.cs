using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed record SteeringRequest(
    SessionSteering Owner,
    Func<bool> SettingsUnchanged,
    Func<ChatResult, bool> NeedsSafePoint,
    Func<IReadOnlyList<JsonObject>, IReadOnlyList<JsonObject>> PrepareInput,
    Func<string> ParentRequestId,
    Func<ChatResult, SteeredInputs, JsonObject, TextRedactionStats?, Task> StartSuccessor
)
{
    // The installed semantic wrapper transforms request-owned slots before WS serialization.
    internal Func<
        IReadOnlyList<JsonObject>,
        CancellationToken,
        Task<bool>
    >? RedactInput { get; init; }
}

// One reader and one writer on the default lane. A control event never terminates another
// response or starts a competing create. The caller consumes terminal parents individually.
internal sealed class ResponsesWsSteering(
    SteeringRequest request,
    string modelId,
    Func<JsonObject, SteeredInputs, JsonObject, Task<ResponsesStreamCallbacks>> next
)
{
    internal bool Sent { get; private set; }
    internal bool ConfirmedParent { get; private set; }

    internal async Task<JsonObject> ReadAsync(
        ChannelReader<JsonObject> frames,
        ClientWebSocket socket,
        ResponsesStreamCallbacks initial,
        Func<ResponsesStreamCallbacks, ResponsesStreamCallbacks> watch,
        JsonObject semantic,
        TimeProvider clock,
        Action<string, JsonObject> log,
        CancellationToken token
    )
    {
        using var window = CancellationTokenSource.CreateLinkedTokenSource(token);
        var accumulator = new ResponsesEventAccumulator(initial);
        JsonObject? context = null;
        string? id = null,
            accepted = null;
        SteeredInputs? batch = null;
        JsonArray? sentInput = null;
        JsonObject? terminal = null;
        long terminalAt = 0;
        Task<(SteeredInputs Batch, JsonArray Input)?>? candidate = null;
        Task<JsonObject>? frame = null;
        bool NeedsOrdinaryContinuation(JsonObject parent) =>
            !request.SettingsUnchanged()
            || request.NeedsSafePoint(
                new ChatResult(
                    null,
                    ResponsesCanonicalConverter.BuildUsage(parent["usage"] as JsonObject)
                )
            );

        async Task<(SteeredInputs, JsonArray)?> PrepareNextAsync(bool checkExisting)
        {
            // Reading the active response and editing its queue must remain possible while
            // an optional remote detector runs. Only the concrete send uses the save lane.
            while (await request.Owner.NextAsync(window.Token, checkExisting))
            {
                checkExisting = false;
                if (!request.SettingsUnchanged() || request.Owner.Candidate() is not { } queued)
                    continue;
                var rows = request.PrepareInput(queued.Messages);
                if (
                    request.RedactInput is not null
                    && !await request.RedactInput(rows, window.Token)
                )
                    return null;
                return (queued, ResponsesRequestSerializer.ConvertHistoryWithImages(rows, modelId));
            }
            return null;
        }

        async Task CloseWindowAsync()
        {
            if (candidate is null)
                return;
            window.Cancel();
            try
            {
                await candidate;
            }
            catch (OperationCanceledException) when (window.IsCancellationRequested) { }
            candidate = null;
        }

        void Log(string outcome, string? code = null)
        {
            if (batch is null)
                return;
            var parent = request.ParentRequestId();
            var fields = new JsonObject
            {
                ["parentRequestId"] = parent,
                ["parentResponseId"] = id,
                ["queueItemIds"] = new JsonArray(
                    batch
                        .Items.Select(
                            (item, index) =>
                                (JsonNode?)(item.ClientMessageId ?? $"{parent}:{index + 1}")
                        )
                        .ToArray()
                ),
            };
            if (code is not null)
                fields["code"] = code;
            log(outcome, fields);
        }
        try
        {
            while (true)
            {
                frame ??= frames.ReadAsync(token).AsTask();
                if (
                    candidate is not null
                    && !frame.IsCompleted
                    && await Task.WhenAny(frame, candidate) == candidate
                )
                {
                    var ready = await candidate;
                    candidate = null;
                    if (ready is not { } prepared)
                        continue; // A redaction failure leaves delivery to the safe point.
                    batch = await request.Owner.SendAsync(
                        prepared.Batch,
                        async () =>
                        {
                            var steer = new JsonObject
                            {
                                ["type"] = "response.steer",
                                ["previous_response_id"] = id,
                                ["input"] = prepared.Input.DeepClone(),
                            };
                            await socket.SendAsync(
                                Encoding.UTF8.GetBytes(EcmaJson.Stringify(steer)).AsMemory(),
                                WebSocketMessageType.Text,
                                WebSocketMessageFlags.EndOfMessage
                                    | WebSocketMessageFlags.DisableCompression,
                                token
                            );
                            sentInput = prepared.Input;
                            Sent = true;
                        },
                        request.SettingsUnchanged,
                        token
                    );
                    Log("sent");
                    if (batch is null)
                        candidate = PrepareNextAsync(checkExisting: true);
                    continue;
                }
                if (terminal is not null)
                {
                    var remaining = TimeSpan.FromMinutes(1) - clock.GetElapsedTime(terminalAt);
                    if (remaining <= TimeSpan.Zero || token.IsCancellationRequested)
                        return terminal;
                    await frame.WaitAsync(remaining, clock, token);
                }
                var e = await frame;
                frame = null;
                var type = SessionWait.Text(e["type"]);
                if (type == "response.created" && e["response"] is JsonObject created)
                {
                    if (id is not null)
                    {
                        if (
                            terminal is null
                            || batch is null
                            || accepted is null
                            || created["id"] is null
                            || SessionWait.Text(created["id"]) == id
                            || (
                                SessionWait.Text(created["previous_response_id"]) is string previous
                                && previous != id
                            )
                        )
                            throw new IOException("Unexpected Responses WebSocket successor.");
                        // The owner can refresh its prompt or finish a compact plan while
                        // the completed parent is waiting for this successor.
                        if (token.IsCancellationRequested || NeedsOrdinaryContinuation(terminal))
                            return terminal;
                        var parent = terminal;
                        terminal = null;
                        ConfirmedParent = false;
                        context ??= (JsonObject)semantic.DeepClone();
                        Log("successor-created");
                        var input = context["input"]!.AsArray();
                        foreach (
                            var item in (parent["output"] as JsonArray ?? []).Concat(sentInput!)
                        )
                            input.Add(item?.DeepClone());
                        accumulator = new ResponsesEventAccumulator(
                            watch(await next(parent, batch, context))
                        );
                        batch = null;
                        accepted = null;
                        sentInput = null;
                    }
                    id =
                        SessionWait.Text(created["id"])
                        ?? throw new IOException("Response omitted its id.");
                    if (request.Owner.CanSteer)
                        candidate = PrepareNextAsync(checkExisting: true);
                    continue;
                }
                if (
                    type == "response.steer.accepted"
                    && batch is not null
                    && SessionWait.Text(e["steer"]?["previous_response_id"]) == id
                )
                {
                    accepted =
                        SessionWait.Text(e["steer"]?["id"])
                        ?? throw new IOException("Steering acknowledgement omitted its id.");
                    Log("accepted");
                    continue;
                }
                if (
                    batch is not null
                    && (
                        (
                            type == "response.steer.failed"
                            && SessionWait.Text(e["steer"]?["previous_response_id"]) == id
                            && (accepted is null || accepted == SessionWait.Text(e["steer"]?["id"]))
                        )
                        || (
                            type == "error"
                            && SessionWait
                                .Text(e["error"]?["message"])
                                ?.Contains(
                                    "unsupported websocket request type: response.steer",
                                    StringComparison.OrdinalIgnoreCase
                                ) == true
                        )
                    )
                )
                {
                    Log(
                        "failed",
                        SessionWait.Text(e["error"]?["code"])
                            ?? (type == "error" ? "unsupported_request_type" : "unknown")
                    );
                    batch = null;
                    accepted = null;
                    if (terminal is not null)
                        return terminal;
                    continue;
                }
                if (
                    type == "response.function_call_arguments.delta"
                    || (
                        type == "response.output_item.added"
                        && SessionWait.Text(e["item"]?["type"]) == "function_call"
                    )
                )
                    await CloseWindowAsync();
                if (terminal is not null)
                {
                    if (type is "error" or "response.failed" or "response.error")
                        return terminal;
                    continue;
                }
                accumulator.Consume(e, allowSteered: batch is not null);
                if (!accumulator.HasCompletedResponse)
                    continue;
                terminal = accumulator.CompleteAtEof();
                await CloseWindowAsync();
                // With outstanding custom calls the server needs an explicit create. Closing
                // before sending their results keeps our canonical call/result/input order.
                if (batch is null)
                    return terminal;
                terminalAt = clock.GetTimestamp();
                ConfirmedParent = true;
                // The ordinary continuation consumes the correction and performs threshold
                // maintenance, including the mandatory context-limit fence, before a new request.
                if (NeedsOrdinaryContinuation(terminal))
                    return terminal;
                if (
                    (terminal["output"] as JsonArray ?? []).Any(item =>
                        SessionWait.Text(item?["type"]) == "function_call"
                    )
                )
                {
                    Log(accepted is null ? "unanswered" : "waiting-for-tool");
                    batch = null;
                    return terminal;
                }
                if (SessionWait.Text(terminal["id"]) != id)
                    throw new IOException("Unexpected steering parent id.");
            }
        }
        catch (Exception error)
            when (terminal is not null
                && error is ChannelClosedException or OperationCanceledException or TimeoutException
            )
        {
            // The parent's result was observed. Closing loses the queued server input;
            // the local queue and existing Stop/dequeue path decide what happens next.
            return terminal;
        }
        finally
        {
            if (batch is not null)
                Log(accepted is null ? "unanswered" : "no-successor");
            await CloseWindowAsync();
        }
    }
}
