using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class SessionReviewTests
{
    private static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    [Theory]
    [InlineData("openai-ws")]
    [InlineData("openai-responses")]
    [InlineData("openai-completions")]
    [InlineData("anthropic")]
    public void Final_review_requests_cannot_restore_tools_through_provider_configuration(
        string protocol
    )
    {
        var provider = new JsonObject
        {
            ["providerType"] = protocol,
            ["baseUrl"] = "https://example.invalid/v1",
            ["models"] = new JsonArray("wire"),
        };
        var leaf = HostModels
            .Parse(
                new JsonObject { ["providers"] = new JsonObject { ["p"] = provider } },
                new JsonObject()
            )
            .Resolve("p");
        leaf.Configuration["extraFields"] = JsonNode.Parse(
            """{"tools":[{"name":"forced"}],"tool_choice":"required","functions":[{"name":"forced"}],"function_call":"auto"}"""
        );
        leaf.Configuration["webSearch"] = new JsonObject { ["enabled"] = true };
        var defaults = new ResponsesClientOptions(
            new Uri("https://example.invalid"),
            "wire",
            "p/wire",
            "",
            "",
            5000,
            Tools: []
        );
        var options = ConfiguredModelRequests.Plan(
            leaf,
            defaults,
            "none",
            "instructions",
            "cache",
            "turn",
            "review-facts"
        );
        JsonObject[] history =
        [
            JsonNode.Parse("""{"role":"user","parts":[{"text":"prompt"}]}""")!.AsObject(),
        ];
        var body = protocol switch
        {
            "anthropic" => AnthropicRequestSerializer.BuildRequest(history, options),
            "openai-completions" => CompletionsRequestSerializer.BuildRequest(
                history,
                options,
                "reasoning_content",
                "cache"
            ),
            _ => ResponsesRequestPlan.Build(history, options),
        };
        Assert.Empty(body["tools"] as JsonArray ?? []);
        Assert.Null(body["functions"]);
        Assert.Null(body["function_call"]);
        Assert.True(SessionWait.Text(body["tool_choice"]) is null or "none");
        Assert.Equal(
            "required",
            leaf.Configuration["extraFields"]!["tool_choice"]!.GetValue<string>()
        );
    }

    [Fact]
    public async Task Review_runs_on_the_Session_snapshot_without_changing_it_and_files_proposals()
    {
        var bodies = new List<JsonObject>();
        await using var server = new ScriptedResponsesSequenceServer(
            3,
            (index, stream, request) =>
            {
                lock (bodies)
                    bodies.Add(JsonNode.Parse(request.Body)!.AsObject());
                var output = index switch
                {
                    0 => new JsonArray(ExternalChannelFixture.Output("Done with the build.")),
                    1 => new JsonArray(
                        Call("r1", "exec", new JsonObject { ["command"] = "true" }),
                        Call("r2", "ctl", new JsonObject { ["command"] = "memory read MEMORY.md" })
                    ),
                    _ => new JsonArray(
                        ExternalChannelFixture.Output(
                            "```json\n"
                                + new JsonObject
                                {
                                    ["proposals"] = new JsonArray(
                                        new JsonObject
                                        {
                                            ["kind"] = "memory",
                                            ["target"] = new JsonObject
                                            {
                                                ["agent"] = "main",
                                                ["file"] = "MEMORY.md",
                                            },
                                            ["rule"] = "Run the build before the tests.",
                                            ["reason"] = "The tests read the build output.",
                                            ["edits"] = new JsonArray(
                                                new JsonObject
                                                {
                                                    ["oldText"] = "- Existing rule.\n",
                                                    ["newText"] =
                                                        "- Existing rule.\n- Run the build before the tests.\n",
                                                }
                                            ),
                                            ["evidence"] = new JsonArray("msg#1-2"),
                                        },
                                        new JsonObject
                                        {
                                            ["kind"] = "skill",
                                            ["target"] = new JsonObject
                                            {
                                                ["agent"] = "@skills",
                                                ["skill"] = "build",
                                            },
                                            ["rule"] = "Share the build sequence.",
                                            ["reason"] = "It applies to every Agent.",
                                            ["create"] = true,
                                            ["content"] = "Build before testing.",
                                            ["evidence"] = new JsonArray("msg#1-2"),
                                        }
                                    ),
                                }.ToJsonString()
                                + "\n```"
                        )
                    ),
                };
                return LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(output)
                );
            }
        );
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() },
            server.BaseUri
        );
        Directory.CreateDirectory(f.Manager.MemoryDirectory("main"));
        await File.WriteAllTextAsync(
            Path.Combine(f.Manager.MemoryDirectory("main"), "MEMORY.md"),
            "# Main\n\n- Existing rule.\n"
        );
        var owner = f.Owner;
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Build it."));
        await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(20));

        var replies = new List<string>();
        var source = new ExternalChannelContext(
            "alpha",
            "telegram",
            "commands",
            "11",
            "operator",
            text =>
            {
                lock (replies)
                    replies.Add(text);
                return Task.CompletedTask;
            }
        );
        async Task<string> Command(string head, string args)
        {
            lock (replies)
                replies.Clear();
            await f.Router.HandleExternalCommandAsync(source, head, args, owner.Id);
            lock (replies)
                return string.Join("\n", replies);
        }
        Assert.Contains("Review is off", await Command("/review", ""));
        await f.Manager.Proposals.SetSettingsAsync("main", true, null);
        Assert.Contains("outside", await Command("/review", "msg#1-99"));
        Assert.Contains("No running review", await Command("/stop", "--review"));

        var before = owner.Entry.Snapshot();
        Assert.Contains("started", await Command("/review", ""));
        for (var attempt = 0; attempt < 300 && replies.Count < 2; attempt++)
            await Task.Delay(20);
        string summary;
        lock (replies)
            summary = Assert.Single(replies.Skip(1));
        Assert.Contains("2 new proposal", summary);
        var shared = Assert.Single(
            f.Manager.Proposals.Store.List(["@skills"], [ProposalStatuses.Open])
        );
        Assert.Equal("Build before testing.", shared.Draft.Content);

        // The reviewed Session is unchanged: history, version, cache key.
        var after = owner.Entry.Snapshot();
        Assert.Equal(
            before.History.Select(message => message.ToJsonString()),
            after.History.Select(message => message.ToJsonString())
        );
        Assert.Equal(before.HistoryVersion, after.HistoryVersion);
        Assert.Equal(
            before.AuthorityEnvelope["promptCacheKey"]?.ToJsonString(),
            after.AuthorityEnvelope["promptCacheKey"]?.ToJsonString()
        );

        // The review request extends the normal request's prefix: same instructions and
        // declarations, the normal input first, then the reply and the review instruction.
        var normal = bodies[0];
        var review = bodies[1];
        Assert.Equal(
            normal["instructions"]?.ToJsonString(),
            review["instructions"]?.ToJsonString()
        );
        Assert.Equal(normal["tools"]!.ToJsonString(), review["tools"]!.ToJsonString());
        var normalInput = normal["input"]!.AsArray();
        var reviewInput = review["input"]!.AsArray();
        for (var index = 0; index < normalInput.Count; index++)
            Assert.Equal(normalInput[index]!.ToJsonString(), reviewInput[index]!.ToJsonString());
        Assert.Contains("Review for lasting lessons", reviewInput[^1]!.ToJsonString());
        Assert.Contains("Review mode: only read", bodies[2].ToJsonString());

        var proposal = Assert.Single(
            f.Manager.Proposals.Store.List(["main"], [ProposalStatuses.Open])
        );
        Assert.Equal(("review", owner.Id), (proposal.Source, proposal.SourceSessionId));
        Assert.Equal(after.NextMessageSeq - 1, f.Manager.Proposals.Store.ReviewedThrough(owner.Id));
        Assert.Contains("Nothing new to review", await Command("/review", ""));
        Assert.Equal("done", f.Manager.Proposals.Store.LastRun("review", "main")!.Status);
    }
}
