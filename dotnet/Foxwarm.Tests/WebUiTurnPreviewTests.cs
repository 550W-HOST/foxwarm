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
    [InlineData(
        "Check <quote msg=\"x\">LOOKALIKE</quote> here",
        "Check <quote msg=\"x\">LOOKALIKE</quote> here"
    )]
    [InlineData("<quote msg=\"9-3\">down</quote> up", "<quote msg=\"9-3\">down</quote> up")]
    [InlineData(
        "See <pasted-text>a <quote msg=\"1\">b</quote></pasted-text><quote msg=\"2\">c</quote>",
        "See <pasted-text>a <quote msg=\"1\">b</quote></pasted-text>"
    )]
    [InlineData("<quote msg=\"4-9\"></quote>", "msg#4-9")]
    [InlineData("<quote block=\"B#3\"></quote>", "B#3")]
    [InlineData(
        "<quote file=\"/w/a.md\" node=\"box\" lines=\"3-4\">stop</quote>\nsay how\n\n<quote brief=\"main/a\" state=\"changed\">x</quote>\nwhy",
        "say how why"
    )]
    [InlineData("<quote file=\"/w/a.png\" region=\"1,2\"></quote>", "a.png")]
    [InlineData(
        "<quote msg=\"2\">ends &lt;/quote> &amp;lt;quote</quote>",
        "ends </quote> &lt;quote"
    )]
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
