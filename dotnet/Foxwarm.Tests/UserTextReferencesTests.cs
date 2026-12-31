using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Code;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class UserTextReferencesTests
{
    private const string Sent =
        "Ask <ref session=\"main/a\">Release notes</ref> about <ref node=\"box\" path=\"/srv/app/\"/>";

    private static JsonObject Message(string role, string text) =>
        new() { ["role"] = role, ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    [Fact]
    public void A_search_snippet_names_a_persons_references_and_leaves_model_text_alone()
    {
        Assert.Equal(
            "Ask Release notes about box:/srv/app",
            HistorySearchSnippet.For(Message("user", Sent), "")["text"]!.GetValue<string>()
        );
        Assert.Equal(Sent, HistorySearchSnippet.For(Message("model", Sent), "")["text"]!.GetValue<string>());
    }

    [Fact]
    public async Task A_folder_listing_by_tilde_names_the_absolute_home_directory()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var listed = await NodeCodeServices.Execute("vscode-fs", "read-directory", new() { ["path"] = "~" });
        Assert.Equal(CodeNativePaths.Transport(home), listed["path"]!.GetValue<string>());
        Assert.NotNull(listed["entries"] as JsonArray);
        // Only a listing answers for `~`, and only for exactly that.
        foreach (var (operation, path) in new[] { ("stat", "~"), ("read-file", "~"), ("read-directory", "~/x"), ("read-directory", "~other") })
            await Assert.ThrowsAsync<CodeServiceException>(
                () => NodeCodeServices.Execute("vscode-fs", operation, new() { ["path"] = path })
            );
        var absolute = await NodeCodeServices.Execute("vscode-fs", "read-directory", new() { ["path"] = home });
        Assert.False(absolute.ContainsKey("path"));
    }
}
