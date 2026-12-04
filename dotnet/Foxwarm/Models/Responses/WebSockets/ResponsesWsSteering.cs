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
    Func<IReadOnlyList<JsonObject>, JsonArray> Project,
    Func<string> ParentRequestId,
    Func<ChatResult, SteeredInputs, JsonObject, Task> StartSuccessor
);

// One reader and one writer on the default lane. A control event never terminates another
// response or starts a competing create. The caller consumes terminal parents individually.
internal sealed class ResponsesWsSteering(
    SteeringRequest request,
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
        Task<bool>? arrival = null;
        Task<JsonObject>? frame = null;
        bool NeedsOrdinaryContinuation(JsonObject parent) =>
            !request.SettingsUnchanged()
            || request.NeedsSafePoint(
                new ChatResult(
                    null,
                    ResponsesCanonicalConverter.BuildUsage(parent["usage"] as JsonObject)
                )
            );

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
                    arrival is not null
                    && (arrival.IsCompleted || await Task.WhenAny(frame, arrival) == arrival)
                )
                {
                    await arrival;
                    arrival = null;
                    batch = await request.Owner.SendAsync(
                        async messages =>
                        {
                            sentInput = request.Project(messages);
                            var steer = new JsonObject
                            {
                                ["type"] = "response.steer",
                                ["previous_response_id"] = id,
                                ["input"] = sentInput.DeepClone(),
                            };
                            await socket.SendAsync(
                                Encoding.UTF8.GetBytes(EcmaJson.Stringify(steer)).AsMemory(),
                                WebSocketMessageType.Text,
                                WebSocketMessageFlags.EndOfMessage
                                    | WebSocketMessageFlags.DisableCompression,
                                token
                            );
                            Sent = true;
                        },
                        request.SettingsUnchanged,
                        token
                    );
                    Log("sent");
                    if (batch is null)
                        arrival = request.Owner.NextAsync(window.Token).AsTask();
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
                        arrival = request
                            .Owner.NextAsync(window.Token, checkExisting: true)
                            .AsTask();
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
                    arrival = null;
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
                arrival = null;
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
            window.Cancel();
        }
    }
}
