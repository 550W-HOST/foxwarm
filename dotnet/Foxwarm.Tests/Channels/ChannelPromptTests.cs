using System.Collections.Concurrent;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Pending questions and approvals offered to channels: the text every channel receives, the
// choices of a prompt-capable channel, and callback presses resolved through the Router.
public sealed class ChannelPromptTests
{
    private static Task Until(Func<bool> condition) => TelegramChannelTests.Until(condition);

    private const string AskWrite = """
        version: 1
        rules:
          - id: confirm-write
            action: ask
            reason: Writes need a decision.
            tool: {source: node, name: write}
        """;

    private static JsonObject Administrator => new() { ["kind"] = "administrator" };

    private static JsonObject Option(
        string label,
        string? description = null,
        bool recommended = false
    )
    {
        var option = new JsonObject { ["label"] = label };
        if (description is not null)
            option["description"] = description;
        if (recommended)
            option["recommended"] = true;
        return option;
    }

    private static JsonObject Question(bool multiSelect = false) =>
        new()
        {
            ["question"] = "Which database should the service use?",
            ["options"] = new JsonArray(
                Option("PostgreSQL", "Shared server", recommended: true),
                Option("SQLite")
            ),
            ["multiSelect"] = multiSelect,
        };

    private sealed class Channels
    {
        internal readonly ConcurrentQueue<string> Text = new();
        internal readonly ConcurrentQueue<ChannelPrompt> Prompts = new();
    }

    // A text-only channel and a prompt-capable channel, both attached to the fixture's Session.
    private static Channels Attach(ExternalChannelFixture f)
    {
        var channels = new Channels();
        f.Manager.ChannelRegistry.Register(
            "plain",
            new RegisteredChannel(
                "plain",
                (_, text, _, _) =>
                {
                    channels.Text.Enqueue(text);
                    return Task.CompletedTask;
                }
            )
        );
        f.Manager.ChannelRegistry.Register(
            "rich",
            new RegisteredChannel(
                "rich",
                (_, _, _, _) => throw new InvalidOperationException("Prompts use SendPrompt."),
                SendPrompt: (_, prompt, _) =>
                {
                    channels.Prompts.Enqueue(prompt);
                    return Task.CompletedTask;
                }
            )
        );
        f.Manager.AttachChannel("plain:1", f.Owner);
        f.Manager.AttachChannel("rich:1", f.Owner);
        return channels;
    }

    private static JsonObject[] Approvals(SessionOwner owner) =>
        owner.Entry.WithState(state =>
            SessionApprovals
                .Records(state.Meta)
                .Select(record => (JsonObject)record.DeepClone())
                .ToArray()
        );

    private static async Task<JsonObject> PendingAsync(SessionOwner owner, int count = 1)
    {
        for (var attempt = 0; attempt < 400; attempt++)
        {
            var pending = Approvals(owner)
                .Where(record => SessionApprovals.Status(record) == "pending")
                .ToArray();
            if (pending.Length >= count)
                return pending[^1];
            await Task.Delay(25);
        }
        throw new TimeoutException("No pending approval appeared.");
    }

    private static string Status(SessionOwner owner, string id) =>
        SessionApprovals.Status(
            Approvals(owner).Single(record => record["id"]!.GetValue<string>() == id)
        );

    // Starts a write that waits for approval and returns the pending record.
    private static async Task<(Task Call, string Id)> AskAsync(
        ExternalChannelFixture f,
        string file,
        int pending = 1
    )
    {
        var call = f.ToolAsync(
            "write",
            new JsonObject { ["filePath"] = file, ["content"] = "payload" }
        );
        var record = await PendingAsync(f.Owner, pending);
        return (call, record["id"]!.GetValue<string>());
    }

    [Fact]
    public async Task Text_channels_receive_question_text_unchanged_and_prompt_channels_get_single_select_choices()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var channels = Attach(f);
        await f.Manager.AskUserAsync(
            f.Owner,
            new JsonObject { ["questions"] = new JsonArray(Question()) },
            "call-single"
        );
        await Until(() => channels.Text.Count == 1 && channels.Prompts.Count == 1);
        const string single =
            "Question:\n\nWhich database should the service use?\n1) PostgreSQL (recommended) — Shared server\n2) SQLite\n\nReply to answer.";
        Assert.Equal(single, channels.Text.Single());
        var prompt = channels.Prompts.Single();
        Assert.Equal("question", prompt.Kind);
        Assert.StartsWith("q-", prompt.RecordId);
        Assert.Equal(single, prompt.Text);
        Assert.Equal(
            [
                new ChannelChoice("1", 1, "PostgreSQL", true),
                new ChannelChoice("2", 2, "SQLite", false),
            ],
            prompt.Choices
        );

        // Multi-question, multi-select and afterAsk=continue sets are text alone.
        await f.Manager.AskUserAsync(
            f.Owner,
            new JsonObject
            {
                ["questions"] = new JsonArray(
                    Question(multiSelect: true),
                    new JsonObject { ["question"] = "Any naming preference?" }
                ),
            },
            "call-multi"
        );
        await f.Manager.AskUserAsync(
            f.Owner,
            new JsonObject { ["questions"] = new JsonArray(Question()), ["afterAsk"] = "continue" },
            "call-continue"
        );
        await f.Manager.AskUserAsync(
            f.Owner,
            new JsonObject { ["questions"] = new JsonArray(Question(multiSelect: true)) },
            "call-multiselect"
        );
        await Until(() => channels.Text.Count == 4 && channels.Prompts.Count == 4);
        Assert.Equal(
            "Questions:\n\n1. Which database should the service use?\n(choose one or more)\n   1) PostgreSQL (recommended) — Shared server\n   2) SQLite\n\n2. Any naming preference?\n\nReply to answer.",
            channels.Text.ElementAt(1)
        );
        Assert.Equal(single, channels.Text.ElementAt(2));
        Assert.All(channels.Prompts.Skip(1), later => Assert.Empty(later.Choices));
        Assert.Equal(channels.Text.ToArray(), channels.Prompts.Select(item => item.Text).ToArray());
    }

    [Fact]
    public async Task Question_context_leads_the_channel_text_and_keeps_the_choices()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var channels = Attach(f);
        await f.Manager.AskUserAsync(
            f.Owner,
            new JsonObject
            {
                ["context"] =
                    "**Plan:** move the data first.\n\n- PostgreSQL is shared\n- SQLite is local",
                ["questions"] = new JsonArray(Question()),
            },
            "call-context"
        );
        await Until(() => channels.Text.Count == 1 && channels.Prompts.Count == 1);
        const string context =
            "**Plan:** move the data first.\n\n- PostgreSQL is shared\n- SQLite is local";
        const string question =
            "Question:\n\nWhich database should the service use?\n1) PostgreSQL (recommended) — Shared server\n2) SQLite\n\nReply to answer.";
        Assert.Equal(context + "\n\n" + question, channels.Text.Single());
        var prompt = channels.Prompts.Single();
        Assert.Equal(context, prompt.Context);
        Assert.Equal(question, prompt.Text);
        Assert.Equal(context + "\n\n" + question, prompt.Message);
        Assert.Equal(2, prompt.Choices.Count);
    }

    // A channel that declares its message budget receives the question, its options and its
    // choices whole however long the context is; the context gives way, and only for that channel.
    [Fact]
    public async Task A_budgeted_channel_gets_the_whole_question_with_the_context_shortened()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var channels = Attach(f);
        var budgeted = new ConcurrentQueue<ChannelPrompt>();
        f.Manager.ChannelRegistry.Register(
            "small",
            new RegisteredChannel(
                "small",
                (_, _, _, _) => throw new InvalidOperationException("Prompts use SendPrompt."),
                SendPrompt: (_, prompt, _) =>
                {
                    budgeted.Enqueue(prompt);
                    return Task.CompletedTask;
                },
                PromptFits: (conversation, message) => conversation == "1" && message.Length <= 600
            )
        );
        f.Manager.AttachChannel("small:1", f.Owner);
        // The longest context an ask accepts.
        var context = string.Join(
                "\n",
                Enumerable.Range(1, 400).Select(index => $"Line {index} of the evidence.")
            )[..SessionQuestions.MaxContextLength]
            .TrimEnd();
        await f.Manager.AskUserAsync(
            f.Owner,
            new JsonObject { ["context"] = context, ["questions"] = new JsonArray(Question()) },
            "call-long-context"
        );
        await Until(() => budgeted.Count == 1 && channels.Prompts.Count == 1);
        var prompt = budgeted.Single();
        Assert.True(prompt.Message.Length <= 600, prompt.Message.Length.ToString());
        Assert.EndsWith(
            "Question:\n\nWhich database should the service use?\n1) PostgreSQL (recommended) — Shared server\n2) SQLite\n\nReply to answer.",
            prompt.Message
        );
        Assert.Equal(2, prompt.Choices.Count);
        // Cut at a line break, marked, and nothing of the context invented.
        Assert.StartsWith("Line 1 of the evidence.\nLine 2 of the evidence.", prompt.Context);
        Assert.EndsWith("of the evidence.\n\n" + ChannelPromptLayout.ShortenedNote, prompt.Context);
        Assert.StartsWith(
            prompt.Context![..^(ChannelPromptLayout.ShortenedNote.Length + 2)],
            context
        );
        // A channel without a budget still gets the context whole.
        Assert.Equal(context, channels.Prompts.Single().Context);
    }

    [Fact]
    public void A_shortened_context_closes_its_open_code_fence_and_gives_way_to_a_note_when_needed()
    {
        var prompt = new ChannelPrompt(
            "question",
            "q-0123456789",
            "Question:\n\nProceed?\n\nReply to answer.",
            [],
            "Log:\n\n```text\n" + string.Concat(Enumerable.Repeat("x", 300)) + "\n```\n\nEnd."
        );
        // Fits: unchanged.
        Assert.Same(prompt, ChannelPromptLayout.Fit(prompt, _ => true));
        // Cut inside the fence: the fence is closed before the note and the question.
        var cut = ChannelPromptLayout.Fit(prompt, message => message.Length <= 260);
        Assert.True(cut.Message.Length <= 260);
        Assert.Null(ChannelPromptLayout.OpenFence(cut.Context!));
        Assert.EndsWith("\n```\n\n" + ChannelPromptLayout.ShortenedNote, cut.Context);
        Assert.EndsWith("Question:\n\nProceed?\n\nReply to answer.", cut.Message);
        // Too small for any of the context: a note stands for it.
        var omitted = ChannelPromptLayout.Fit(
            prompt,
            message => message.Length <= prompt.Text.Length + 70
        );
        Assert.Equal(ChannelPromptLayout.OmittedNote, omitted.Context);
        // Too small even for the note: the question alone, as without a context.
        var bare = ChannelPromptLayout.Fit(prompt, message => message.Length <= prompt.Text.Length);
        Assert.Null(bare.Context);
        Assert.Equal(prompt.Text, bare.Message);
        // A cut never splits a surrogate pair.
        var emoji = prompt with
        {
            Context = string.Concat(Enumerable.Repeat("😀", 200)),
        };
        var halved = ChannelPromptLayout.Fit(emoji, message => message.Length <= 300);
        Assert.True(halved.Message.Length <= 300);
        Assert.StartsWith("😀😀", halved.Context);
        Assert.DoesNotContain(
            halved.Context!.EnumerateRunes(),
            rune => rune == Rune.ReplacementChar
        );
    }

    [Fact]
    public void Secret_and_free_text_questions_have_no_choices()
    {
        JsonObject Record(JsonObject question) =>
            new() { ["questions"] = new JsonArray(question), ["afterAsk"] = "wait" };
        Assert.NotEmpty(SessionQuestions.ChannelChoices(Record(Question())));
        Assert.Empty(
            SessionQuestions.ChannelChoices(Record(new JsonObject { ["question"] = "Name?" }))
        );
        Assert.Empty(
            SessionQuestions.ChannelChoices(
                Record(
                    new JsonObject
                    {
                        ["question"] = "Token?",
                        ["secret"] = new JsonObject { ["name"] = "TOKEN" },
                    }
                )
            )
        );
    }

    [Fact]
    public async Task Text_channels_receive_approval_text_unchanged_and_prompt_channels_get_decisions()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var channels = Attach(f);
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(AskWrite),
            CancellationToken.None
        );
        var (call, id) = await AskAsync(f, "approved.txt");
        await Until(() => channels.Text.Count == 1 && channels.Prompts.Count == 1);
        var summary = Approvals(f.Owner).Single()["summary"]!.GetValue<string>();
        Assert.Equal(
            $"A tool call is waiting for approval in the WebUI: `write` — {summary}",
            channels.Text.Single()
        );
        var prompt = channels.Prompts.Single();
        Assert.Equal(("approval", id), (prompt.Kind, prompt.RecordId));
        Assert.Equal(channels.Text.Single(), prompt.Text);
        Assert.Equal(
            [
                new ChannelChoice(
                    "approve",
                    1,
                    "Approve",
                    true,
                    Callback: true,
                    Confirm: "Approve this tool call?"
                ),
                new ChannelChoice("reject", 2, "Reject", false, Callback: true),
            ],
            prompt.Choices
        );
        await f.Manager.DecideToolApprovalAsync(f.Owner, id, false, null, Administrator);
        await call.WaitAsync(TimeSpan.FromSeconds(30));
    }

    // ---- Presses ---------------------------------------------------------------------------

    private static JsonObject QQ(params string[] users) =>
        new()
        {
            ["type"] = "qqbot",
            ["appId"] = "fixture-app",
            ["clientSecret"] = "fixture-secret",
            ["allowedUsers"] = new JsonArray(users.Select(user => (JsonNode?)user).ToArray()),
        };

    private static async Task<ExternalChannelFixture> PressFixture()
    {
        var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = QQ("alice"), ["wild"] = QQ("*") }
        );
        await f.Manager.Authorization.InstallAsync(
            Encoding.UTF8.GetBytes(AskWrite),
            CancellationToken.None
        );
        f.Manager.AttachChannel("qq:group:room", f.Owner);
        f.Manager.AttachChannel("wild:group:room", f.Owner);
        f.Manager.AttachChannel(
            "qq:group:open",
            f.Owner,
            updates: new JsonObject { ["dangerouslyAllowAllUsers"] = true }
        );
        return f;
    }

    private static Task<ChannelPressResult> Press(
        ExternalChannelFixture f,
        string target,
        string sender,
        string id,
        string choice
    )
    {
        var (instance, conversation) = ChannelRegistry.Parse(target);
        return f.Router.HandleExternalPressAsync(
            new ExternalChannelContext(
                instance,
                "qqbot",
                conversation,
                sender,
                sender,
                _ => Task.CompletedTask
            ),
            ChannelPress.Data(id, choice)
        );
    }

    [Fact]
    public async Task Only_direct_or_wildcard_allowlisted_senders_decide_and_replays_are_stale()
    {
        await using var f = await PressFixture();
        var (call, id) = await AskAsync(f, "approved.txt");
        // Not allowlisted, and allowed only by the conversation override: acknowledged only.
        Assert.Equal(
            new ChannelPressResult(ChannelPressStatus.NotAllowed),
            await Press(f, "qq:group:room", "mallory", id, "approve")
        );
        Assert.Equal(
            new ChannelPressResult(ChannelPressStatus.NotAllowed),
            await Press(f, "qq:group:open", "mallory", id, "approve")
        );
        Assert.Equal("pending", Status(f.Owner, id));
        // A wildcard allowlist admits any sender of that instance.
        var applied = await Press(f, "wild:group:room", "mallory", id, "approve");
        Assert.Equal(ChannelPressStatus.Applied, applied.Status);
        Assert.StartsWith("Approved: `write` — ", applied.Reply);
        await call.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.True(File.Exists(Path.Combine(f.Work, "approved.txt")));
        var record = Approvals(f.Owner).Single();
        Assert.Equal("administrator", record["decidedBy"]!["kind"]!.GetValue<string>());
        Assert.Equal("wild", record["decidedBy"]!["channel"]!["instance"]!.GetValue<string>());
        Assert.Equal("mallory", record["decidedBy"]!["channel"]!["sender"]!.GetValue<string>());
        // Replays and later presses of either button are stale.
        Assert.Equal(
            new ChannelPressResult(ChannelPressStatus.Stale, "This request was already approved."),
            await Press(f, "qq:group:room", "alice", id, "reject")
        );
        Assert.Equal(
            new ChannelPressResult(ChannelPressStatus.Stale, "This request was already approved."),
            await Press(f, "wild:group:room", "mallory", id, "approve")
        );

        // A direct allowlist match rejects.
        var (rejected, second) = await AskAsync(f, "rejected.txt");
        var result = await Press(f, "qq:group:room", "alice", second, "reject");
        Assert.Equal(ChannelPressStatus.Applied, result.Status);
        Assert.StartsWith("Rejected: `write` — ", result.Reply);
        await rejected.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal("rejected", Status(f.Owner, second));
        Assert.False(File.Exists(Path.Combine(f.Work, "rejected.txt")));

        // Unknown records and foreign button data.
        Assert.Equal(
            new ChannelPressResult(ChannelPressStatus.Stale, "This request is no longer pending."),
            await Press(f, "qq:group:room", "alice", "ap-0000000000", "approve")
        );
        Assert.Equal(
            new ChannelPressResult(ChannelPressStatus.Stale),
            await f.Router.HandleExternalPressAsync(
                new ExternalChannelContext(
                    "qq",
                    "qqbot",
                    "group:room",
                    "alice",
                    "alice",
                    _ => Task.CompletedTask
                ),
                "someone-else's-button"
            )
        );
    }

    [Fact]
    public async Task A_press_resolves_through_the_current_binding()
    {
        await using var f = await PressFixture();
        var (call, id) = await AskAsync(f, "rebound.txt");
        var other = await f.Manager.CreateNamedAsync("main", "other", null, null);
        f.Manager.AttachChannel("qq:group:room", other);
        Assert.Equal(
            new ChannelPressResult(ChannelPressStatus.Stale, "This request is no longer pending."),
            await Press(f, "qq:group:room", "alice", id, "approve")
        );
        Assert.Equal("pending", Status(f.Owner, id));
        // An unbound conversation has no Session to decide for.
        f.Manager.DetachChannel("qq:group:room");
        Assert.Equal(
            ChannelPressStatus.Stale,
            (await Press(f, "qq:group:room", "alice", id, "approve")).Status
        );
        await f.Manager.DecideToolApprovalAsync(f.Owner, id, false, null, Administrator);
        await call.WaitAsync(TimeSpan.FromSeconds(30));
    }

    [Fact]
    public async Task A_press_after_restart_finds_the_request_expired()
    {
        var f = await PressFixture();
        try
        {
            var (call, id) = await AskAsync(f, "restart.txt");
            var sessionId = f.Owner.Id;
            var old = f.Manager;
            old.BeginShutdown();
            await old.ManagedChannels!.DisposeAsync();
            await old.ShutdownAsync();
            await old.DisposeAsync();
            // The interrupted call's own outcome is not under test.
            _ = call.ContinueWith(_ => { }, TaskScheduler.Default);
            var endpoint = new Uri("http://127.0.0.1:1/v1/");
            f.Manager = new SessionManager(
                f.Data,
                f.Work,
                new ResponsesClientOptions(endpoint, "wire", "", "", "", 1024),
                f.Configuration.Models
            );
            await f.Manager.LoadMainHostAsync();
            f.Router = new MessageRouter(new SessionRuntime(f.Manager));
            f.Manager.InitializeChannels(f.Router, f.Configuration, null);
            var result = await Press(f, "qq:group:room", "alice", id, "approve");
            Assert.Equal(
                new ChannelPressResult(
                    ChannelPressStatus.Stale,
                    "This request was already expired."
                ),
                result
            );
            var owner = (await f.Manager.GetExistingAsync(sessionId))!;
            Assert.Equal("expired", Status(owner, id));
        }
        finally
        {
            await f.DisposeAsync();
        }
    }
}
