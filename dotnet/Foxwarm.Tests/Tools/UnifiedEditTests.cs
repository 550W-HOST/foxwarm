using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class UnifiedEditTests
{
    private static JsonObject Args(string json) => JsonNode.Parse(json)!.AsObject();

    [Fact]
    public void Original_source_matching_supports_literal_values_adjacent_ranges_and_nonoverlapping_occurrences()
    {
        Assert.Equal(
            "ba",
            UnifiedEdit
                .Parse(
                    Args("""{"filePath":"file","oldText":"aa","newText":"b","replaceAll":true}""")
                )
                .Apply("aaa")
        );
        Assert.Equal(
            "XYef",
            UnifiedEdit
                .Parse(
                    Args(
                        """{"filePath":"file","edits":[{"oldText":"ab","newText":"X"},{"oldText":"cd","newText":"Y"}]}"""
                    )
                )
                .Apply("abcdef")
        );
        Assert.Equal(
            "β\r\n\r$&\n",
            UnifiedEdit
                .Parse(
                    Args(
                        """{"filePath":"file","edits":[{"oldText":"α","newText":"β"},{"oldText":"β","newText":""},{"oldText":"γ","newText":"$&"}]}"""
                    )
                )
                .Apply("α\r\nβ\rγ\n")
        );
        Assert.Throws<InvalidDataException>(() =>
            UnifiedEdit
                .Parse(Args("""{"filePath":"file","oldText":"x","newText":"","replaceAll":true}"""))
                .Apply("absent")
        );
        Assert.Throws<InvalidDataException>(() =>
            UnifiedEdit
                .Parse(Args("""{"filePath":"file","oldText":"a","newText":"b"}"""))
                .Apply("a a")
        );
        Assert.Throws<InvalidDataException>(() =>
            UnifiedEdit
                .Parse(
                    Args(
                        """{"filePath":"file","edits":[{"oldText":"ab","newText":""},{"oldText":"bc","newText":""}]}"""
                    )
                )
                .Apply("abc")
        );
    }

    [Theory]
    [InlineData("{\"filePath\":\"file\",\"oldText\":\"\",\"newText\":\"\"}")]
    [InlineData("{\"filePath\":\"file\",\"oldText\":\"a\"}")]
    [InlineData("{\"filePath\":\"file\",\"oldText\":\"a\",\"newText\":\"\",\"replaceAll\":null}")]
    [InlineData("{\"filePath\":\"file\",\"edits\":[]}")]
    [InlineData("{\"filePath\":\"file\",\"edits\":[null]}")]
    [InlineData(
        "{\"filePath\":\"file\",\"edits\":[{\"oldText\":\"a\",\"newText\":\"\"}],\"replaceAll\":true}"
    )]
    [InlineData("{\"apply_patch\":\"patch\",\"filePath\":\"file\"}")]
    [InlineData("{\"apply_patch\":\"patch\",\"replaceAll\":false}")]
    public void Invalid_or_mixed_forms_reject(string json) =>
        Assert.Throws<InvalidDataException>(() => UnifiedEdit.Parse(Args(json)));
}
