using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;

namespace Foxwarm.Tests;

public sealed class WebUiTurnPreviewTests
{
    [Theory]
    [InlineData(
        "<quote msg=\"12\">earlier\ntext</quote>\nNo, use the other one.",
        "No, use the other one."
    )]
    [InlineData(
        "First <quote block=\"B#3\">summary</quote> then <quote msg=\"4-9\">x</quote> last",
        "First then last"
    )]
    [InlineData("<quote msg=\"12\">only this</quote>", "only this")]
    [InlineData("a <quote msg=\"12\">unclosed", "a <quote msg=\"12\">unclosed")]
    public void Preview_shows_the_senders_words_without_quotes(string text, string expected)
    {
        var message = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["text"] = text }),
        };
        Assert.Equal(expected, WebUiTurnIndex.Preview(message));
    }
}
