using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;

namespace Foxwarm.Tests;

public sealed class ConversationFileCaptionTests
{
    private static JsonObject Read(string source) => ConversationAttachments.Read(JsonNode.Parse(source)!.AsObject())!;

    [Theory]
    [InlineData("""{"id":"c","name":"send_file","args":{"filePath":"a.zip","caption":"Use this one"}}""")]
    [InlineData("""{"id":"c","name":"ctl","args":{"command":"file send a.zip --caption @note","values":{"note":"Use this one"}}}""")]
    public void A_folded_send_keeps_its_caption(string call)
    {
        var read = Read($$"""{"role":"model","parts":[{"functionCall":{{call}}}]}""");
        Assert.Equal("Use this one", (string?)read["parts"]![0]!["functionCall"]!["args"]!["caption"]);
    }

    [Fact]
    public void A_folded_script_keeps_only_the_captions_of_its_calls()
    {
        // This part of a paused run returns no file; a later one can.
        var read = Read("""{"role":"tool","parts":[{"functionResponse":{"tool_use_id":"s","name":"run_script","response":{"status":"paused"},"__meta":{"toolScriptSubCalls":[{"id":"1","name":"exec","argsSummary":"private"},{"id":"2","name":"send_file","fileCaption":{"deliveryId":"d","text":"Two\nlines"}}]}}}]}""");
        var response = read["parts"]![0]!["functionResponse"]!;
        Assert.True(JsonNode.DeepEquals(response["__meta"], JsonNode.Parse("""{"toolScriptSubCalls":[{"fileCaption":{"deliveryId":"d","text":"Two\nlines"}}]}""")), response.ToJsonString());
        Assert.DoesNotContain("private", read.ToJsonString());
    }
}
