using System.Text.Json.Nodes;

namespace Foxwarm.Channels;

internal sealed partial class QQBotChannel
{
    private sealed class Passive(DateTimeOffset firstSeen)
    {
        internal readonly DateTimeOffset FirstSeen = firstSeen;
        internal int Successes;
        internal bool Expired;
    }

    private sealed record ReplyChain(long Generation, Task Barrier);

    private readonly OrderedDictionary<string, string> latest = new(StringComparer.Ordinal);
    private readonly OrderedDictionary<string, Passive> passive = new(StringComparer.Ordinal);
    private readonly Dictionary<string, ReplyChain> chains = new(StringComparer.Ordinal);
    private readonly QQBotMedia media;

    // Set after the platform refused this bot Markdown or message buttons; cleared when the
    // instance stops.
    private volatile bool markdownDenied;
    private volatile bool keyboardDenied;

    private static void BoundInsert<T>(
        OrderedDictionary<string, T> map,
        string key,
        T value,
        int cap
    )
    {
        if (!map.ContainsKey(key) && map.Count >= cap)
            map.Remove(map.Keys.First());
        map[key] = value;
    }

    private Passive PassiveFor(string messageId)
    {
        if (passive.TryGetValue(messageId, out var value))
            return value;
        value = new(now());
        BoundInsert(passive, messageId, value, 10000);
        return value;
    }

    private string? Latest(string conversation)
    {
        lock (stateGate)
            return latest.GetValueOrDefault(conversation);
    }

    private string? SelectPassive(string? messageId)
    {
        if (messageId is null)
            return null;
        lock (stateGate)
        {
            var context = PassiveFor(messageId);
            return
                context.Expired
                || context.Successes >= 4
                || now() - context.FirstSeen >= TimeSpan.FromMinutes(3)
                ? null
                : messageId;
        }
    }

    private static string MessagePath((string Kind, string Id) target) =>
        target.Kind switch
        {
            "c2c" => "/v2/users/" + Uri.EscapeDataString(target.Id) + "/messages",
            "group" => "/v2/groups/" + Uri.EscapeDataString(target.Id) + "/messages",
            "guild" => "/channels/" + Uri.EscapeDataString(target.Id) + "/messages",
            _ => "/dms/" + Uri.EscapeDataString(target.Id) + "/messages",
        };

    private Task SendAsync(
        string conversation,
        string text,
        ChannelSendOptions options,
        CancellationToken token
    ) => SendTextAsync(conversation, text, options, null, token);

    // A prompt is ordinary transient text; on C2C/group Markdown it carries its choices as
    // buttons (QQBotKeyboard). Every other target sends the text alone. QQ publishes no length
    // limit, so a prompt with a context goes whole; when the platform refuses it as too long,
    // it is sent again with a note in place of the context, keeping the question and buttons.
    private Task SendPromptAsync(string conversation, ChannelPrompt prompt, CancellationToken token)
    {
        var kind = Parse(conversation).Kind;
        var keyboard = kind is "c2c" or "group"
            ? QQBotKeyboard.Options(prompt, kind == "c2c")
            : null;
        var shorter = prompt.Context is { Length: > 0 }
            ? (prompt with { Context = ChannelPromptLayout.OmittedNote }).Message
            : null;
        return SendTextAsync(conversation, prompt.Message, new(), null, token, keyboard, shorter);
    }

    // QQ API codes for a message the platform refused as too long.
    private static readonly long[] LengthCodes = [40054007, 40054018];

    private async Task SendTextAsync(
        string conversation,
        string text,
        ChannelSendOptions options,
        string? explicitReply,
        CancellationToken token,
        JsonObject? keyboard = null,
        string? shorter = null
    )
    {
        var target = Parse(conversation);
        if (string.IsNullOrWhiteSpace(text))
            return;
        // Ordinary direct tool sends are proactive. Automatic presentation resolves latest per attachment.
        var messageId =
            explicitReply
            ?? (
                options.TurnFinal || options.PresentationTurnId is not null
                    ? Latest(conversation)
                    : null
            );
        var expected = Interlocked.Read(ref generation);
        Task SendText(string value) =>
            target.Kind is "c2c" or "group"
                ? SendSceneTextAsync(
                    MessagePath(target),
                    value,
                    keyboard,
                    messageId,
                    expected,
                    token
                )
                : SendFinalAsync(
                    MessagePath(target),
                    new JsonObject { ["content"] = value },
                    messageId,
                    expected,
                    token,
                    false
                );
        // `shorter` is the same message with less in it, sent once when the platform refuses the
        // message as too long.
        async Task Send()
        {
            try
            {
                await SendText(text);
            }
            catch (QQBotApiException error) when (shorter is not null && error.HasCode(LengthCodes))
            {
                RequireCurrent(expected);
                health.Log(
                    new ChannelProblem(
                        $"QQ Bot rejected a prompt as too long (code {string.Join("/", error.Codes)}); resending it without its context."
                    )
                );
                await SendText(shorter);
            }
        }
        try
        {
            await EnqueueReplyAsync(
                messageId,
                expected,
                () => health.TrackAsync(SendingPath, Send, token)
            );
        }
        catch (Exception error) when (messageId is not null && options.TurnFinal)
        {
            // Tracking has already reported a channel-level failure.
            health.Log(error);
        }
    }

    // QQ API codes for a Markdown message this bot may not send. Single-chat and group custom
    // Markdown is open to every bot, but a bot can still lack the entitlement.
    private static readonly long[] MarkdownPermissionCodes = [50056, 304036, 40034127, 11253];

    // QQ API codes for Markdown content or parameters the platform rejected.
    private static readonly long[] MarkdownContentCodes = [50055, 40034011, 40034124];

    // QQ API code for a bot that may not send message buttons.
    private static readonly long[] KeyboardPermissionCodes = [304037];

    // QQ API codes for buttons the platform rejected: component missing, unparsable or with
    // invalid content, too many rows or columns, invalid command type, length or parameters,
    // and invalid keyboard style.
    private static readonly long[] KeyboardContentCodes =
    [
        304038,
        304039,
        304040,
        40034029,
        40034106,
        40034108,
        40034109,
        305007,
    ];

    private static JsonObject MarkdownBody(string markdown, JsonObject? keyboard, string? eventId)
    {
        var body = new JsonObject
        {
            ["msg_type"] = 2,
            ["markdown"] = new JsonObject { ["content"] = markdown },
            ["msg_seq"] = AllocateSequence(),
        };
        if (keyboard is not null)
            body["keyboard"] = keyboard.DeepClone();
        if (eventId is not null)
            body["event_id"] = eventId;
        return body;
    }

    private void LogMarkdownContent(QQBotApiException rejected) =>
        health.Log(
            new ChannelProblem(
                $"QQ Bot rejected converted Markdown content (code {string.Join("/", rejected.Codes)}); resending this message as plain text."
            )
        );

    // A body for a C2C/group text message; `eventId` makes it the passive reply to an event.
    private static JsonObject PlainBody(string text, string? eventId)
    {
        var body = new JsonObject
        {
            ["msg_type"] = 0,
            ["content"] = text,
            ["msg_seq"] = AllocateSequence(),
        };
        if (eventId is not null)
            body["event_id"] = eventId;
        return body;
    }

    // C2C/group text goes as Markdown (msg_type 2), with the buttons of a prompt when given. A
    // definite platform rejection (a structured code) resends once: without the buttons when they
    // were refused, as plain text when the Markdown was. Network errors, missing codes and other
    // codes keep their existing meaning and are never resent.
    private async Task SendSceneTextAsync(
        string path,
        string text,
        JsonObject? keyboard,
        string? messageId,
        long expected,
        CancellationToken token,
        string? eventId = null
    )
    {
        var markdown = markdownDenied ? "" : QQBotMarkdown.Convert(text);
        if (markdown.Trim().Length == 0)
        {
            await SendFinalAsync(path, PlainBody(text, eventId), messageId, expected, token);
            return;
        }
        if (keyboard is null || keyboardDenied)
        {
            await SendMarkdownAsync(path, text, markdown, messageId, expected, token, eventId);
            return;
        }
        QQBotApiException refused;
        try
        {
            await SendFinalAsync(
                path,
                MarkdownBody(markdown, keyboard, eventId),
                messageId,
                expected,
                token
            );
            return;
        }
        catch (QQBotApiException error)
            when (error.HasCode(KeyboardPermissionCodes)
                || error.HasCode(KeyboardContentCodes)
                || error.HasCode(MarkdownPermissionCodes)
                || error.HasCode(MarkdownContentCodes)
            )
        {
            refused = error;
        }
        RequireCurrent(expected);
        if (refused.HasCode(MarkdownContentCodes))
        {
            LogMarkdownContent(refused);
            await SendFinalAsync(path, PlainBody(text, eventId), messageId, expected, token);
            return;
        }
        // A permission code can concern the buttons or the Markdown (11253 names neither); the
        // resend without buttons tells them apart, and its own fallback handles the Markdown.
        var permission =
            refused.HasCode(KeyboardPermissionCodes) || refused.HasCode(MarkdownPermissionCodes);
        if (!permission)
            health.Log(
                new ChannelProblem(
                    $"QQ Bot rejected the message buttons (code {string.Join("/", refused.Codes)}); resending this message without them."
                )
            );
        await SendMarkdownAsync(path, text, markdown, messageId, expected, token, eventId);
        if (permission && Current(expected) && !markdownDenied && !keyboardDenied)
        {
            keyboardDenied = true;
            health.Log(
                new ChannelProblem(
                    $"QQ Bot may not send message buttons (code {string.Join("/", refused.Codes)}); this channel sends prompts without buttons until it restarts."
                )
            );
        }
    }

    // Sends converted Markdown; a permission or content rejection resends the text as plain text.
    private async Task SendMarkdownAsync(
        string path,
        string text,
        string markdown,
        string? messageId,
        long expected,
        CancellationToken token,
        string? eventId
    )
    {
        QQBotApiException rejected;
        try
        {
            await SendFinalAsync(
                path,
                MarkdownBody(markdown, null, eventId),
                messageId,
                expected,
                token
            );
            return;
        }
        catch (QQBotApiException error)
            when (error.HasCode(MarkdownPermissionCodes) || error.HasCode(MarkdownContentCodes))
        {
            rejected = error;
        }
        var permission = rejected.HasCode(MarkdownPermissionCodes);
        if (!permission)
            LogMarkdownContent(rejected);
        RequireCurrent(expected);
        // The rejected request had its own sequence; the resend takes a fresh one.
        await SendFinalAsync(path, PlainBody(text, eventId), messageId, expected, token);
        // Remember a permission rejection only once plain text went through, so an unrelated
        // failure that shares a code cannot turn Markdown off.
        if (permission && Current(expected) && !markdownDenied)
        {
            markdownDenied = true;
            health.Log(
                new ChannelProblem(
                    $"QQ Bot may not send Markdown (code {string.Join("/", rejected.Codes)}); this channel sends plain text until it restarts."
                )
            );
        }
    }

    private async Task SendFinalAsync(
        string path,
        JsonObject body,
        string? messageId,
        long expected,
        CancellationToken token,
        bool allowExpiration = true
    )
    {
        RequireCurrent(expected);
        var passiveId = SelectPassive(messageId);
        if (passiveId is not null)
            body["msg_id"] = passiveId;
        try
        {
            await ApiAsync(path, body, token, expected: expected);
        }
        catch (QQBotApiException error)
            when (passiveId is not null && allowExpiration && error.Code == 40034005)
        {
            RequireCurrent(expected);
            lock (stateGate)
                PassiveFor(passiveId).Expired = true;
            body.Remove("msg_id");
            passiveId = null;
            await ApiAsync(path, body, token, expected: expected);
        }
        if (passiveId is not null && Current(expected))
            lock (stateGate)
                if (Current(expected))
                    PassiveFor(passiveId).Successes++;
    }

    private async Task EnqueueReplyAsync(string? messageId, long expected, Func<Task> operation)
    {
        if (messageId is null)
        {
            RequireCurrent(expected);
            await operation();
            return;
        }
        Task previous;
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        ReplyChain chain;
        lock (stateGate)
        {
            var existing = chains.GetValueOrDefault(messageId);
            previous = existing?.Generation == expected ? existing.Barrier : Task.CompletedTask;
            if (existing is null && chains.Count >= 10000)
                throw new IOException("QQ Bot has too many concurrent source-bound reply chains.");
            chain = new(expected, done.Task);
            chains[messageId] = chain;
        }
        try
        {
            await previous;
            RequireCurrent(expected);
            await operation();
        }
        finally
        {
            done.TrySetResult();
            lock (stateGate)
                if (ReferenceEquals(chains.GetValueOrDefault(messageId), chain))
                    chains.Remove(messageId);
        }
    }

    private async Task TypingAsync(string conversation, CancellationToken token)
    {
        var target = Parse(conversation);
        if (target.Kind != "c2c" || Latest(conversation) is not { } messageId)
            return;
        var expected = Interlocked.Read(ref generation);
        await ApiAsync(
            MessagePath(target),
            new JsonObject
            {
                ["msg_type"] = 6,
                ["input_notify"] = new JsonObject { ["input_type"] = 1, ["input_second"] = 10 },
                ["msg_id"] = messageId,
                ["msg_seq"] = AllocateSequence(),
            },
            token,
            expected: expected
        );
    }

    private async Task SendFileAsync(
        string conversation,
        ChannelFile file,
        string? caption,
        CancellationToken token
    )
    {
        var target = Parse(conversation);
        if (target.Kind is not ("c2c" or "group"))
            throw new InvalidDataException(
                "QQ Bot media sending is unsupported for guild and DM destinations."
            );
        // Unlike direct text, the actual file caller always selects latest context when it exists.
        var messageId = Latest(conversation);
        var expected = Interlocked.Read(ref generation);
        await EnqueueReplyAsync(
            messageId,
            expected,
            () =>
                health.TrackAsync(
                    SendingPath,
                    async () =>
                    {
                        RequireCurrent(expected);
                        var sequence = AllocateSequence();
                        var fileInfo = await QQBotUpload.UploadAsync(
                            target.Kind,
                            target.Id,
                            file,
                            config["media"] as JsonObject,
                            (path, body) => ApiAsync(path, body, token, 4 * 1024 * 1024, expected),
                            http,
                            () => RequireCurrent(expected),
                            token,
                            partTimeout
                        );
                        RequireCurrent(expected);
                        var body = new JsonObject
                        {
                            ["msg_type"] = 7,
                            ["media"] = new JsonObject { ["file_info"] = fileInfo },
                            ["msg_seq"] = sequence,
                        };
                        if (caption?.Trim() is { Length: > 0 } content)
                            body["content"] = content[..Math.Min(2000, content.Length)];
                        await SendFinalAsync(MessagePath(target), body, messageId, expected, token);
                    },
                    token
                )
        );
    }
}
