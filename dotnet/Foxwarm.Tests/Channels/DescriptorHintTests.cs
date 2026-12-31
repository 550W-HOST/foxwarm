using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Channels.WebUi;
using Foxwarm.Images;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Tests.Channels;

/// <summary>
/// The reading hint in the descriptor of a file in the Agent's folder: only there, written for the
/// model, and without effect on what people see, search or are credited with.
/// </summary>
[Trait("Backend", "neutral")]
public sealed class DescriptorHintTests
{
    private const string FilePath = "$fw_agentdir/.temp/channel-files/telegram/a.png";

    private static string Descriptor(string mime, string node = "@agent") => ChannelFileNames.Descriptor("a \"b\" <c>.png", FilePath, mime, node);

    [Fact]
    public void Only_a_file_in_the_Agent_folder_says_how_to_read_it()
    {
        foreach (var mime in new[] { "image/png", "text/plain" })
        {
            var text = Descriptor(mime);
            Assert.EndsWith(
                " hint=\"On the Foxwarm server, not on a Node. Read it with run_script: return call_tool('node:@agent/read', {'filePath': '...'}) with this path. Other Sessions of this Agent can do the same.\" />",
                text
            );
            Assert.Equal(Descriptor(mime, "master").Replace("node=\"master\"", "node=\"@agent\""), ChannelFileNames.WithoutHints(text));
            Assert.DoesNotContain("hint=", Descriptor(mime, "master"));
            Assert.DoesNotContain("hint=", Descriptor(mime, "my-server"));
        }
        // What a person writes keeps its own hint, also in a tag like ours.
        const string own = "Explain hint: <foxwarm-file name=\"a.txt\" node=\"@agent\" path=\"$fw_agentdir/docs/a.txt\" mime=\"text/plain\" hint=\"example\" />";
        foreach (var text in new[] { own, "<pasted-text>\n" + own + "\n</pasted-text>" })
        {
            Assert.Equal(text, ChannelFileNames.WithoutHints(text));
            Assert.Equal(text, SessionQuestions.PlainText([new() { ["text"] = text }]));
            Assert.True(WebUiSessionFind.Matches(1, new() { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) }, "hint=\"example\"", true));
        }
    }

    private static JsonObject Message(string channel, string descriptor, bool wrapped) =>
        new()
        {
            ["role"] = "user",
            ["parts"] = wrapped
                ? new JsonArray(new JsonObject { ["system"] = $"<foxwarm-message type=\"channel\" channelType=\"{channel}\">\nlook at this\n\n{descriptor}\n</foxwarm-message>" })
                : new JsonArray(
                    new JsonObject { ["system"] = $"<foxwarm-message type=\"channel\" channelType=\"{channel}\">" },
                    new JsonObject { ["text"] = "look at this\n\n" + descriptor },
                    new JsonObject { ["system"] = "</foxwarm-message>" }
                ),
            ["__meta"] = new JsonObject { ["seq"] = 7 },
        };

    [Theory]
    [InlineData("telegram", true)]
    [InlineData("telegram", false)]
    [InlineData("webui", false)]
    [InlineData("matrix", false)]
    [InlineData("qqbot", false)]
    public void What_people_see_search_and_wrote_is_the_same_with_the_hint(string channel, bool wrapped)
    {
        var descriptor = Descriptor("image/png");
        var hinted = Message(channel, descriptor, wrapped);
        var plain = Message(channel, ChannelFileNames.WithoutHints(descriptor), wrapped);
        Assert.NotEqual(plain.ToJsonString(), hinted.ToJsonString());
        void Same(Func<JsonObject, string?> read) => Assert.Equal(read(plain), read(hinted));

        Same(message => WebUiTurnIndex.Preview(message));
        Same(message => HistorySearchSnippet.For(message, "look").ToJsonString());
        Same(message => HistorySearchSnippet.For(message, "run_script").ToJsonString());
        Same(message => SessionAutoTitle.DirectUserText(HistoryMessage.FromJson(message)));
        Same(message => SessionQuestions.PlainText(message["parts"]!.AsArray().OfType<JsonObject>().ToArray()));
        Same(message => string.Join("|", ChannelOwnText.Passages(message)));
        Same(message => VectorText.Message(message));
        Same(message => VectorText.Message(message, rolePrefix: false, substantive: true, toolLimit: 0));
        var renderer = new ContextPreviewRenderer(new(), 1000);
        Same(message => renderer.Item(message).Body);
        Same(message => renderer.Item(message).Search);
        Same(message => ConversationMessage.Input(message));
        foreach (var query in new[] { "look at", "a.png", "run_script", "Foxwarm server", "hint" })
        foreach (var conversation in new[] { true, false })
            Same(message => WebUiSessionFind.Matches(7, message, query, conversation).ToString());
        Assert.True(WebUiSessionFind.Matches(7, hinted, "look at", true));
        Assert.False(WebUiSessionFind.Matches(7, hinted, "run_script", true));
    }

    [Fact]
    public async Task Requests_keep_a_stored_hint_and_add_none_to_older_messages()
    {
        using var temp = new TempDirectory();
        var blobs = new ImageBlobStore(temp.Path);
        var reference = await blobs.PutAsync("<svg xmlns=\"http://www.w3.org/2000/svg\"/>"u8.ToArray(), "image/svg+xml", "kept");
        async Task<string> Fallback(string descriptor)
        {
            var message = new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = descriptor }, new JsonObject { ["inlineDataRef"] = reference.DeepClone() }),
            };
            return SessionWait.Text((await blobs.HydrateAsync([message], "responses"))[0]["parts"]![0]!["text"])!;
        }
        var hinted = await Fallback(Descriptor("image/png"));
        var older = await Fallback(ChannelFileNames.WithoutHints(Descriptor("image/png")));
        Assert.StartsWith("<foxwarm-file ", older);
        Assert.DoesNotContain("hint=", older);
        Assert.Contains("hint=\"On the Foxwarm server", hinted);
        Assert.Equal(older, ChannelFileNames.WithoutHints(hinted));

        JsonObject[] Parts(string descriptor) =>
            [new() { ["text"] = descriptor }, new() { ["inlineData"] = new JsonObject { ["mimeType"] = "image/png", ["data"] = "AAAA" } }];
        var marked = Parts(Descriptor("image/png"));
        ProviderImageDedup.MarkDuplicate(marked, 1);
        Assert.EndsWith("can do the same.\" deduplicated=\"true\" />", SessionWait.Text(marked[0]["text"]));
        var earlier = Parts(ChannelFileNames.WithoutHints(Descriptor("image/png")));
        ProviderImageDedup.MarkDuplicate(earlier, 1);
        Assert.Equal(SessionWait.Text(earlier[0]["text"]), ChannelFileNames.WithoutHints(SessionWait.Text(marked[0]["text"])!));
    }
}
