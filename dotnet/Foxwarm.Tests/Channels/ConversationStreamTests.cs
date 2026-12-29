using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Xunit;

namespace Foxwarm.Tests;

public sealed class ConversationStreamTests
{
    private static JsonObject Update(int sequence) => new()
    {
        ["type"] = sequence == 0 ? "model-stream-reset" : "model-stream-update",
        ["streamVersion"] = 2,
        ["streamId"] = "stream",
        ["sequenceStart"] = sequence,
        ["sequence"] = sequence,
    };

    private static JsonObject Text(string value) => new() { ["offset"] = 0, ["text"] = value };

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Joining_mid_stream_keeps_the_visible_body_and_call_identity_without_the_payload(bool ordered)
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "current", null, null);
        var stream = new ConversationStream();
        Assert.Null(stream.Draft(owner)["draft"]);
        var id = owner.BeginDraft("request");
        owner.PublishDraftProgress(new ResponsesStreamProgress(
            "secret thought", "Visible", [new ResponsesToolCallProgress(2, "call", "exec", "secret arguments")],
            ordered ? [new ResponsesStreamPart(0, "reasoning", SummaryIndex: 0, Text: "secret thought"),
                new ResponsesStreamPart(1, "text", ContentIndex: 0, Phase: "final_answer", Text: "Visible"),
                new ResponsesStreamPart(2, "tool-call")] : null));
        owner.FlushDraft();
        var frame = stream.Draft(owner);
        Assert.DoesNotContain("secret", frame.ToJsonString());
        var draft = frame["draft"]!.AsObject();
        Assert.Equal(id, draft["streamId"]!.GetValue<string>());
        var call = Assert.Single(draft["toolCalls"]!.AsArray());
        Assert.Equal("call", call!["id"]!.GetValue<string>());
        Assert.Equal("exec", call["name"]!.GetValue<string>());
        if (ordered)
        {
            Assert.Null(draft["text"]);
            Assert.Equal("reasoning", draft["parts"]![0]!["kind"]!.GetValue<string>());
            Assert.Equal("Visible", draft["parts"]![1]!["text"]!.GetValue<string>());
            Assert.Equal("final_answer", draft["parts"]![1]!["phase"]!.GetValue<string>());
        }
        else Assert.Equal("Visible", draft["text"]!.GetValue<string>());
        var buffered = Update(draft["sequence"]!.GetValue<int>());
        buffered["streamId"] = id;
        buffered["textDelta"] = Text("duplicate");
        Assert.Null(stream.Delta(buffered));
        owner.ClearDraft();
    }

    [Fact]
    public void Reasoning_occupies_one_position_and_hidden_increments_extend_visible_coverage()
    {
        var stream = new ConversationStream();
        Assert.NotNull(stream.Delta(Update(0)));
        for (var i = 0; i < 2; i++)
        {
            var update = Update(i + 1);
            update["reasoningDelta"] = Text("secret");
            update["partDeltas"] = new JsonArray(new JsonObject
            {
                ["kind"] = "reasoning", ["outputIndex"] = 0, ["summaryIndex"] = i,
                ["added"] = true, ["textDelta"] = Text("secret"),
            });
            var frame = stream.Delta(update);
            if (i == 0)
            {
                Assert.Equal("reasoning", frame!["partDeltas"]![0]!["kind"]!.GetValue<string>());
                Assert.DoesNotContain("secret", frame.ToJsonString());
            }
            else Assert.Null(frame);
        }
        var visible = Update(3);
        visible["textDelta"] = Text("Visible");
        visible["partDeltas"] = new JsonArray(
            new JsonObject { ["kind"] = "text", ["outputIndex"] = 1, ["textDelta"] = Text("Visible") },
            new JsonObject { ["kind"] = "image-generation", ["outputIndex"] = 2, ["status"] = "completed" });
        var delta = stream.Delta(visible)!;
        Assert.Equal(2, delta["sequenceStart"]!.GetValue<int>());
        Assert.Equal(3, delta["sequence"]!.GetValue<int>());
        Assert.Null(delta["textDelta"]);
        Assert.Equal("Visible", delta["partDeltas"]![0]!["textDelta"]!["text"]!.GetValue<string>());
        Assert.Equal("completed", delta["partDeltas"]![1]!["status"]!.GetValue<string>());
    }

    [Fact]
    public void Repeated_arguments_are_covered_by_trim_but_a_real_gap_is_preserved()
    {
        var stream = new ConversationStream();
        for (var sequence = 1; sequence <= 2; sequence++)
        {
            var update = Update(sequence);
            update["toolCallDeltas"] = new JsonArray(new JsonObject
            {
                ["index"] = 0, ["id"] = "call", ["name"] = "exec", ["argumentsDelta"] = Text("secret"),
            });
            var frame = stream.Delta(update);
            if (sequence == 1)
            {
                Assert.Equal("call", frame!["toolCallDeltas"]![0]!["id"]!.GetValue<string>());
                Assert.DoesNotContain("secret", frame.ToJsonString());
            }
            else Assert.Null(frame);
        }
        var trim = Update(3);
        trim["trimBeforeOutputIndex"] = 1;
        var trimmed = stream.Delta(trim)!;
        Assert.Equal(2, trimmed["sequenceStart"]!.GetValue<int>());
        Assert.Equal(1, trimmed["trimBeforeOutputIndex"]!.GetValue<int>());
        Assert.Null(stream.Delta(Update(4)));
        var jumped = Update(6);
        jumped["textDelta"] = Text("Next");
        var next = stream.Delta(jumped)!;
        Assert.Equal(6, next["sequenceStart"]!.GetValue<int>());
        Assert.Equal("Next", next["textDelta"]!["text"]!.GetValue<string>());
    }
}
