using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// The WebUI Proposals routes: administrator-only, and the same ProposalService operations the
// commands use (rebase confirmation, edited acceptance, settings, review start).
public sealed class WebUiProposalRoutesTests
{
    private const string Alice =
        "{alice: {token: synthetic-alice, surfaces: {webui: {sessions: [chat]}, mcp: {}}}}";

    private const string Base = "# Main\n\n- Rule one.\n- Rule two.\n";

    [Fact]
    public async Task Proposal_routes_are_administrator_only_and_apply_through_the_service()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        var app = ConfigurationYaml.Parse("access:\n  identities: " + Alice + "\n", "app config");
        app["vector"] = false;
        app["dbWorkers"] = false;
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            app.ToJsonString()
        );
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            """
            {"default":"local","providers":{"local":{"providerType":"openai-responses","baseUrl":"http://127.0.0.1:1","models":["wire"]}}}
            """
        );
        var config = new ModelConfiguration(data);
        var options = new ResponsesClientOptions(
            new Uri("http://127.0.0.1:1"),
            "wire",
            "a",
            "",
            "",
            713
        );
        await using var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            options,
            config.Models
        );
        await manager.LoadMainHostAsync();
        var chat = await manager.CreateNamedAsync("main", "chat", null, null);
        chat.Registry.TriggerOverride = _ => Task.CompletedTask;
        var memory = Path.Combine(manager.MemoryDirectory("main"), "MEMORY.md");
        Directory.CreateDirectory(Path.GetDirectoryName(memory)!);
        await File.WriteAllTextAsync(memory, Base);
        var (proposal, _) = manager.Proposals.Store.File(
            new ProposalDraft(
                "memory",
                new ProposalTarget("main", File: "MEMORY.md"),
                "Rule three.",
                "Recurred.",
                [new ProposalEdit("- Rule two.\n", "- Rule two.\n- Rule three.\n")],
                null,
                "high",
                ["msg#1-2"],
                ProposalText.Sha256(Base)
            ),
            "review",
            "main",
            "main/chat",
            null
        );
        var run = manager.Proposals.Store.StartRun("review", "main", chat.Id);
        manager.Proposals.Store.FinishRun(run.Id, "failed", "Old note.", 0);
        await using var terminals = new Foxwarm.Terminal.TerminalRegistry(data, default);
        var server = new HttpServer(
            [],
            0,
            "synthetic-admin",
            null,
            manager,
            terminals,
            webUiEnabled: true
        );
        var runtime = new SessionRuntime(manager);
        new WebUIChannel(
            manager,
            runtime,
            new MessageRouter(runtime),
            terminals,
            server.Downloads
        ).Register(server.App);
        await server.App.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(server.App.Urls.Single()) };
        try
        {
            // A scoped identity reaches none of them, not even for its own Session.
            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-alice");
            var denied = new List<HttpResponseMessage>
            {
                await http.GetAsync("/api/proposals"),
                await http.GetAsync("/api/proposals/summary"),
                await http.GetAsync($"/api/proposals/{proposal.Id}"),
                await http.PostAsJsonAsync(
                    $"/api/proposals/{proposal.Id}/accept",
                    new { rebase = true }
                ),
                await http.PostAsJsonAsync(
                    $"/api/proposals/{proposal.Id}/reject",
                    new { note = "no" }
                ),
                await http.GetAsync("/api/proposals/agents/main"),
                await http.GetAsync("/api/proposals/runs"),
                await http.GetAsync($"/api/proposals/runs/{run.Id}"),
                await http.GetAsync($"/api/proposals/runs/{run.Id}/batches/0"),
                await http.GetAsync($"/api/proposals/runs/{run.Id}/batches/0/text?part=system"),
                await http.PutAsJsonAsync(
                    "/api/proposals/agents/main/settings",
                    new { review = true }
                ),
                await http.PostAsync("/api/proposals/agents/main/facts", null),
                await http.GetAsync("/api/sessions/chat/review"),
                await http.PostAsJsonAsync("/api/sessions/chat/review", new { }),
                await http.PostAsync("/api/sessions/chat/review/cancel", null),
            };
            foreach (var response in denied)
                Assert.Equal(HttpStatusCode.Forbidden, response.StatusCode);
            Assert.Equal(Base, await File.ReadAllTextAsync(memory));
            Assert.Equal(ProposalStatuses.Open, manager.Proposals.Store.Get(proposal.Id)!.Status);
            Assert.False(manager.Proposals.Settings("main").Enabled);

            http.DefaultRequestHeaders.Authorization = new("Bearer", "synthetic-admin");
            var list = (await http.GetFromJsonAsync<JsonObject>("/api/proposals"))!;
            Assert.Equal(1, list["openCount"]!.GetValue<int>());
            Assert.Equal(proposal.Id, list["proposals"]![0]!["id"]!.GetValue<string>());
            var summary = (await http.GetFromJsonAsync<JsonObject>("/api/proposals/summary"))!;
            Assert.Equal(1, summary["openCount"]!.GetValue<int>());
            Assert.Empty(summary["reviewing"]!.AsArray());

            // A run without kept requests still shows its result.
            var runs = (await http.GetFromJsonAsync<JsonObject>("/api/proposals/runs?agent=main"))!;
            Assert.Equal(run.Id, runs["runs"]![0]!["id"]!.GetValue<string>());
            Assert.False(runs["more"]!.GetValue<bool>());
            Assert.Empty(
                (await http.GetFromJsonAsync<JsonObject>("/api/proposals/runs?kind=facts"))![
                    "runs"
                ]!.AsArray()
            );
            var shown = (await http.GetFromJsonAsync<JsonObject>($"/api/proposals/runs/{run.Id}"))!;
            Assert.Equal("Old note.", shown["detail"]!.GetValue<string>());
            Assert.Equal("not-kept", shown["process"]!["state"]!.GetValue<string>());
            foreach (
                var (path, code) in new[]
                {
                    ("run_missing", HttpStatusCode.NotFound),
                    (run.Id + "/batches/0", HttpStatusCode.NotFound),
                    (run.Id + "/batches/0?after=-1", HttpStatusCode.BadRequest),
                }
            )
                Assert.Equal(code, (await http.GetAsync("/api/proposals/runs/" + path)).StatusCode);

            // The target changed elsewhere: the detail shows the rebased context, and accepting
            // needs the second confirmation.
            await File.WriteAllTextAsync(memory, Base + "- Rule from elsewhere.\n");
            var detail = (
                await http.GetFromJsonAsync<JsonObject>($"/api/proposals/{proposal.Id}")
            )!;
            Assert.Equal("rebase", detail["preview"]!["state"]!.GetValue<string>());
            Assert.Equal(
                "- Rule from elsewhere.\n",
                detail["preview"]!["edits"]![0]!["after"]!.GetValue<string>()
            );
            Assert.Equal(
                ["main"],
                detail["reaches"]!.AsArray().Select(item => item!.GetValue<string>())
            );
            Assert.Equal("main/chat", detail["evidence"]![0]!["sessionId"]!.GetValue<string>());
            Assert.Equal(1, detail["evidence"]![0]!["seq"]!.GetValue<int>());
            var unconfirmed = await http.PostAsJsonAsync(
                $"/api/proposals/{proposal.Id}/accept",
                new { }
            );
            Assert.Equal(
                "needs-rebase",
                (await unconfirmed.Content.ReadFromJsonAsync<JsonObject>())![
                    "outcome"
                ]!.GetValue<string>()
            );

            // An edited version is revalidated before anything is written.
            var invalid = await http.PostAsJsonAsync(
                $"/api/proposals/{proposal.Id}/accept",
                new
                {
                    rebase = true,
                    edits = new[] { new { oldText = "- Missing.\n", newText = "x" } },
                }
            );
            Assert.Equal(HttpStatusCode.BadRequest, invalid.StatusCode);
            Assert.Equal(Base + "- Rule from elsewhere.\n", await File.ReadAllTextAsync(memory));
            var edited = await http.PostAsJsonAsync(
                $"/api/proposals/{proposal.Id}/accept",
                new
                {
                    rebase = true,
                    note = "tightened",
                    edits = new[]
                    {
                        new { oldText = "- Rule two.\n", newText = "- Rule two.\n- Rule 3.\n" },
                    },
                }
            );
            var accepted = (await edited.Content.ReadFromJsonAsync<JsonObject>())!;
            Assert.Equal("applied", accepted["outcome"]!.GetValue<string>());
            Assert.True(accepted["proposal"]!["edited"]!.GetValue<bool>());
            Assert.Equal(
                "# Main\n\n- Rule one.\n- Rule two.\n- Rule 3.\n- Rule from elsewhere.\n",
                await File.ReadAllTextAsync(memory)
            );
            Assert.Equal(
                "webui:administrator",
                manager.Proposals.Store.Get(proposal.Id)!.DecidedBy
            );

            // Settings, then a review of an empty Session that has nothing new.
            var off = await http.PostAsJsonAsync("/api/sessions/chat/review", new { });
            Assert.Equal(HttpStatusCode.Conflict, off.StatusCode);
            Assert.Equal(
                "REVIEW_OFF",
                (await off.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>()
            );
            var settings = await http.PutAsJsonAsync(
                "/api/proposals/agents/main/settings",
                new { review = true, facts = "weekly" }
            );
            Assert.Equal(HttpStatusCode.OK, settings.StatusCode);
            Assert.True(manager.Proposals.Settings("main").WeeklyFacts);
            var empty = await http.PostAsJsonAsync("/api/sessions/chat/review", new { });
            Assert.Equal(
                "REVIEW_NOTHING_NEW",
                (await empty.Content.ReadFromJsonAsync<JsonObject>())!["code"]!.GetValue<string>()
            );
            var status = (await http.GetFromJsonAsync<JsonObject>("/api/sessions/chat/review"))!;
            Assert.True(status["review"]!.GetValue<bool>());
            Assert.False(status["running"]!.GetValue<bool>());
            Assert.Equal(run.Id, status["runs"]!.AsArray().Single()!["id"]!.GetValue<string>());
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
            await manager.ShutdownAsync();
        }
    }
}
