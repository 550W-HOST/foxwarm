using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Collection("Transfer process environment")]
public sealed class WebUiAgentConditionTests
{
    [Fact]
    public async Task Conditional_deletion_and_rule_replacement_refuse_with_a_409_code()
    {
        using var temp = new TempDirectory();
        await using var host = await StandaloneTransferTests.Boot(temp.Path);
        using var client = AgentTransferHttpTests.Client(host);
        await host.Sessions.CreateAgentAsync("busy", temporary: true);
        await host.Sessions.CreateAgentAsync("empty", createMainSession: false, temporary: true);

        Task<HttpResponseMessage> Delete(string agent, JsonNode? condition) => client.SendAsync(
            new(HttpMethod.Delete, "api/agents/" + agent)
            {
                Content = JsonContent.Create(new JsonObject
                {
                    ["confirmAgentId"] = agent, ["finishedTemporaryOnly"] = condition,
                }),
            });
        Task<HttpResponseMessage> Put(string body) =>
            client.PutAsync("api/agents/busy", new StringContent(body, System.Text.Encoding.UTF8, "application/json"));

        await Refused(await Delete("busy", true), HttpStatusCode.Conflict, "AGENT_NOT_FINISHED");
        await Refused(await Delete("busy", "yes"), HttpStatusCode.BadRequest, null);
        Assert.Contains("busy", host.Sessions.Agents());
        using (var deleted = await Delete("empty", true))
            Assert.Equal(HttpStatusCode.OK, deleted.StatusCode);
        await Refused(await Delete("empty", true), HttpStatusCode.NotFound, null);

        const string one = """[{"id":"one","action":"deny","tool":"send_file"}]""";
        using (var saved = await Put($$"""{"rules":{{one}},"expectedRules":[]}"""))
            Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
        // A refused replacement leaves the request's other changes out too.
        await Refused(await Put("""{"rules":[],"expectedRules":[],"displayName":"Changed"}"""), HttpStatusCode.Conflict, "AGENT_RULES_CHANGED");
        Assert.Equal("one", (string?)host.Sessions.AgentMetadataSnapshot["busy"]?["rules"]?[0]?["id"]);
        Assert.Null(host.Sessions.AgentDisplayName("busy"));
        await Refused(await Put("""{"expectedRules":[]}"""), HttpStatusCode.BadRequest, null);
        await Refused(await Put("""{"rules":[],"expectedRules":null}"""), HttpStatusCode.BadRequest, null);
        using (var saved = await Put($$"""{"rules":[],"expectedRules":{{one}}}"""))
            Assert.Equal(HttpStatusCode.OK, saved.StatusCode);
        // An unconditional deletion takes a temporary Agent that is still in use.
        using (var deleted = await Delete("busy", false))
            Assert.Equal(HttpStatusCode.OK, deleted.StatusCode);
    }

    private static async Task Refused(HttpResponseMessage response, HttpStatusCode status, string? code)
    {
        using (response)
        {
            var body = await response.Content.ReadFromJsonAsync<JsonObject>();
            Assert.True(status == response.StatusCode, $"{response.StatusCode}: {body}");
            Assert.Equal(code, (string?)body!["code"]);
        }
    }
}
