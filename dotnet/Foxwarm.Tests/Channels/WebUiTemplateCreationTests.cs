using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Tests;

/// <summary>What New agent sends for a purpose template: the memory text, then a timer.</summary>
[Collection("Transfer process environment")]
public sealed class WebUiTemplateCreationTests
{
    [Fact]
    public async Task Initial_memory_is_written_and_a_refused_creation_leaves_no_agent()
    {
        using var temp = new TempDirectory();
        await using var host = await StandaloneTransferTests.Boot(temp.Path);
        using var client = AgentTransferHttpTests.Client(host);
        Task<HttpResponseMessage> Create(JsonObject body) => client.PostAsJsonAsync("api/agents", body);
        string Folder(string agent) => Path.Combine(host.Sessions.AgentMetadata.AgentRoot, agent);

        using (var created = await Create(new() { ["agentId"] = "docs", ["initialMemory"] = "# Docs\n" }))
            Assert.True(created.IsSuccessStatusCode, await created.Content.ReadAsStringAsync());
        Assert.Equal("# Docs\n", File.ReadAllText(Path.Combine(Folder("docs"), "memory", "MEMORY.md")));

        foreach (var (field, value) in new (string, JsonNode)[]
        {
            ("copyMemoryFrom", "docs"),
            ("inheritAgent", "docs"),
            ("rules", new JsonArray(new JsonObject { ["id"] = "broken", ["action"] = "maybe" })),
        })
        {
            using var refused = await Create(new() { ["agentId"] = "half", ["initialMemory"] = "# Half\n", [field] = value });
            Assert.True(HttpStatusCode.BadRequest == refused.StatusCode, $"{field}: {refused.StatusCode}");
            Assert.DoesNotContain("half", host.Sessions.Agents());
            Assert.False(Directory.Exists(Folder("half")), field);
        }
    }

    [Fact]
    public async Task An_id_that_an_agent_has_or_a_deleted_one_had_is_refused_with_a_code()
    {
        using var temp = new TempDirectory();
        await using var host = await StandaloneTransferTests.Boot(temp.Path);
        using var client = AgentTransferHttpTests.Client(host);
        async Task<(HttpStatusCode Status, string? Code)> Create(string agent)
        {
            using var response = await client.PostAsJsonAsync("api/agents", new JsonObject { ["agentId"] = agent });
            return (response.StatusCode, (string?)(await response.Content.ReadFromJsonAsync<JsonObject>())!["code"]);
        }

        Assert.Equal((HttpStatusCode.Created, null), await Create("docs"));
        Assert.Equal((HttpStatusCode.BadRequest, "AGENT_ID_TAKEN"), await Create("docs"));
        using var request = new HttpRequestMessage(HttpMethod.Delete, "api/agents/docs")
        {
            Content = JsonContent.Create(new JsonObject { ["confirmAgentId"] = "docs" }),
        };
        using var deleted = await client.SendAsync(request);
        Assert.True(deleted.IsSuccessStatusCode, await deleted.Content.ReadAsStringAsync());
        Assert.Equal((HttpStatusCode.BadRequest, "AGENT_ID_TAKEN"), await Create("docs"));
        Assert.Equal((HttpStatusCode.BadRequest, null), await Create("no spaces"));
    }

    [Fact]
    public async Task A_timer_is_created_for_its_session_and_an_invalid_one_is_not()
    {
        using var temp = new TempDirectory();
        await using var host = await StandaloneTransferTests.Boot(temp.Path);
        using var client = AgentTransferHttpTests.Client(host);
        await host.Sessions.CreateAgentAsync("docs");
        Task<HttpResponseMessage> Create(string session, string cron) => client.PostAsJsonAsync(
            "api/timers",
            new JsonObject { ["sessionId"] = session, ["cron"] = cron, ["message"] = "Check the docs." }
        );

        foreach (var (session, cron) in new[] { ("docs/main", "every friday"), ("docs/missing", "0 16 * * 5") })
        {
            using var refused = await Create(session, cron);
            Assert.InRange((int)refused.StatusCode, 400, 499);
            Assert.Empty(host.Sessions.Timers.ListAll(_ => true));
        }
        using var created = await Create("docs/main", "0 16 * * 5");
        Assert.True(created.IsSuccessStatusCode, await created.Content.ReadAsStringAsync());
        var timer = Assert.Single(host.Sessions.Timers.ListAll(_ => true));
        Assert.Equal("docs/main", (string?)timer!["sessionId"]);
        Assert.Equal("0 16 * * 5", (string?)timer["cron"]);
    }

    [Fact]
    public async Task Built_in_templates_come_from_the_bundled_skill()
    {
        using var temp = new TempDirectory();
        await using var host = await StandaloneTransferTests.Boot(temp.Path);
        using var client = AgentTransferHttpTests.Client(host);
        var listed = await client.GetFromJsonAsync<JsonObject>("api/agent-templates");
        var builtIn = listed!["templates"]!.AsArray().Where(row => !(bool)row!["shared"]!).ToArray();
        Assert.Equal(
            ["channel-assistant", "project-lead", "topic-watch", "weekly-check"],
            builtIn.Select(row => (string)row!["id"]!)
        );
        Assert.All(builtIn, row =>
        {
            Assert.Equal(["en.md", "template.json", "zh-CN.md"], row!["files"]!.AsObject().Select(file => file.Key).Order(StringComparer.Ordinal));
            Assert.Null(row["invalidCron"]);
        });
    }

    [Fact]
    public async Task Shared_templates_name_a_schedule_that_would_be_refused()
    {
        using var temp = new TempDirectory();
        await using var host = await StandaloneTransferTests.Boot(temp.Path);
        using var client = AgentTransferHttpTests.Client(host);
        var root = Path.Combine(host.Sessions.AgentMetadata.AgentRoot, "@skills", "agent-templates");
        foreach (var (id, text) in new[]
        {
            ("a-good", """{"timer":{"cron":"0 16 * * 5"}}"""),
            ("b-bad", """{"timer":{"cron":"fridays"}}"""),
            ("c-broken", "{"),
            ("d-odd", """{"timer":"daily"}"""),
        })
        {
            Directory.CreateDirectory(Path.Combine(root, id));
            await File.WriteAllTextAsync(Path.Combine(root, id, "template.json"), text);
        }
        var listed = await client.GetFromJsonAsync<JsonObject>("api/agent-templates");
        Assert.Equal(
            [("a-good", null), ("b-bad", "fridays"), ("c-broken", null), ("d-odd", null)],
            listed!["templates"]!.AsArray().Where(row => (bool)row!["shared"]!).Select(row => ((string)row!["id"]!, (string?)row["invalidCron"]))
        );
    }

    [Fact]
    public async Task Scoped_identities_and_members_can_do_none_of_it()
    {
        using var temp = new TempDirectory();
        Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(temp.Path, "state", "config.yaml"),
            """
            access:
              identities:
                alice: {token: synthetic-alice, surfaces: {webui: {sessions: [chat]}}}
                bob: {token: synthetic-bob, surfaces: {webui: {role: member, agents: [main]}}}
            """
        );
        await using var host = await StandaloneTransferTests.Boot(temp.Path);
        await host.Sessions.CreateNamedAsync("main", "chat", null, null);
        foreach (var token in new[] { "synthetic-alice", "synthetic-bob" })
        {
            using var client = AgentTransferHttpTests.Client(host, token);
            using var agent = await client.PostAsJsonAsync("api/agents", new JsonObject { ["agentId"] = "docs", ["initialMemory"] = "# Docs" });
            Assert.Equal(HttpStatusCode.Forbidden, agent.StatusCode);
            using var timer = await client.PostAsJsonAsync(
                "api/timers",
                new JsonObject { ["sessionId"] = "chat", ["cron"] = "0 16 * * 5", ["message"] = "Check." }
            );
            Assert.Equal(HttpStatusCode.Forbidden, timer.StatusCode);
            using var templates = await client.GetAsync("api/agent-templates");
            Assert.Equal(HttpStatusCode.Forbidden, templates.StatusCode);
        }
        Assert.DoesNotContain("docs", host.Sessions.Agents());
        Assert.Empty(host.Sessions.Timers.ListAll(_ => true));
    }
}
