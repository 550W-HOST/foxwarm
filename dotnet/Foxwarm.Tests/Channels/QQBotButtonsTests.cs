using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

// QQ prompt buttons over the fake QQ API: command buttons for question options, callback
// buttons for approvals, their fallbacks, and INTERACTION_CREATE presses.
public sealed class QQBotButtonsTests
{
    private static Task Until(Func<bool> condition) => TelegramChannelTests.Until(condition);

    private static string Text(ProtocolCall call) =>
        SessionWait.Text(call.Body["markdown"]?["content"])
        ?? SessionWait.Text(call.Body["content"])
        ?? "";

    private static JsonArray? Buttons(ProtocolCall call) =>
        call.Body["keyboard"]?["content"]?["rows"] is JsonArray rows
            ? new JsonArray(
                rows.SelectMany(row => row!["buttons"]!.AsArray())
                    .Select(button => button!.DeepClone())
                    .ToArray()
            )
            : null;

    private static ChannelPrompt Options(params (string Label, bool Recommended)[] options) =>
        new(
            "question",
            "q-0123456789",
            "Question:\n\nPick one\n\nReply to answer.",
            options
                .Select(
                    (option, index) =>
                        new ChannelChoice(
                            (index + 1).ToString(),
                            index + 1,
                            option.Label,
                            option.Recommended
                        )
                )
                .ToArray()
        );

    private static readonly ChannelPrompt Approval = new(
        "approval",
        "ap-0123456789",
        "A tool call is waiting for approval in the WebUI: `write` — x",
        [
            new("approve", 1, "Approve", true, Callback: true, Confirm: "Approve this tool call?"),
            new("reject", 2, "Reject", false, Callback: true),
        ]
    );

    private static IResult? Reject(ProtocolCall call, Func<JsonObject, bool> when, long code) =>
        call.Path.EndsWith("/messages") && when(call.Body)
            ? Results.Json(
                new
                {
                    message = "rejected",
                    code,
                    err_code = code,
                },
                statusCode: 400
            )
            : null;

    private static async Task<(ExternalChannelFixture F, RegisteredChannel Adapter)> Connected(
        QQBotPeer peer
    )
    {
        var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = peer.Config() },
            dependencies: peer.Dependencies
        );
        await QQBotChannelTests.Start(f, peer);
        return (f, f.Manager.ChannelRegistry.Get("qq")!);
    }

    [Fact]
    public async Task Question_options_are_command_buttons_on_scene_Markdown()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        var longLabel = "A label that is far too long for a QQ command button";
        await adapter.SendPrompt!(
            "c2c:alice",
            Options(("PostgreSQL", true), (longLabel, false)),
            default
        );
        var sent = peer.Sent.Last();
        Assert.Equal("2", sent.Body["msg_type"]!.ToString());
        Assert.Equal("Question:\n\nPick one\n\nReply to answer.", Text(sent));
        var buttons = Buttons(sent)!;
        Assert.Equal(2, buttons.Count);
        // One label is longer than a caption, so captions are numbered.
        Assert.Equal("1. Postgr…", buttons[0]!["render_data"]!["label"]!.GetValue<string>());
        Assert.Equal("2. A labe…", buttons[1]!["render_data"]!["label"]!.GetValue<string>());
        Assert.Equal(1, buttons[0]!["render_data"]!["style"]!.GetValue<int>());
        Assert.Equal(0, buttons[1]!["render_data"]!["style"]!.GetValue<int>());
        foreach (var button in buttons)
        {
            Assert.Equal(2, button!["action"]!["type"]!.GetValue<int>());
            Assert.Equal(2, button["action"]!["permission"]!["type"]!.GetValue<int>());
            // C2C sends a press directly.
            Assert.True(button["action"]!["enter"]!.GetValue<bool>());
        }
        // The command is the label when it fits, otherwise the option number.
        Assert.Equal("PostgreSQL", buttons[0]!["action"]!["data"]!.GetValue<string>());
        Assert.Equal("2", buttons[1]!["action"]!["data"]!.GetValue<string>());

        // In a group the press goes to the input box; short labels are captions as they are.
        await adapter.SendPrompt!(
            "group:room",
            Options(("Yes", true), ("No", false), ("Later", false)),
            default
        );
        buttons = Buttons(peer.Sent.Last())!;
        Assert.Equal(
            new[] { "Yes", "No", "Later" },
            buttons.Select(button => button!["render_data"]!["label"]!.GetValue<string>())
        );
        Assert.All(buttons, button => Assert.Null(button!["action"]!["enter"]));
        Assert.Equal(2, peer.Sent.Last().Body["keyboard"]!["content"]!["rows"]!.AsArray().Count);

        // No choices, or a guild target: text alone, as Send would send it.
        await adapter.SendPrompt!("group:room", Options(), default);
        Assert.Null(peer.Sent.Last().Body["keyboard"]);
        Assert.Equal("2", peer.Sent.Last().Body["msg_type"]!.ToString());
        await adapter.SendPrompt!("guild:chan", Options(("Yes", true)), default);
        Assert.Null(peer.Sent.Last().Body["keyboard"]);
        Assert.Null(peer.Sent.Last().Body["msg_type"]);
        Assert.Equal("Question:\n\nPick one\n\nReply to answer.", Text(peer.Sent.Last()));
    }

    [Fact]
    public async Task An_ask_user_question_reaches_QQ_with_its_buttons()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, _) = await Connected(peer);
        await using var _ = f;
        f.Manager.AttachChannel("qq:c2c:alice", f.Owner);
        await f.Manager.AskUserAsync(
            f.Owner,
            new JsonObject
            {
                ["context"] = "**Release 2** is staged.\n\n- Tests passed\n- Rollback is ready",
                ["questions"] = new JsonArray(
                    new JsonObject
                    {
                        ["question"] = "Deploy now?",
                        ["options"] = new JsonArray(
                            new JsonObject { ["label"] = "Deploy", ["recommended"] = true },
                            new JsonObject { ["label"] = "Wait" }
                        ),
                    }
                ),
            },
            "call-ask"
        );
        await Until(() => peer.Sent.Any(call => Buttons(call) is not null));
        var sent = peer.Sent.Single(call => Buttons(call) is not null);
        // One Markdown message: the context, then the question, with the option buttons.
        Assert.Equal("2", sent.Body["msg_type"]!.ToString());
        var markdown = Text(sent);
        Assert.StartsWith("**Release 2** is staged.", markdown);
        Assert.Contains("- Rollback is ready", markdown);
        Assert.True(
            markdown.IndexOf("Rollback is ready", StringComparison.Ordinal)
                < markdown.IndexOf("Deploy now?", StringComparison.Ordinal)
        );
        Assert.Equal(
            new[] { "Deploy", "Wait" },
            Buttons(sent)!.Select(button => button!["action"]!["data"]!.GetValue<string>())
        );
    }

    // QQ publishes no length limit and refuses a message it finds too long (40054007/40054018):
    // the prompt is sent again with a note for its context, keeping the question and buttons.
    [Theory]
    [InlineData(40054007L, "c2c:alice")]
    [InlineData(40054018L, "group:room")]
    [InlineData(40054007L, "guild:chan")]
    public async Task A_prompt_refused_as_too_long_is_resent_without_its_context(
        long code,
        string conversation
    )
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        peer.Respond = call =>
            Task.FromResult(Reject(call, body => Text(body).Contains("Evidence"), code));
        var prompt = Options(("Deploy", true), ("Wait", false)) with
        {
            Context = "Evidence:\n\n" + new string('x', 3000),
        };
        await adapter.SendPrompt!(conversation, prompt, default);
        var sent = peer.Sent.ToArray();
        Assert.Equal(2, sent.Length);
        Assert.Contains("Evidence", Text(sent[0]));
        Assert.Equal(
            ChannelPromptLayout.OmittedNote + "\n\nQuestion:\n\nPick one\n\nReply to answer.",
            Text(sent[1])
        );
        Assert.Equal(conversation != "guild:chan", Buttons(sent[1]) is not null);
        Assert.NotEqual(
            sent[0].Body["msg_seq"]?.ToString() ?? "a",
            sent[1].Body["msg_seq"]?.ToString() ?? "b"
        );

        // Another rejection, or a prompt without a context, is not resent.
        peer.Respond = call => Task.FromResult(Reject(call, _ => true, code));
        await Assert.ThrowsAnyAsync<IOException>(() =>
            adapter.SendPrompt!(conversation, Options(("Yes", true)), default)
        );
        Assert.Equal(3, peer.Sent.Count());
        peer.Respond = call => Task.FromResult(Reject(call, _ => true, 40034011));
        await adapter.SendPrompt!("guild:chan", prompt, default).ContinueWith(_ => { });
        Assert.Equal(4, peer.Sent.Count());
    }

    private static string Text(JsonObject body) =>
        SessionWait.Text(body["markdown"]?["content"]) ?? SessionWait.Text(body["content"]) ?? "";

    [Fact]
    public async Task Approval_decisions_are_callback_buttons_and_only_approve_asks_for_confirmation()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        await adapter.SendPrompt!("group:room", Approval, default);
        var buttons = Buttons(peer.Sent.Last())!;
        Assert.Equal(
            new[] { "fw1:ap-0123456789:approve", "fw1:ap-0123456789:reject" },
            buttons.Select(button => button!["action"]!["data"]!.GetValue<string>())
        );
        Assert.All(buttons, button => Assert.Equal(1, button!["action"]!["type"]!.GetValue<int>()));
        Assert.Equal(
            "Approve this tool call?",
            buttons[0]!["action"]!["modal"]!["content"]!.GetValue<string>()
        );
        Assert.Null(buttons[1]!["action"]!["modal"]);
        Assert.Equal(
            new[] { "approve", "reject" },
            buttons.Select(button => button!["id"]!.GetValue<string>())
        );
    }

    [Fact]
    public async Task A_button_permission_rejection_resends_without_buttons_and_is_remembered_until_restart()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        peer.Respond = call =>
            Task.FromResult(Reject(call, body => body["keyboard"] is not null, 304037));
        var before = peer.Sent.Count();
        await adapter.SendPrompt!("group:room", Options(("Yes", true)), default);
        var attempts = peer.Sent.Skip(before).ToArray();
        Assert.Equal(2, attempts.Length);
        Assert.NotNull(attempts[0].Body["keyboard"]);
        Assert.Null(attempts[1].Body["keyboard"]);
        Assert.Equal("2", attempts[1].Body["msg_type"]!.ToString());
        Assert.NotEqual(
            attempts[0].Body["msg_seq"]!.ToString(),
            attempts[1].Body["msg_seq"]!.ToString()
        );
        // Later prompts go without buttons at once; Markdown stays on.
        before = peer.Sent.Count();
        await adapter.SendPrompt!("group:room", Options(("Yes", true)), default);
        var later = Assert.Single(peer.Sent.Skip(before));
        Assert.Null(later.Body["keyboard"]);
        Assert.Equal("2", later.Body["msg_type"]!.ToString());
        // A restart (here: reload) tries buttons again.
        await f.Manager.ManagedChannels!.ReloadAsync();
        peer.Respond = null;
        before = peer.Sent.Count();
        await f
            .Manager.ChannelRegistry.Get("qq")!
            .SendPrompt!("group:room", Options(("Yes", true)), default);
        Assert.NotNull(Assert.Single(peer.Sent.Skip(before)).Body["keyboard"]);
    }

    [Theory]
    // Invalid button content: resent without buttons, buttons stay on.
    [InlineData(40034108L, false)]
    // A permission code that names neither: the resend without buttons succeeded, so the buttons
    // were refused and are remembered; Markdown stays on.
    [InlineData(11253L, true)]
    public async Task Other_button_rejections_resend_without_buttons(long code, bool remembered)
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        peer.Respond = call =>
            Task.FromResult(Reject(call, body => body["keyboard"] is not null, code));
        var before = peer.Sent.Count();
        await adapter.SendPrompt!("group:room", Options(("Yes", true)), default);
        var attempts = peer.Sent.Skip(before).ToArray();
        Assert.Equal(2, attempts.Length);
        Assert.Null(attempts[1].Body["keyboard"]);
        Assert.Equal("2", attempts[1].Body["msg_type"]!.ToString());
        peer.Respond = null;
        before = peer.Sent.Count();
        await adapter.SendPrompt!("group:room", Options(("Yes", true)), default);
        var next = Assert.Single(peer.Sent.Skip(before));
        Assert.Equal(remembered, next.Body["keyboard"] is null);
        Assert.Equal("2", next.Body["msg_type"]!.ToString());
    }

    [Fact]
    public async Task Markdown_rejections_of_a_prompt_fall_back_to_plain_text_without_buttons()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, adapter) = await Connected(peer);
        await using var _ = f;
        // Invalid Markdown content: that message goes as plain text at once.
        peer.Respond = call =>
            Task.FromResult(Reject(call, body => body["keyboard"] is not null, 40034011));
        var before = peer.Sent.Count();
        await adapter.SendPrompt!("group:room", Options(("Yes", true)), default);
        Assert.Equal(
            new[] { "2", "0" },
            peer.Sent.Skip(before).Select(call => call.Body["msg_type"]!.ToString())
        );
        // Markdown denied: no buttons are sent at all.
        peer.Respond = call =>
            Task.FromResult(Reject(call, body => body["msg_type"]?.ToString() == "2", 50056));
        await adapter.Send("group:room", "**text**", new(), default);
        before = peer.Sent.Count();
        await adapter.SendPrompt!("group:room", Options(("Yes", true)), default);
        var plain = Assert.Single(peer.Sent.Skip(before));
        Assert.Equal("0", plain.Body["msg_type"]!.ToString());
        Assert.Null(plain.Body["keyboard"]);
    }

    private static JsonObject Interaction(string id, string sender, string data, int type = 11) =>
        new()
        {
            ["id"] = id,
            ["type"] = type,
            ["scene"] = "group",
            ["chat_type"] = 1,
            ["group_openid"] = "room",
            ["group_member_openid"] = sender,
            ["data"] = new JsonObject
            {
                ["type"] = type,
                ["resolved"] = new JsonObject { ["button_data"] = data },
            },
        };

    private static int? Ack(QQBotPeer peer, string id) =>
        peer
            .Calls.LastOrDefault(call => call.Method == "PUT" && call.Path == "/interactions/" + id)
            ?.Body["code"]
            ?.GetValue<int>();

    [Fact]
    public async Task Approval_presses_are_decided_acknowledged_and_answered()
    {
        await using var peer = await QQBotPeer.StartAsync();
        var (f, _) = await Connected(peer);
        await using var _ = f;
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(
                """
                version: 1
                rules:
                  - id: confirm-write
                    action: ask
                    tool: {source: node, name: write}
                """
            ),
            CancellationToken.None
        );
        f.Manager.AttachChannel("qq:group:room", f.Owner);
        var call = f.ToolAsync(
            "write",
            new JsonObject { ["filePath"] = "pressed.txt", ["content"] = "x" }
        );
        await Until(() => peer.Sent.Any(sent => Buttons(sent) is not null));
        var data = Buttons(peer.Sent.First(sent => Buttons(sent) is not null))![0]!["action"]![
            "data"
        ]!.GetValue<string>();
        Assert.StartsWith("fw1:ap-", data);
        IEnumerable<ProtocolCall> Replies(string id) =>
            peer.Sent.Where(sent => SessionWait.Text(sent.Body["event_id"]) == id);

        // A sender outside allowedUsers: acknowledged as not permitted, no reply.
        peer.Push("INTERACTION_CREATE", Interaction("press-stranger", "stranger", data));
        await Until(() => Ack(peer, "press-stranger") is not null);
        Assert.Equal(4, Ack(peer, "press-stranger"));
        Assert.Empty(Replies("press-stranger"));

        // An allowlisted sender approves; the reply answers the event, not a message.
        peer.Push("INTERACTION_CREATE", Interaction("press-alice", "alice", data));
        await Until(() => Replies("press-alice").Any());
        Assert.Equal(0, Ack(peer, "press-alice"));
        var reply = Replies("press-alice").Single();
        Assert.StartsWith("Approved: `write`", Text(reply));
        Assert.Null(reply.Body["msg_id"]);
        await call.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.True(File.Exists(Path.Combine(f.Work, "pressed.txt")));

        // A replay is stale and says so once; a redelivered event is ignored.
        peer.Push(
            "INTERACTION_CREATE",
            Interaction("press-bob", "bob", data.Replace(":approve", ":reject"))
        );
        await Until(() => Replies("press-bob").Any());
        Assert.Equal(3, Ack(peer, "press-bob"));
        Assert.Equal("This request was already approved.", Text(Replies("press-bob").Single()));
        peer.Push("INTERACTION_CREATE", Interaction("press-alice", "alice", data));
        // A menu press (type 12) is acknowledged without a decision.
        peer.Push("INTERACTION_CREATE", Interaction("menu", "alice", "", type: 12));
        await Until(() => Ack(peer, "menu") is not null);
        Assert.Equal(0, Ack(peer, "menu"));
        Assert.Single(peer.Calls, sent => sent.Path == "/interactions/press-alice");
        Assert.Single(Replies("press-alice"));
    }
}
