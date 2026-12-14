using System.Text.Json.Nodes;

namespace Foxwarm.Channels;

internal sealed partial class QQBotChannel
{
    // How long a press may take before the platform is acknowledged anyway; the client shows a
    // spinner until it is.
    private static readonly TimeSpan InteractionAckBound = TimeSpan.FromSeconds(3);

    // INTERACTION_CREATE: a message-button press (type 11) is the callback of a prompt choice.
    // Every message-button and menu press is acknowledged once; only C2C and group presses of
    // our own buttons reach the Router, which decides what the sender may do.
    private async Task InteractionAsync(JsonObject body)
    {
        var eventId = Scalar(body["id"]);
        if (eventId is null)
            return;
        lock (stateGate)
        {
            var key = "INTERACTION_CREATE:" + eventId;
            if (recent.ContainsKey(key))
                return;
            BoundInsert(recent, key, true, 10000);
        }
        var type = Scalar(body["type"]);
        if (type is not ("11" or "12"))
            return;
        var scene = Text(body["scene"]);
        var (conversation, sender) = scene switch
        {
            "group" => (
                Scalar(body["group_openid"]) is { } group ? "group:" + group : null,
                Scalar(body["group_member_openid"])
            ),
            "c2c" => (
                Scalar(body["user_openid"]) is { } user ? "c2c:" + user : null,
                Scalar(body["user_openid"])
            ),
            _ => (null, null),
        };
        if (type != "11" || conversation is null || sender is null)
        {
            await AcknowledgeAsync(eventId, type == "11" ? 1 : 0);
            return;
        }
        var data = Text(body["data"]?["resolved"]?["button_data"]);
        var source = new ExternalChannelContext(
            id,
            "qqbot",
            conversation,
            sender,
            sender,
            text => ReplyToEventAsync(conversation, eventId, text)
        );
        var press = router.HandleExternalPressAsync(source, data);
        ChannelPressResult result;
        try
        {
            result = await press.WaitAsync(InteractionAckBound);
        }
        catch (TimeoutException)
        {
            // Acknowledge receipt now; the reply still reports the outcome.
            await AcknowledgeAsync(eventId, 0);
            result = await press;
            await ReplyAsync(result);
            return;
        }
        await AcknowledgeAsync(
            eventId,
            result.Status switch
            {
                ChannelPressStatus.Applied => 0,
                ChannelPressStatus.Stale => 3,
                ChannelPressStatus.NotAllowed => 4,
                _ => 1,
            }
        );
        await ReplyAsync(result);

        // A decision and an already-settled request are answered in the conversation; a press
        // the sender may not make is only acknowledged.
        Task ReplyAsync(ChannelPressResult outcome) =>
            outcome.Status is ChannelPressStatus.Applied or ChannelPressStatus.Stale
            && outcome.Reply is { } reply
                ? source.Reply(reply)
                : Task.CompletedTask;
    }

    private async Task AcknowledgeAsync(string eventId, int code)
    {
        var expected = Interlocked.Read(ref generation);
        try
        {
            await ApiAsync(
                "/interactions/" + Uri.EscapeDataString(eventId),
                new JsonObject { ["code"] = code },
                lifetime.Token,
                expected: expected,
                method: HttpMethod.Put
            );
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            health.Log(error);
        }
    }

    // The passive reply to an interaction event; it spends no message's passive quota.
    private async Task ReplyToEventAsync(string conversation, string eventId, string text)
    {
        var target = Parse(conversation);
        var expected = Interlocked.Read(ref generation);
        try
        {
            await health.TrackAsync(
                SendingPath,
                () =>
                    SendSceneTextAsync(
                        MessagePath(target),
                        text,
                        null,
                        null,
                        expected,
                        lifetime.Token,
                        eventId
                    ),
                lifetime.Token
            );
        }
        catch (Exception error) when (error is not OperationCanceledException)
        {
            health.Log(error);
        }
    }
}
