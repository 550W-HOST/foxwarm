using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Xunit.Abstractions;

namespace Foxwarm.Tests;

public sealed class EditNotFoundTests(ITestOutputHelper log)
{
    private const string Plain =
        "Could not find oldText in file. Make sure whitespace matches exactly.";

    private const string Source =
        "# Notes\n\nThe mount host has `export MINDUCTOR_MOUNT_GAME_PORT=1` in its profile.\n\n"
        + "```cs\nif (ready)\n{\n        var port = 8080;\n        Start(port);\n        Log(\"started the service\");\n}\n```\n";

    private string Failure(string content, string oldText)
    {
        var message = EditNotFound.Message(content, oldText);
        log.WriteLine($"--- oldText: {oldText}\n{message}");
        return message;
    }

    [Fact]
    public void Extra_backslashes_are_reported_on_the_matching_part_of_the_line()
    {
        var message = Failure(Source, "has \\`export MINDUCTOR_MOUNT_GAME_PORT=1\\`");
        Assert.StartsWith(
            Plain
                + "\nClosest passage in the file, line 3 (nothing was changed):\n3| The mount host",
            message
        );
        Assert.Contains("- Backslashes: oldText has 2, the file passage has 0.", message);
        Assert.Contains("file:    has `export MINDUCTOR_MOUNT_GAME_PORT=1`\n", message);
        Assert.Contains("oldText: has \\`export", message);
    }

    [Fact]
    public void Wrong_indentation_and_line_endings_are_named()
    {
        var spaces = Failure(Source, "    var port = 8080;\n    Start(port);");
        Assert.Contains(", line", spaces);
        foreach (var line in new[] { 8, 9 })
            Assert.Contains(
                $"Line {line}: indentation differs: the file has 8 spaces, oldText has 4 spaces.",
                spaces
            );
        var tabs = Failure("a {\n\tfirst();\n\tsecond();\n}\n", "    first();\n    second();");
        Assert.Contains("the file has 1 tab, oldText has 4 spaces.", tabs);
        var crlf = Failure("alpha one\r\nbeta two\r\ngamma\r\n", "alpha one\nbeta two\n");
        Assert.Contains("the file uses CRLF", crlf);
        Assert.DoesNotContain("- Line 1", crlf);
    }

    [Fact]
    public void A_stale_word_and_a_changed_line_in_a_block_are_shown()
    {
        var word = Failure(
            Source,
            "The mount host has `export MINDUCTOR_MOUNT_GAME_PORT=1` in its config."
        );
        Assert.Contains(
            "file:    The mount host has `export MINDUCTOR_MOUNT_GAME_PORT=1` in its profile.",
            word
        );
        var block = Failure(
            Source,
            "if (ready)\n{\n        var port = 9090;\n        Start(port);\n        Log(\"started the service\");\n}"
        );
        Assert.Contains("lines 6–11", block);
        Assert.Contains(
            "- Line 8:\n    file:            var port = 8080;\n    oldText:         var port = 9090;",
            block
        );
        Assert.Equal(1, block.Split("    file:").Length - 1);
        var missing = Failure(
            Source,
            "if (ready)\n{\n        var port = 8080;\n        Log(\"started the service\");\n}"
        );
        Assert.Contains("Line 9 is missing from oldText:         Start(port);", missing);
        var trailing = Failure("first line \nsecond line\n", "first line\nsecond line");
        Assert.Contains("the file has a space, oldText has the end of the line", trailing);
        var lookalike = Failure("say “hello” to everyone\n", "say \"hello\" to everyone");
        Assert.Contains("U+201C", lookalike);
    }

    // The line's end matters when oldText ends with a line break, also on a block's last line.
    [Theory]
    [InlineData("return result;\n", "return result\n", "file:    return result;")]
    [InlineData(
        "if (x)\n    return result; // why\n",
        "if (x)\n    return result\n",
        "file:        return result; // why"
    )]
    [InlineData("foo bar\n", "foo bar:", "oldText: foo bar:")]
    [InlineData("foo bar:\nbaz\n", "foo bar\nbaz:", "oldText: baz:")]
    public void Differences_at_line_ends_are_reported(
        string content,
        string oldText,
        string expected
    )
    {
        var message = Failure(content, oldText);
        Assert.Contains(expected, message);
        Assert.DoesNotContain("Only the line breaks differ", message);
    }

    [Fact]
    public void Line_breaks_are_judged_only_where_oldText_covers_them()
    {
        var outside = Failure("one two\nthree four\r\n", "one two\nthree fours");
        Assert.DoesNotContain("Line endings", outside);
        Assert.Contains("- Line 2:", outside);
        var blank = Failure("head\n\n  body();\n\ntail\n", "\n    body();\n\n");
        Assert.Contains("lines 2–4", blank);
        Assert.Contains("- Line 3: indentation differs", blank);
        Assert.Equal(1, blank.Split("\n- Line").Length - 1);
        var missing = Failure("alpha\nbeta", "alpha\nbeta\n");
        Assert.EndsWith("Differences:\n- Only the line breaks differ.", missing);
    }

    [Theory]
    [InlineData("nothing here resembles the request at all")]
    [InlineData("xyz")]
    [InlineData("   \n  ")]
    public void Dissimilar_text_keeps_the_plain_message(string oldText) =>
        Assert.Equal(Plain, EditNotFound.Message(Source, oldText));

    [Fact]
    public void The_report_is_bounded_and_the_search_is_cheap_on_a_large_file()
    {
        var content = new StringBuilder();
        for (var index = 0; index < 200_000; index++)
            content.Append(
                $"    entry {index:D6}: value = {index * 7919 % 100003}, state = ready\n"
            );
        content
            .Append(new string('x', 5000))
            .Append(" the needle sentence sits in a long line ")
            .Append('y', 5000);
        var text = content.ToString();
        var lines = text.Split('\n');
        var block = string.Join('\n', lines[150_000..150_200]).Replace("ready", "readv");
        var changed = string.Join('\n', lines[120_000..120_005]).Replace("120002", "999999");
        foreach (
            var oldText in new[]
            {
                block,
                changed,
                "the needle sentence sat in a long line",
                new string('q', 19_000),
            }
        )
        {
            var clock = Stopwatch.StartNew();
            var message = EditNotFound.Message(text, oldText);
            log.WriteLine(
                $"{text.Length} characters, oldText {oldText.Length}: {clock.ElapsedMilliseconds} ms, message {message.Length}"
            );
            log.WriteLine(message);
            Assert.True(message.Length < 6000);
            Assert.True(clock.Elapsed < TimeSpan.FromSeconds(10));
            Assert.Equal(oldText[0] == 'q', message == Plain);
        }
    }

    [Fact]
    public void Batches_name_the_failing_entry_and_apply_nothing()
    {
        var edit = UnifiedEdit.Parse(
            JsonNode
                .Parse(
                    """{"filePath":"f","edits":[{"oldText":"first","newText":"1"},{"oldText":"the secnd line","newText":"2"}]}"""
                )!
                .AsObject()
        );
        var failure = Assert.Throws<InvalidDataException>(() =>
            edit.Apply("first\nthe second line\n")
        );
        Assert.StartsWith(
            "Edit 2: " + Plain + "\nClosest passage in the file, line 2",
            failure.Message
        );
    }
}
