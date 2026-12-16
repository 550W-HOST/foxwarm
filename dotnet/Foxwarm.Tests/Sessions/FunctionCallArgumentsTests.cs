using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class FunctionCallArgumentsTests
{
    [Theory]
    [InlineData("{\"filePath\":\"a\",\"content\":\"x\",\"filePath\":\"b\"}")]
    [InlineData("{\"output\":{\"filePath\":\"a\",\"filePath\":\"b\"}}")]
    public void Duplicate_property_names_are_contained_per_call(string text)
    {
        var parsed = FunctionCallArguments.Parse(JsonValue.Create(text));

        Assert.Empty(parsed.Args);
        Assert.Equal(text, parsed.RawArgsText);
        Assert.StartsWith("Invalid tool arguments JSON: ", parsed.ArgsParseError);
        Assert.Contains("filePath", parsed.ArgsParseError);
    }

    [Fact]
    public void Direct_object_with_duplicate_property_names_is_contained()
    {
        var input = JsonNode.Parse("{\"filePath\":\"a\",\"filePath\":\"b\"}");

        var parsed = FunctionCallArguments.Parse(input);

        Assert.Empty(parsed.Args);
        Assert.StartsWith("Invalid tool arguments JSON: ", parsed.ArgsParseError);
    }

    [Fact]
    public void Completions_output_keeps_a_valid_sibling_of_a_duplicate_key_call()
    {
        var response = (JsonObject)JsonNode.Parse(
            """
            {"choices":[{"message":{"role":"assistant","content":"","tool_calls":[
              {"id":"call_bad","type":"function","function":{"name":"write",
                "arguments":"{\"filePath\":\"a\",\"content\":\"x\",\"filePath\":\"b\"}"}},
              {"id":"call_ok","type":"function","function":{"name":"read",
                "arguments":"{\"filePath\":\"a\"}"}}
            ]}}]}
            """
        )!;

        var message = CompletionsCanonicalConverter.ConvertAssistant(response, "test/model", 0, 0);

        var calls = ((JsonArray)message["parts"]!)
            .Select(part => part?["functionCall"] as JsonObject)
            .OfType<JsonObject>()
            .ToArray();
        Assert.Equal(2, calls.Length);
        Assert.Empty((JsonObject)calls[0]["args"]!);
        Assert.Contains("filePath", SessionWait.Text(calls[0]["argsParseError"]));
        Assert.Equal("a", SessionWait.Text(calls[1]["args"]!["filePath"]));
        Assert.Null(calls[1]["argsParseError"]);
    }
}
