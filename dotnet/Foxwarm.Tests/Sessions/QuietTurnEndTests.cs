using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// A turn nobody waits for may end normally with nothing to say. It is recorded as a quiet end, so
// Continue and every surface that reads SessionContinuation don't take it for an interrupted turn.
public sealed class QuietTurnEndTests
{
    private const string Typed = "Change the title";
    private const string Channel =
        "<foxwarm-message type=\"channel\" channelInstanceId=\"team-chat\" channelTargetId=\"c1\">\nHi\n</foxwarm-message>";
    private const string Timer =
        "<foxwarm-message type=\"timer\" timerId=\"t1\">\nDaily report\n</foxwarm-message>";
    private const string Peer =
        "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"lead\">\nFYI\n</foxwarm-message>";
    private const string Notice =
        "<foxwarm-system kind=\"event\" type=\"background-process-finished\">\nDone\n</foxwarm-system>";

    private sealed class Run
    {
        internal readonly ControlledChat Chat = new();
        internal readonly SessionRegistry Registry;
        internal readonly SessionEntry Entry;

        internal Run()
        {
            Registry = new(new InMemorySessionAuthorityStore(), Chat) { TriggerOverride = _ => Task.CompletedTask };
            Entry = Registry.Add("s");
        }

        internal HistoryMessage[] History => Entry.WithState(state => state.History.ToArray());
        internal bool Incomplete => SessionContinuation.IsIncomplete(History);

        internal Task Queue(string text) => Registry.Ingress.EnqueueAsync(
            "s", new QueueItem(QueueItemType.User, [new JsonObject { ["text"] = text }]));

        internal async Task Turn(string input, ChatResult result)
        {
            Chat.QueueChatResult(result);
            await Queue(input);
            await Registry.Runner.ProcessQueueAsync("s");
        }

        internal Task Continue(ChatResult result)
        {
            Chat.QueueChatResult(result);
            return Registry.Runner.ProcessQueueAsync("s", retry: true);
        }
    }

    // A provider returns no assistant message for an empty response, or its reasoning alone.
    private static ChatResult Empty() => new(null);

    private static ChatResult Reasoning() => new(new JsonObject
    {
        ["role"] = "model",
        ["parts"] = new JsonArray(new JsonObject { ["thinking"] = "Nothing to add." }),
    });

    public static TheoryData<string, bool> Inputs => new()
    {
        { Notice, false }, { Timer, false }, { Peer, false }, { Typed, true }, { Channel, true },
    };

    [Theory]
    [MemberData(nameof(Inputs))]
    public async Task Only_a_persons_message_without_a_reply_stays_continuable(string input, bool incomplete)
    {
        foreach (var result in new[] { Empty(), Reasoning() })
        {
            var run = new Run();
            await run.Turn(Typed, ChatResult.Text("The title is changed."));
            await run.Turn(input, result);
            Assert.Equal(incomplete, run.Incomplete);
            // Later input is work again, whatever came before it.
            Assert.True(SessionContinuation.IsIncomplete([
                .. run.History,
                HistoryMessage.FromJson(new JsonObject
                {
                    ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["system"] = Notice }),
                }),
            ]));
        }
    }

    [Fact]
    public async Task An_empty_response_leaves_a_record_the_model_never_sees()
    {
        var run = new Run();
        await run.Turn(Notice, Empty());
        var row = run.History[^1];
        Assert.Equal("model", row.Role);
        Assert.False(row.IsModelVisible);
        await run.Turn(Typed, ChatResult.Text("ok"));
        Assert.False(run.Incomplete);
        // Nothing is recorded while a person still waits.
        var asked = new Run();
        await asked.Turn(Typed, Empty());
        Assert.Equal("user", asked.History[^1].Role);
    }

    [Fact]
    public async Task Input_that_arrives_after_the_answer_is_judged_without_the_answered_message()
    {
        // The event is queued while the reply is being written, so both belong to one processor turn.
        var run = new Run();
        run.Chat.QueueAwaitingResult();
        await run.Queue(Typed);
        var processing = run.Registry.Runner.ProcessQueueAsync("s");
        await run.Chat.WaitForStarted("s");
        await run.Queue(Notice);
        run.Chat.QueueChatResult(Reasoning());
        run.Chat.Complete("The title is changed.");
        await processing;
        Assert.Equal(2, run.Chat.Calls.Count);
        Assert.False(run.Incomplete);

        // A message typed while an event's turn runs is still waiting for its reply.
        var joined = new Run();
        await joined.Queue(Notice);
        await joined.Queue(Typed);
        joined.Chat.QueueChatResult(Reasoning());
        await joined.Registry.Runner.ProcessQueueAsync("s");
        Assert.True(joined.Incomplete);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_message_that_got_nothing_stays_continuable_after_queued_events_end_quietly(bool reasoning)
    {
        // The event was queued while the empty response was on its way.
        var run = new Run();
        run.Chat.QueueAwaitingResult();
        await run.Queue(Typed);
        var processing = run.Registry.Runner.ProcessQueueAsync("s");
        await run.Chat.WaitForStarted("s");
        await run.Queue(Notice);
        run.Chat.QueueChatResult(Empty());
        run.Chat.Complete(reasoning ? Reasoning() : Empty());
        await processing;
        Assert.Equal(2, run.Chat.Calls.Count);
        Assert.True(run.Incomplete);
        Assert.DoesNotContain(run.History, SessionContinuation.EndedQuietly);

        // So it does after events that come later, until the message has its reply.
        await run.Turn(Timer, Empty());
        Assert.True(run.Incomplete);
        await run.Turn(Notice, ChatResult.Text("The title is changed."));
        await run.Turn(Notice, Empty());
        Assert.False(run.Incomplete);
    }

    [Fact]
    public void Earlier_messages_are_settled_by_a_reply_beside_a_handoff_a_wait_that_ran_out_or_a_new_session()
    {
        const string timeout = "<foxwarm-system kind=\"event\" type=\"wait-timeout\" seconds=\"60\">\nwait timeout\n</foxwarm-system>";
        const string child = "<foxwarm-system kind=\"session-boundary\" event=\"new-child\" parentSessionId=\"p\" currentSessionId=\"s\" />";
        static JsonObject User(string text) => new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };
        static JsonObject Call(string? text, string name) => new()
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = text ?? "" }, new JsonObject
            {
                ["functionCall"] = new JsonObject { ["id"] = "c", ["name"] = name, ["args"] = new JsonObject { ["waitAnySessions"] = new JsonArray("w") } },
            }),
        };
        static bool Unattended(params JsonObject[] rows)
        {
            for (var index = 0; index < rows.Length; index++)
                rows[index]["__meta"] = new JsonObject { ["seq"] = index + 1 };
            var state = new Run().Entry.WithState(value => value);
            foreach (var row in rows)
                state.History.Add(HistoryMessage.FromJson(row));
            return SessionTurnResult.IsUnattended(state, [rows[^1]], rows.Length);
        }

        Assert.True(Unattended(User(Typed), Call("Started; I'll report back.", "wait"), User(Peer)));
        Assert.False(Unattended(User(Typed), Call(null, "wait"), User(Peer)));
        // Words beside an ordinary call are no reply.
        Assert.False(Unattended(User(Typed), Call("Let me look.", "exec"), User(Peer)));
        Assert.True(Unattended(User(Typed), Call(null, "wait"), User(timeout)));
        Assert.True(Unattended(User(Typed), User(child)));
    }

    [Fact]
    public async Task Stopped_failed_and_truncated_turns_stay_continuable()
    {
        var stopped = new Run();
        stopped.Chat.QueueAwaitingResult();
        await stopped.Queue(Notice);
        var processing = stopped.Registry.Runner.ProcessQueueAsync("s");
        await stopped.Chat.WaitForStarted("s");
        await stopped.Registry.Control.StopAsync("s");
        await processing;
        Assert.True(stopped.Incomplete);
        // Continue finishes the stopped turn, which may end quietly too.
        await stopped.Continue(Empty());
        Assert.False(stopped.Incomplete);

        var failed = new Run();
        failed.Chat.QueueFailure(new InvalidOperationException("synthetic failure"));
        await failed.Queue(Notice);
        await failed.Registry.Runner.ProcessQueueAsync("s");
        Assert.True(failed.Incomplete);

        foreach (var cut in new[]
        {
            Reasoning() with { TruncatedStopReason = "max_tokens" },
            Reasoning() with { FinishReason = "length" },
            Empty() with { Stop = ModelStop.Refusal },
        })
        {
            var run = new Run();
            await run.Turn(Notice, cut);
            Assert.True(run.Incomplete);
        }

        // Continuing a person's unanswered message still waits for the reply.
        var asked = new Run();
        await asked.Turn(Typed, Empty());
        await asked.Continue(Reasoning());
        Assert.True(asked.Incomplete);
    }
}
