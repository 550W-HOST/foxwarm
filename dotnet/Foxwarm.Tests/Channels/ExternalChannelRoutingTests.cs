using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ExternalChannelRoutingTests
{

    [Fact]
    public void Attachment_reader_accepts_legacy_strings_and_current_writes_remove_legacy_fields()
    {
        using var temp = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        var path = Path.Combine(temp.Path, "state", "channels.json");
        File.WriteAllText(
            path,
            "{\"channels\":{\"alpha:room:thread\":{\"sessionId\":\"main/source\",\"mode\":\"push-only\",\"dangerouslyAllowAllGroupMembers\":true},\"beta:42\":\"main/source\"}}"
        );
        var store = new SessionDeletionChannels(temp.Path);
        Assert.Equal("send-only", SessionWait.Text(store.Binding("alpha:room:thread")!["mode"]));
        Assert.Equal("main/source", SessionWait.Text(store.Binding("beta:42")!["sessionId"]));
        store.RewriteIdentity("main/source", "renamed");
        var identityWrite = JsonNode.Parse(File.ReadAllText(path))!;
        Assert.Equal("renamed", identityWrite["channels"]!["beta:42"]!.GetValue<string>());
        Assert.Equal(
            "push-only",
            SessionWait.Text(identityWrite["channels"]!["alpha:room:thread"]!["mode"])
        );
        store.MutateBinding("alpha:room:thread", "mode", null);
        var saved = JsonNode.Parse(File.ReadAllText(path))!;
        Assert.Null(saved["channels"]!["alpha:room:thread"]!["dangerouslyAllowAllGroupMembers"]);
        Assert.True(
            SessionCatalog.Flag(
                saved["channels"]!["alpha:room:thread"]!["dangerouslyAllowAllUsers"]
            )
        );
    }
}
