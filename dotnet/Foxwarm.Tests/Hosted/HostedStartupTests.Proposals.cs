using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted;
using Foxwarm.Proposals;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Tests.Hosted;

public sealed partial class HostedStartupTests
{
    [Fact]
    public async Task Reviews_and_weekly_facts_use_the_owner_stores_and_platform_budget()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        using var temp = new TempDirectory();
        var files = HostedFiles.Create(temp.Path);
        var key = Path.Combine(temp.Path, "platform-fixture-key");
        await File.WriteAllTextAsync(key, "test");
        const string fact = "Keep the build instructions in memory.";
        var hash = VectorRows.FactHash("decision", fact);
        var review = new JsonObject
        {
            ["proposals"] = new JsonArray(
                new JsonObject
                {
                    ["kind"] = "memory",
                    ["target"] = new JsonObject { ["agent"] = "main", ["file"] = "BUILD.md" },
                    ["rule"] = "Run the build first",
                    ["reason"] = "Tests need its output",
                    ["basis"] = "repeated",
                    ["evidence"] = new JsonArray("msg#1", "msg#2"),
                    ["edits"] = new JsonArray(
                        new JsonObject { ["oldText"] = "before", ["newText"] = "after" }
                    ),
                }
            ),
        };
        var facts = new JsonObject
        {
            ["proposals"] = new JsonArray(),
            ["none"] = "Already in memory.",
            ["covered"] = new JsonArray(
                new JsonObject { ["facts"] = new JsonArray(hash), ["where"] = "BUILD.md" }
            ),
        };
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            async (i, stream, request) =>
            {
                if (i == 2)
                    Assert.Contains(fact, request.Body);
                var text =
                    i == 0
                        ? "Build finished."
                        : "```json\n" + (i == 1 ? review : facts).ToJsonString() + "\n```";
                var response = new JsonObject
                {
                    ["type"] = "response.completed",
                    ["response"] = new JsonObject
                    {
                        ["id"] = "answer-" + i,
                        ["output"] = new JsonArray(
                            new JsonObject
                            {
                                ["type"] = "message",
                                ["role"] = "assistant",
                                ["content"] = new JsonArray(
                                    new JsonObject { ["type"] = "output_text", ["text"] = text }
                                ),
                            }
                        ),
                        ["usage"] = new JsonObject { ["input_tokens"] = 1, ["output_tokens"] = 1 },
                    },
                };
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes("data: " + response.ToJsonString() + "\n\n")
                );
            }
        );
        var extra = $$$"""
            egress: {allow: {hosted: [127.0.0.1]} }
            platformModels:
              defaultWeeklyBudgetUsd: 0.000006
              default: review
              providers:
                shared:
                  providerType: openai-responses
                  apiKeyFile: {{{key}}}
                  baseUrl: {{{peer.BaseUri}}}
                  models:
                    - {id: review, pricing: {cached: 1, input: 1, output: 1, cacheWrite: 1, cacheWrite12h: 1}}
            """;
        var replica = await StartHostedAsync(db, files, deploymentExtra: extra);
        try
        {
            await replica.Activation.WaitAsync(TimeSpan.FromSeconds(60));
            var sessions = ((MainHostRuntime)replica.Runtimes.Single()).Host.Sessions;
            var budget = sessions.Models.ConfigurationOwner!.PlatformBudget!;
            var service = sessions.Proposals;
            var store = sessions.AgentStore!;
            await store.WriteAsync("main", "memory/BUILD.md", "before"u8.ToArray(), 0, default);
            var owner = await sessions.CreateNamedAsync("main", "build", "Build", null);
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Build it."));
            _ = owner.StartProcessing();
            await peer.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(30));
            await owner.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(30));
            Assert.Contains("Build finished.", owner.Entry.Snapshot().History.Materialize().Last().ToJsonString());
            Assert.Equal(.000002m, (decimal)budget.Status()["spentUsd"]!);
            await service.SetSettingsAsync("main", true, "weekly");
            var done = new TaskCompletionSource<string>(
                TaskCreationOptions.RunContinuationsAsynchronously
            );
            service.StartReview(
                owner,
                "msg#1",
                text =>
                {
                    done.SetResult(text);
                    return Task.CompletedTask;
                }
            );
            Assert.Contains("1 new proposal", await done.Task.WaitAsync(TimeSpan.FromSeconds(30)));
            var proposal = Assert.Single(
                service.Store.ByRuns([service.Store.LastRun("review", "main")!.Id])
            );
            Assert.Equal("before", (await service.PreviewAsync(proposal)).Current);
            var decider = ProposalDecider.Administrator(sessions, "tester");
            Assert.Equal(
                AcceptOutcome.Applied,
                (await service.AcceptAsync(proposal.Id, decider, false, null, null)).Outcome
            );
            Assert.Equal("after", await store.ReadTextAsync("main", "memory/BUILD.md", default));
            Assert.Equal(.000004m, (decimal)budget.Status()["spentUsd"]!);
            owner.Archive.WriteBlocks([
                new(
                    owner.Id,
                    "main",
                    1,
                    1,
                    "message",
                    1,
                    1,
                    null,
                    1,
                    1,
                    null,
                    null,
                    "Build",
                    new JsonArray(
                        new JsonObject
                        {
                            ["kind"] = "decision",
                            ["text"] = fact,
                            ["attributedTo"] = "user",
                        }
                    ),
                    service.Store.Clock()
                ),
            ]);
            Assert.Equal(["main"], service.RunDueFactPromotions());
            await WaitUntilAsync(
                () => !service.IsRunning(ProposalService.FactKey("main")),
                TimeSpan.FromSeconds(30),
                "fact promotion finished"
            );
            Assert.Equal(("covered", "BUILD.md"), Assert.Single(service.Store.FactStatesOf(hash)));
            Assert.Empty(service.RunDueFactPromotions());
            Assert.Equal(.000006m, (decimal)budget.Status()["spentUsd"]!);
            var refused = new TaskCompletionSource<string>(
                TaskCreationOptions.RunContinuationsAsynchronously
            );
            service.StartReview(
                owner,
                "msg#1",
                text =>
                {
                    refused.SetResult(text);
                    return Task.CompletedTask;
                }
            );
            Assert.Contains(
                "budget",
                await refused.Task.WaitAsync(TimeSpan.FromSeconds(30)),
                StringComparison.OrdinalIgnoreCase
            );
            Assert.Equal(3, peer.RequestCount);
            Assert.False(File.Exists(Path.Combine(files.Scratch, "state", "proposals.sqlite")));
        }
        finally
        {
            replica.Stop.Cancel();
            await replica.Run.WaitAsync(TimeSpan.FromSeconds(60));
        }
    }
}
