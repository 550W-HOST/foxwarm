using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests.Tools;

// The golden texts the shared TypeScript formatter is tested against
// (packages/shared/src/toolResponseFormatting.test.ts): model and WebUI text must be identical,
// and tool-call arguments must preview alike in the WebUI and Main server records.
public sealed class ToolResponseFormattingParityTests
{
    private static JsonObject Fixtures() =>
        JsonNode
            .Parse(
                File.ReadAllText(
                    Path.Combine(
                        AppContext.BaseDirectory,
                        "Tools",
                        "Fixtures",
                        "toolResponseFormatting.fixtures.json"
                    )
                )
            )!
            .AsObject();

    [Fact]
    public void PayloadTextsMatchTheSharedFormatter()
    {
        var cases = Fixtures()["payload"]!.AsArray();
        Assert.NotEmpty(cases);
        foreach (var item in cases)
            Assert.Equal(
                (Name: item!["name"]!.GetValue<string>(), Text: item["text"]!.GetValue<string>()),
                (
                    Name: item["name"]!.GetValue<string>(),
                    Text: ToolResponseFormatting.Format(item["value"]?.DeepClone())
                )
            );
    }

    [Fact]
    public void ToolScriptTextsMatchTheSharedFormatter()
    {
        var cases = Fixtures()["toolScript"]!.AsArray();
        Assert.NotEmpty(cases);
        foreach (var item in cases)
        {
            var value = item!["value"]?.DeepClone();
            var native = value?.ToJsonString();
            Assert.Equal(
                (Name: item["name"]!.GetValue<string>(), Text: item["text"]!.GetValue<string>()),
                (
                    Name: item["name"]!.GetValue<string>(),
                    Text: ToolResponseFormatting.FormatToolScriptExecution(value)
                )
            );
            Assert.Equal(native, value?.ToJsonString());
        }
    }

    [Fact]
    public void ArgumentTextsMatchTheSharedFormatter()
    {
        var cases = Fixtures()["arguments"]!.AsArray();
        Assert.NotEmpty(cases);
        foreach (var item in cases)
        {
            var name = item!["name"]!.GetValue<string>();
            Assert.Equal(
                (Name: name, Text: item["text"]!.GetValue<string>()),
                (Name: name, Text: ToolResponseFormatting.FormatArguments(item["value"]?.DeepClone(), false))
            );
            Assert.Equal(
                (Name: name, Text: item["line"]!.GetValue<string>()),
                (Name: name, Text: ToolResponseFormatting.FormatArguments(item["value"]?.DeepClone(), true))
            );
        }
    }
}
