using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Tests;

public sealed class HistorySearchSnippetTests
{
    private static int Elements(string text) => new StringInfo(text).LengthInTextElements;

    [Fact]
    public void Tool_calls_reasoning_and_tool_output_never_reach_a_snippet()
    {
        var call = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject { ["text"] = "planning the echo", ["thought"] = true },
                new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["name"] = "echo",
                        ["args"] = new JsonObject { ["a"] = "ok" },
                        ["rawArgsText"] = "{\"a\":\"ok\"}",
                    },
                }
            ),
        };
        Assert.Equal("", HistorySearchSnippet.For(call, "echo")["text"]!.GetValue<string>());
        var response = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["name"] = "echo",
                        ["response"] = new JsonObject { ["output"] = "ok" },
                    },
                }
            ),
        };
        Assert.Equal("", HistorySearchSnippet.For(response, "ok")["text"]!.GetValue<string>());
        var mixed = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject { ["text"] = "Running echo now." },
                new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["name"] = "echo",
                        ["args"] = new JsonObject(),
                    },
                }
            ),
        };
        Assert.Equal(
            "Running echo now.",
            HistorySearchSnippet.For(mixed, "echo")["text"]!.GetValue<string>()
        );
    }

    [Fact]
    public void Event_reports_never_reach_a_snippet_but_messages_do()
    {
        JsonObject Wrapped(string system) =>
            new()
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["system"] = system }),
            };
        var finished = Wrapped(
            "<foxwarm-system kind=\"event\" type=\"background-process-finished\">\n"
                + "[solar-bell] Finished: exit code 0, 18.5s\ncommand: `python3 fetch.py` HTTPError 403\n</foxwarm-system>"
        );
        Assert.Equal("", HistorySearchSnippet.For(finished, "python3")["text"]!.GetValue<string>());
        var message = Wrapped(
            "<foxwarm-message type=\"inter-agent\" sourceSessionId=\"main/a\">\nThe report is ready.\n</foxwarm-message>"
        );
        Assert.Equal(
            "The report is ready.",
            HistorySearchSnippet.For(message, "report")["text"]!.GetValue<string>()
        );
        // Older history kept the whole wrapper as an input's text.
        var legacy = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(
                new JsonObject { ["text"] = finished["parts"]![0]!["system"]!.GetValue<string>() }
            ),
        };
        Assert.Equal("", HistorySearchSnippet.For(legacy, "python3")["text"]!.GetValue<string>());
        Assert.False(HistorySearchSnippet.Readable(legacy, 3));
        // Text that only mentions a wrapper is what someone wrote.
        var quoted = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["text"] = "The report said <foxwarm-system kind=\"event\"> python3 failed.",
                }
            ),
        };
        Assert.True(HistorySearchSnippet.Readable(quoted, 4));
    }

    [Fact]
    public void An_unavailable_source_shows_no_event_report_from_its_indexed_text()
    {
        var indexed = string.Join(
            "\n",
            VectorText.Message(VectorFixture.Message("Please fetch the violet prices")),
            VectorText.Message(
                new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray(
                        new JsonObject
                        {
                            ["system"] =
                                "<foxwarm-system kind=\"event\" type=\"background-process-finished\">\n"
                                + "[solar-bell] Finished: exit code 0\nviolet-private-stdout\n</foxwarm-system>",
                        }
                    ),
                }
            ),
            VectorText.Message(VectorFixture.Message("The violet prices are in.", "model"))
        );
        var text = HistorySearchSnippet.ForIndexedText(indexed, "violet")[
            "text"
        ]!.GetValue<string>();
        Assert.Contains("Please fetch the violet prices", text);
        Assert.Contains("The violet prices are in.", text);
        Assert.DoesNotContain("violet-private-stdout", text);
        Assert.DoesNotContain("background-process-finished", text);
        Assert.DoesNotContain("Finished", text);
    }

    [Fact]
    public void Every_snippet_keeps_at_most_the_length_ellipses_included()
    {
        var words = string.Join(' ', Enumerable.Range(0, 200).Select(index => $"word{index}"));
        var middle = HistorySearchSnippet.For(VectorFixture.Message(words), "word100")[
            "text"
        ]!.GetValue<string>();
        Assert.StartsWith("…", middle);
        Assert.EndsWith("…", middle);
        Assert.Contains("word100", middle);
        Assert.True(Elements(middle) <= HistorySearchSnippet.Length, Elements(middle).ToString());
        var start = HistorySearchSnippet.For(VectorFixture.Message(words), "word1")[
            "text"
        ]!.GetValue<string>();
        Assert.StartsWith("word0", start);
        Assert.EndsWith("…", start);
        // A cut before a space drops the space.
        Assert.InRange(
            Elements(start),
            HistorySearchSnippet.Length - 1,
            HistorySearchSnippet.Length
        );
        // Emoji count as one text element each.
        var emoji = string.Concat(Enumerable.Repeat("🦊", 400));
        var foxes = HistorySearchSnippet.For(VectorFixture.Message(emoji), "")[
            "text"
        ]!.GetValue<string>();
        Assert.Equal(HistorySearchSnippet.Length, Elements(foxes));
    }

    [Fact]
    public void An_unavailable_source_gets_the_same_rule_from_its_indexed_text()
    {
        var indexed =
            "Rounding rule for invoice lines\n[call:echo] {\"a\":\"ok\"}\n[tool:echo] ok\n"
            + string.Join(' ', Enumerable.Repeat("more words", 200));
        var snippet = HistorySearchSnippet.ForIndexedText(indexed, "rounding");
        var text = snippet["text"]!.GetValue<string>();
        Assert.StartsWith("Rounding rule for invoice lines more words", text);
        Assert.DoesNotContain("[call:", text);
        Assert.DoesNotContain("[tool:", text);
        Assert.InRange(
            Elements(text),
            HistorySearchSnippet.Length - 1,
            HistorySearchSnippet.Length
        );
        Assert.Equal("other", snippet["speaker"]!.GetValue<string>());
    }

    [Fact]
    public void A_CTX_BLOCK_hit_shows_its_summary_without_the_card_header()
    {
        var card = new ArchiveBlockRecord(
            "main/a",
            "main",
            1,
            1,
            "message",
            1,
            1,
            null,
            1,
            1,
            1000,
            2000,
            "violet note about the rounding rule",
            null,
            3000,
            5
        ).ToMessage();
        Assert.StartsWith(
            "[CTX-BLOCK L1 B#1 raw#1",
            card["parts"]![0]!["text"]!.GetValue<string>()
        );
        var snippet = HistorySearchSnippet.For(card, "rounding");
        Assert.Equal("violet note about the rounding rule", snippet["text"]!.GetValue<string>());
        Assert.Equal("other", snippet["speaker"]!.GetValue<string>());
    }
}
