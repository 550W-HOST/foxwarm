using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ConversationReasoningTests
{
    private static JsonObject Message(string role, long seq, params JsonObject[] parts) => new()
    {
        ["role"] = role,
        ["__meta"] = new JsonObject { ["seq"] = seq },
        ["parts"] = new JsonArray(parts),
    };

    private static JsonObject Thinking(string? thinking = "") => new() { ["thinking"] = thinking ?? "" };
    private static JsonObject TextPart(string text) => new() { ["text"] = text };
    private static JsonObject Call(string id) => new()
    {
        ["functionCall"] = new JsonObject { ["id"] = id, ["name"] = "exec" },
    };

    [Fact]
    public void Empty_reasoning_hands_off_badges_across_messages_to_a_visible_text_row()
    {
        var first = Message("model", 1, Thinking());
        first["__meta"]!["usage"] = new JsonObject { ["reasoningTokens"] = 42 };
        var second = Message("model", 2, Thinking(), TextPart("…"));
        var row = new ConversationRow(second, "text", 1);

        ConversationReasoning.Apply([first, second], [row]);

        Assert.NotNull(row.ReasoningBadges);
        var badges = row.ReasoningBadges!;
        Assert.Equal(2, badges.Count);
        Assert.Equal(42, SessionWait.Number(badges[0]!["reasoningTokens"]));
        Assert.Single(badges[0]!.AsObject());
        Assert.Equal(0, badges[1]!.AsObject().Count);
    }

    [Fact]
    public void Reasoning_runs_follow_original_parts_and_a_tool_consumes_the_handoff()
    {
        var response = Message("model", 1, Thinking(), new JsonObject(), Thinking(), TextPart("…"));
        response["__meta"]!["usage"] = new JsonObject { ["reasoningTokens"] = 7 };
        var textRow = new ConversationRow(response, "text", 3);

        ConversationReasoning.Apply([response], [textRow]);

        Assert.Equal(2, textRow.ReasoningBadges!.Count);
        Assert.Equal(7, SessionWait.Number(textRow.ReasoningBadges[0]!["reasoningTokens"]));
        Assert.Equal(0, textRow.ReasoningBadges[1]!.AsObject().Count);

        var beforeTool = Message("model", 2, Thinking());
        var tool = Message("model", 3, Call("c1"));
        var afterTool = Message("model", 4, TextPart("…"));
        var afterRow = new ConversationRow(afterTool, "text", 0);

        ConversationReasoning.Apply([beforeTool, tool, afterTool], [afterRow]);

        Assert.Null(afterRow.ReasoningBadges);
    }

    [Fact]
    public void Hidden_reasoning_is_not_copied_and_boundaries_stop_handoff()
    {
        var raw = new JsonObject { ["thinking"] = "secret-thinking" };
        var evidence = new JsonObject();
        ConversationReasoning.CopyEvidence(raw, evidence);
        Assert.DoesNotContain("secret", evidence.ToJsonString());
        Assert.Equal("…", SessionWait.Text(evidence["thinking"]));

        var emptyEvidence = new JsonObject();
        ConversationReasoning.CopyEvidence(new JsonObject { ["thinking"] = "  " }, emptyEvidence);
        Assert.Equal("", SessionWait.Text(emptyEvidence["thinking"]));

        var nonEmpty = Message("model", 1, evidence, TextPart("…"));
        var nonEmptyRow = new ConversationRow(nonEmpty, "text", 1);
        ConversationReasoning.Apply([nonEmpty], [nonEmptyRow]);
        Assert.Null(nonEmptyRow.ReasoningBadges);

        var beforeUser = Message("model", 2, Thinking());
        var user = Message("user", 3, TextPart("question"));
        var afterUser = Message("model", 4, TextPart("…"));
        var afterRow = new ConversationRow(afterUser, "text", 0);
        ConversationReasoning.Apply([beforeUser, user, afterUser], [afterRow]);
        Assert.Null(afterRow.ReasoningBadges);
    }
}
