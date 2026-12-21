using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Mirrors sessionContinuation.test.ts: a child or fork the user just created starts with its
// opening rows only, which is no unfinished turn; anything after them is still waiting.
public sealed class SessionContinuationOpeningTests
{
    private static JsonObject System(string text) =>
        new()
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["system"] = text }),
        };

    private static JsonObject Opening(string kind) =>
        System(
            $"<foxwarm-system kind=\"session-boundary\" event=\"{kind}\" parentSessionId=\"p\" currentSessionId=\"p_fork\" currentNode=\"master\" time=\"2026-12-19 15:58:42 +0800\" seq=\"3\" />"
        );

    private static JsonObject Note() =>
        System("This session was created by the user as a child of session `p`.");

    private static JsonObject UserText(string text) =>
        new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    private static JsonObject Reply() =>
        new()
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = "Sure." }),
        };

    [Fact]
    public void A_new_child_or_fork_with_only_its_opening_rows_has_no_unfinished_turn()
    {
        Assert.False(SessionContinuation.IsIncomplete([Opening("user-child-created"), Note()]));
        Assert.False(
            SessionContinuation.IsIncomplete([
                UserText("go"),
                Reply(),
                Opening("history-inherited"),
                Note(),
            ])
        );
        Assert.False(SessionContinuation.IsIncomplete([Opening("new-child")]));
        // A model-created child writes the marker and its note in one string.
        Assert.False(
            SessionContinuation.IsIncomplete([
                System(
                    (string)Opening("new-child")["parts"]![0]!["system"]!
                        + "\nYou are a child session (new, empty context)."
                ),
            ])
        );
    }

    [Fact]
    public void A_fork_a_tool_call_created_still_runs_its_inherited_call()
    {
        var call = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["id"] = "c1",
                        ["name"] = "create_child_session",
                        ["args"] = new JsonObject
                        {
                            ["fork"] = true,
                            ["message"] = "Please reply.",
                        },
                    },
                }
            ),
        };
        var result = new JsonObject
        {
            ["role"] = "tool",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = "c1",
                        ["name"] = "create_child_session",
                        ["response"] = new JsonObject { ["output"] = "You are the forked child." },
                    },
                }
            ),
        };
        Assert.True(
            SessionContinuation.IsIncomplete([
                UserText("go"),
                call,
                result,
                Opening("history-inherited"),
                Note(),
            ])
        );
    }

    [Fact]
    public void Input_or_an_event_after_the_opening_rows_is_still_waiting_for_a_reply()
    {
        var input = System(
            "<foxwarm-message type=\"channel\" channelType=\"webui\" seq=\"4\">\nhello\n</foxwarm-message>"
        );
        var exec = System("<foxwarm-system kind=\"event\" type=\"exec-finished\" hint=\"x\" />");
        Assert.True(
            SessionContinuation.IsIncomplete([Opening("user-child-created"), Note(), input])
        );
        Assert.True(SessionContinuation.IsIncomplete([Opening("history-inherited"), Note(), exec]));
        Assert.True(
            SessionContinuation.IsIncomplete([
                Opening("user-child-created"),
                Note(),
                UserText("go"),
            ])
        );
        Assert.True(
            SessionContinuation.IsIncomplete([
                System("<foxwarm-system kind=\"session-boundary\" event=\"compact-started\" />"),
            ])
        );
    }

    // `/session fork` leaves a notice in the Session it forked; the command finished.
    private static JsonObject ForkNotice(string? message = null) =>
        System(SessionBoundary.ManualForkNotice("main", "main/branch", message, TimeZoneInfo.Utc));

    [Fact]
    public void A_fork_notice_after_a_finished_answer_leaves_the_Session_complete()
    {
        Assert.False(SessionContinuation.IsIncomplete([UserText("go"), Reply(), ForkNotice()]));
        Assert.False(
            SessionContinuation.IsIncomplete([
                UserText("go"),
                Reply(),
                ForkNotice("Try B."),
                ForkNotice(),
            ])
        );
        // Canonical append stamps seq into the opening tag.
        var stamped = (string)ForkNotice()["parts"]![0]!["system"]!;
        stamped = stamped.Replace(
            " initialMessage=\"(none)\">",
            " initialMessage=\"(none)\" seq=\"9\">"
        );
        Assert.False(SessionContinuation.IsIncomplete([UserText("go"), Reply(), System(stamped)]));
    }

    [Fact]
    public void A_fork_notice_does_not_hide_an_interrupted_turn_or_later_input()
    {
        Assert.True(SessionContinuation.IsIncomplete([UserText("go"), ForkNotice()]));
        Assert.True(
            SessionContinuation.IsIncomplete([
                UserText("go"),
                Reply(),
                ForkNotice(),
                UserText("next"),
            ])
        );
    }
}
