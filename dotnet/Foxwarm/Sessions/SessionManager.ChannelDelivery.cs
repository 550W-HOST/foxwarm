using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal async Task<JsonObject> SendToChannelAsync(
        SessionOwner owner,
        JsonObject args,
        CancellationToken token
    )
    {
        ToolRegistry.Keys(args, ["channelTargetId", "message"]);
        var target = ToolRegistry.Text(args, "channelTargetId");
        var message = ToolRegistry.Text(args, "message");
        if (string.IsNullOrEmpty(target) || string.IsNullOrEmpty(message))
            throw new InvalidDataException("send_to_channel requires channelTargetId and message.");
        await AuthorizeToolAsync(
            owner,
            new("send_to_channel", "builtin", "send_to_channel", args),
            null,
            token
        );
        using var admission = BeginOwnerMutation(owner);
        owner.Entry.RequireIdentityAuthority();
        if (!IsCurrentOwner(owner))
            throw new InvalidOperationException("Channel source Session is no longer current.");
        await ChannelRegistry.SendAsync(target, message, token);
        return new JsonObject { ["output"] = $"Message sent to channel target `{target}`" };
    }

    internal void BroadcastTransientText(SessionOwner owner, string text)
    {
        // Source broadcast options contain only excludePlatforms; no final/parse-mode/progress decoration.
        foreach (var (_, conversation, channel) in AutomaticTargets(owner.Id))
            _ = Foxwarm.Channels.ChannelProgress.BestEffortAsync(
                value => channel.Send(conversation, value, new(), CancellationToken.None),
                text
            );
    }

    // Offers a pending question or approval to the normal attachments: a channel with a prompt
    // hook receives the prompt, every other channel its message exactly as BroadcastTransientText.
    // A channel with a known message budget receives the prompt with its context fitted to it.
    internal void BroadcastPrompt(SessionOwner owner, Foxwarm.Channels.ChannelPrompt prompt)
    {
        foreach (var (_, conversation, channel) in AutomaticTargets(owner.Id))
        {
            var fitted = channel.PromptFits is { } fits
                ? Foxwarm.Channels.ChannelPromptLayout.Fit(
                    prompt,
                    message => fits(conversation, message)
                )
                : prompt;
            _ = Foxwarm.Channels.ChannelProgress.BestEffortAsync(
                value =>
                    channel.SendPrompt is { } send
                        ? send(conversation, fitted, CancellationToken.None)
                        : channel.Send(conversation, value, new(), CancellationToken.None),
                fitted.Message
            );
        }
    }

    internal void PresentChannelText(string id, string text)
    {
        var data = new JsonObject
        {
            ["role"] = "assistant",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
            ["__meta"] = new JsonObject
            {
                ["timestamp"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                ["channelUserId"] = id,
                ["username"] = "system",
                ["platform"] = "webui",
                ["temporary"] = true,
                ["isInstantNotification"] = true,
            },
        };
        // Existing trusted transient message path; not history or another provider turn.
        Changed?.Invoke(new(id, SessionEventKind.CommandReply, data));
    }
}
