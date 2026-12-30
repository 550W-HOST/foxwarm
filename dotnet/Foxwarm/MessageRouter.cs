using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm;

internal sealed record ChannelContext(string SessionId, string Platform);

internal sealed record ChannelMessage(
    string Text,
    string? ClientMessageId,
    IReadOnlyList<JsonObject>? Parts = null,
    string? ControlRequestId = null,
    // Who sent WebUI input: the administrator or a scoped identity. Administrator-only evidence.
    JsonObject? Sender = null,
    long? ReceivedAt = null,
    JsonObject? Author = null
);

internal sealed record MessageRouteResult(int Status, object Value);

/// <summary>Supported Main-local ingress. Channels validate their wire DTO, this owner handles commands and admission.</summary>
internal sealed partial class MessageRouter(SessionRuntime runtime)
{
    public async Task<MessageRouteResult> HandleMessageAsync(
        ChannelContext context,
        ChannelMessage message,
        SessionOwner? attachmentOwner = null,
        Action? beforeAdmission = null,
        QueueDelivery delivery = QueueDelivery.Now,
        WebSend? send = null,
        JsonObject? notify = null
    )
    {
        var receivedAt = message.ReceivedAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (TryReadCommand(message.Text, out var commandName, out var rawArgs))
        {
            if (delivery != QueueDelivery.Now)
                throw new InvalidDataException("Session commands are sent without a delivery mode.");
            return await HandleWebCommandAsync(context, message, commandName, rawArgs, attachmentOwner);
        }
        if (attachmentOwner is null && await runtime.GetOwnerAsync(context.SessionId) is null)
            throw new InvalidDataException("Session not found.");
        var parts = message.Parts ?? [new JsonObject { ["text"] = message.Text }];
        var item = new QueueItem(
            QueueItemType.User,
            SessionBoundary.ChannelInput(parts, context.Platform, runtime.Manager.Clock.Zone, message.Author,
                notify is null ? null : NotifiedSessions.SourceNote),
            ClientMessageId: message.ClientMessageId,
            OpenFields: InputSender.With(
                new JsonObject { ["userInput"] = true, ["receivedAt"] = receivedAt },
                message.Sender,
                message.Author
            )
        );
        if (notify is not null)
            item.OpenFields![NotifiedSessions.Field] = notify;
        if (attachmentOwner is null)
            await runtime.SubmitAndRunAsync(context.SessionId, item, delivery);
        else if (!await runtime.SubmitAndRunAsync(attachmentOwner, item, beforeAdmission, delivery, send))
            return new(202, new JsonObject { ["accepted"] = true, ["sendScope"] = send!.Scope });
        runtime.Manager.Overview.InputAdmitted(
            attachmentOwner?.Id ?? context.SessionId,
            context.Platform,
            SessionWait.Text(message.Sender?["kind"]) == "identity"
                ? SessionWait.Text(message.Sender!["id"])
                : null
        );
        if (send is not null) return new(202, new JsonObject { ["accepted"] = true, ["sendScope"] = send.Scope });
        return new(
            202,
            new JsonObject
            {
                ["accepted"] = true,
                ["note"] = "Queue save attempted; durable completion is not guaranteed.",
            }
        );
    }
}
