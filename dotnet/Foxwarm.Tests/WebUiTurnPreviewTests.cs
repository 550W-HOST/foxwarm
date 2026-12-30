using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class WebUiTurnPreviewTests
{
    [Fact]
    public void The_first_run_opening_is_no_turn_and_is_never_quoted_or_found_as_one()
    {
        var opening = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject
            {
                ["system"] = SessionBoundary.FirstRunOpening("main", "", TimeZoneInfo.Utc),
            }),
        };
        Assert.Null(WebUiTurnIndex.Turn(1, 1, opening));
        Assert.False(WebUiSessionFind.Matches(1, opening, "first-run setup", conversation: true));
        Assert.True(WebUiSessionFind.Matches(1, opening, "first-run setup", conversation: false));
        Assert.False(HistorySearchSnippet.Readable(opening, 1));
        opening["parts"]!.AsArray().Add((JsonNode)new JsonObject { ["text"] = "Call me Ming." });
        Assert.DoesNotContain("first-run", HistorySearchSnippet.For(opening, "Ming").ToJsonString());
    }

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
    [InlineData(
        "<quote msg=\"2\">x</quote>Ask <ref session=\"main/a\" notify=\"true\">Release &amp; notes</ref> to use <ref model=\"opus\"/> in <ref node=\"box\" path=\"/srv/app/\"/> on <ref node=\"pc\"/>",
        "Ask Release & notes to use opus in box:/srv/app on pc"
    )]
    [InlineData("<ref session=\"main/a\"></ref> <ref node=\"pc\" path=\"C:\\\"/> <ref node=\"pc\" path=\"C:\\w\\\"/>", "main/a pc:C:\\ pc:C:\\w")]
    [InlineData("<ref node='box'/> <ref other=\"x\"/> <ref session=\"a\">open", "<ref node='box'/> <ref other=\"x\"/> <ref session=\"a\">open")]
    [InlineData(
        "<pasted-text><ref model=\"a\"/></pasted-text> <ref model=\"b\"/>",
        "<pasted-text><ref model=\"a\"/></pasted-text> b"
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
