using Foxwarm.Channels;

namespace Foxwarm.Tests;

public sealed class QQBotMarkdownTests
{
    private static void Converts(string expected, params string[] input) =>
        Assert.Equal(expected, QQBotMarkdown.Convert(string.Join("\n", input)));

    [Fact]
    public void Supported_inline_constructs_pass_through_unchanged()
    {
        const string text =
            "**bold** __under__ _italic_ *star* ***both*** ~~gone~~ "
            + "[qq](https://www.qq.com) <https://doc.qq.com> `[x](y)` `` a`b ``";
        Converts(text, text);
        Converts("> quoted\n> lines\nplain", "> quoted", "> lines", "plain");
    }

    [Fact]
    public void Headings_keep_two_levels_and_bold_the_rest()
    {
        Converts(
            "# One\n## Two\n**Three**\n**Four**\n**Six**",
            "# One",
            "## Two ##",
            "### Three",
            "#### **Four**",
            "###### Six"
        );
    }

    [Fact]
    public void A_line_leading_hash_that_is_not_a_heading_cannot_become_one()
    {
        Converts("\u200B#123 fixed\n\u200B####### seven", "#123 fixed", "####### seven");
    }

    [Fact]
    public void Images_become_links_and_non_web_link_targets_become_text()
    {
        Converts(
            "[logo](https://e.example/a.png) and <https://e.example/b.png> and local",
            "![logo](https://e.example/a.png) and ![](https://e.example/b.png) and ![local](./x.png)"
        );
        Converts(
            "file (src/a.cs) src/a.cs mail (mailto:a@b.example) [web](http://e.example \"t\")",
            "[file](src/a.cs) [src/a.cs](src/a.cs) [mail](mailto:a@b.example) [web](http://e.example \"t\")"
        );
        Converts("`![x](./y.png)` stays", "`![x](./y.png)` stays");
    }

    [Fact]
    public void Tables_become_lists_separated_from_surrounding_text()
    {
        Converts(
            "Intro:\n\n- **Alice** · Age: 30 · City: Paris\n- **Bob | Jr** · City: Rome Italy\n\nAfter",
            "Intro:",
            "| Name | Age | City |",
            "|------|----:|:-----|",
            "| Alice | 30 | Paris |",
            "| Bob \\| Jr | | Rome<br>Italy |",
            "After"
        );
        Converts("- Name · Age", "| Name | Age |", "| --- | --- |");
        // Not a table: no pipe in the second line, or mismatched cells.
        Converts("a | b\n\n***", "a | b", "---");
        Converts("a | b\n| - |", "a | b", "| - |");
    }

    [Fact]
    public void Lists_nest_by_four_spaces_and_are_separated_from_text()
    {
        Converts(
            "Steps:\n\n1. one\n    - a\n        - deep\n2. two\n   continued\n\nDone",
            "Steps:",
            "1. one",
            "  - a",
            "    - deep",
            "2. two",
            "   continued",
            "Done"
        );
        Converts("- a\n\n- b\n    - c", "- a", "", "- b", "\t- c");
        Converts("Not 1.5x\n+1 vote", "Not 1.5x", "+1 vote");
    }

    [Fact]
    public void Fenced_code_is_verbatim_with_a_backtick_fence_that_closes()
    {
        Converts(
            "Code:\n\n````python\n# comment\nx = \"```\" [a](b)\n````\nafter",
            "Code:",
            "~~~python",
            "# comment",
            "x = \"```\" [a](b)",
            "~~~",
            "after"
        );
        Converts("```\n| a | b |\n|---|---|\n```", "```", "| a | b |", "|---|---|");
        Converts(
            "- a\n    - b\n      ```sh\n      ls\n      ```",
            "- a",
            "  - b",
            "    ```sh",
            "    ls",
            "    ```"
        );
    }

    [Fact]
    public void Thematic_breaks_are_separated_so_they_cannot_underline_a_heading()
    {
        Converts("Above\n\n***\nBelow", "Above", "---", "Below");
        Converts("x\n\n***", "x", "* * *");
    }

    [Fact]
    public void Line_endings_and_blank_runs_are_normalized()
    {
        Converts("a\n\nb", "a\r\n\r\n\r\nb\r\n\r\n");
        Assert.Equal("", QQBotMarkdown.Convert("\n \n"));
    }
}
