using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class WebSearchSkillTests
{
    [Theory]
    [InlineData("search/explicit", true, "explicit")]
    [InlineData(null, true, "alias-target")]
    [InlineData(null, false, "session")]
    public async Task SearchUsesTheExplicitKeyThenAliasThenSession(string? model, bool alias, string expected)
    {
        const string question = "When was HTTP/3 standardized?";
        const string answer = "June 2022. [RFC 9114](https://www.rfc-editor.org/rfc/rfc9114.html)";
        await using var peer = await StreamingModelPeer.StartAsync(false, (context, _) =>
            context.Send(JsonNode.Parse($$"""
                {
                  "type":"response.completed",
                  "response":{"output":[{"type":"message","role":"assistant","content":[
                    {"type":"output_text","text":"{{answer}}","annotations":[
                      {"type":"url_citation","url":"https://www.rfc-editor.org/rfc/rfc9114.html","title":"HTTP/3"},
                      {"type":"url_citation","url":"https://www.rfc-editor.org/rfc/rfc9114.html"},
                      {"type":"url_citation","url":"file:///invalid"},
                      {"type":"file_citation","url":"https://example.org/other"}
                    ]}
                  ]}]}
                }
                """)!.AsObject()));
        var providers = new JsonObject
        {
            ["search"] = new JsonObject
            {
                ["providerType"] = "openai-responses",
                ["baseUrl"] = peer.Uri.ToString(),
                ["webSearch"] = true,
                ["models"] = new JsonArray("default", "session", "alias-target", "explicit"),
            },
        };
        if (alias)
            providers["web-search"] = "search/alias-target";
        var catalog = HostModels.Parse(new JsonObject { ["providers"] = providers }, new());
        await using var fixture = await ScriptFixture.Create(
            Path.Combine(AppContext.BaseDirectory, "skills"),
            new ResponsesClientOptions(peer.Uri, "default", "search/default", "", "", 713),
            models: catalog
        );
        await fixture.Owner.UpdateModelAsync(new JsonObject { ["model"] = "search/session" });
        var args = new JsonObject { ["query"] = question };
        if (model is not null)
            args["model"] = model;
        var run = await fixture.Call("ctl", new()
        {
            ["command"] = "skill run web-search --args @args",
            ["values"] = new JsonObject { ["args"] = args },
        });
        Assert.True((string?)run["status"] == "completed", run.ToJsonString());
        var request = Assert.Single(peer.Requests);
        Assert.Equal(expected, (string?)request["model"]);
        Assert.Contains(question, request["input"]!.ToJsonString());
        Assert.Equal("web_search", (string?)Assert.Single(request["tools"]!.AsArray())!["type"]);
        var result = run["result"]!;
        Assert.Equal(answer, (string?)result["answer"]);
        var source = Assert.Single(result["sources"]!.AsArray());
        Assert.Equal("https://www.rfc-editor.org/rfc/rfc9114.html", (string?)source!["url"]);
        Assert.Equal("HTTP/3", (string?)source["title"]);
    }

    [Fact]
    public void OneShotReturnsOnlyPublicCitationFieldsFromVisibleText()
    {
        var message = JsonNode.Parse("""
            {"parts":[
              {"thinking":"private","providerMeta":{"openaiResponses":{"annotations":[
                {"type":"url_citation","url":"https://example.org/reasoning"}]}}},
              {"text":"answer","providerMeta":{"anthropic":{"sourceModelId":"search/model","contentBlocks":[
                {"type":"text","text":"answer","citations":[
                  {"type":"web_search_result_location","url":"https://example.org/page","encrypted_index":"private"}]}
              ]}}}
            ]}
            """)!.AsObject();
        var result = SessionManager.ProjectToolScriptModelMessage(message, new ToolScriptDataBudget());
        Assert.Equal("answer", (string?)result["text"]);
        Assert.Equal("https://example.org/page", (string?)Assert.Single(result["sources"]!.AsArray())!["url"]);
        Assert.DoesNotContain("private", result.ToJsonString());
        Assert.DoesNotContain("providerMeta", result.ToJsonString());
    }
}
