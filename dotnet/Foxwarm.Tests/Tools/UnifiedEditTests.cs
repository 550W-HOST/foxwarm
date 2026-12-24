using System.Text.Json.Nodes;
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
                .Apply("aaa").Content
        );
        Assert.Equal(
            "XYef",
            UnifiedEdit
                .Parse(
                    Args(
                        """{"filePath":"file","edits":[{"oldText":"ab","newText":"X"},{"oldText":"cd","newText":"Y"}]}"""
                    )
                )
                .Apply("abcdef").Content
        );
        Assert.Equal(
            "β\r\n\r$&\n",
            UnifiedEdit
                .Parse(
                    Args(
                        """{"filePath":"file","edits":[{"oldText":"α","newText":"β"},{"oldText":"β","newText":""},{"oldText":"γ","newText":"$&"}]}"""
                    )
                )
                .Apply("α\r\nβ\rγ\n").Content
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

    [Fact]
    public void Span_deletes_through_the_first_end_after_the_complete_start()
    {
        var edit = UnifiedEdit.Parse(Args("""
            {"filePath":"file","oldText":"start END","oldTextEnd":"END\r\n","newText":""}
            """));
        var (text, result) = edit.Apply("END\r\nstart END\r\nbody\r\nEND\r\nkeep END\r\n");
        Assert.Equal("END\r\nkeep END\r\n", text);
        Assert.Equal("Replaced lines 2–4 (3 lines).", result["output"]!.GetValue<string>());
        Assert.True(JsonNode.DeepEquals(result["replacedLines"], JsonNode.Parse(
            """[{"editIndex":0,"startLine":2,"endLine":4}]""")));
    }

    [Fact]
    public void Batch_reports_only_spans_with_original_line_numbers_and_item_indices()
    {
        var edit = UnifiedEdit.Parse(Args("""
            {"filePath":"file","edits":[
              {"oldText":"[","oldTextEnd":"]","newText":"$&"},
              {"oldText":"first","newText":"one\ntwo"},
              {"oldText":"<","oldTextEnd":">","newText":""}
            ]}
            """));
        var (text, result) = edit.Apply("first\r<a\nb>[x]tail");
        Assert.Equal("one\ntwo\r$&tail", text);
        Assert.True(JsonNode.DeepEquals(result["replacedLines"], JsonNode.Parse("""
            [{"editIndex":2,"startLine":2,"endLine":3},{"editIndex":0,"startLine":3,"endLine":3}]
            """)));
        Assert.Equal("Edit 3: Replaced lines 2–3 (2 lines).\nEdit 1: Replaced line 3 (1 line).",
            result["output"]!.GetValue<string>());
    }

    [Theory]
    [InlineData("end start", "oldTextEnd")]
    [InlineData("start end start", "2 occurrences")]
    public void Span_requires_a_unique_start_and_a_following_end(string source, string error)
    {
        var edit = UnifiedEdit.Parse(Args("""
            {"filePath":"file","oldText":"start","oldTextEnd":"end","newText":""}
            """));
        var failure = Assert.Throws<InvalidDataException>(() => edit.Apply(source));
        Assert.Contains(error, failure.Message);
        Assert.DoesNotContain("replaceAll", failure.Message);
    }

    [Fact]
    public void Range_inside_a_span_overlaps_even_when_anchors_are_disjoint()
    {
        var edit = UnifiedEdit.Parse(Args("""
            {"filePath":"file","edits":[
              {"oldText":"inner","newText":"changed"},
              {"oldText":"start","oldTextEnd":"end","newText":""}
            ]}
            """));
        Assert.Contains("overlap", Assert.Throws<InvalidDataException>(() =>
            edit.Apply("start inner end")).Message);
    }

    [Theory]
    [InlineData("""{"filePath":"file","oldText":"a","oldTextEnd":"","newText":""}""")]
    [InlineData("""{"filePath":"file","oldText":"a","oldTextEnd":null,"newText":""}""")]
    [InlineData("""{"filePath":"file","oldText":"a","oldTextEnd":"z","newText":"","replaceAll":false}""")]
    [InlineData("""{"filePath":"file","edits":[{"oldText":"a","oldTextEnd":"z","newText":"","replaceAll":true}]}""")]
    [InlineData("""{"filePath":"file","oldTextEnd":"z","edits":[{"oldText":"a","newText":""}]}""")]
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
