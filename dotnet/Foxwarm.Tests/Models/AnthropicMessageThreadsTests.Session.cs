using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AnthropicMessageThreadsTests
{
    [Fact]
    public async Task Ordinary_tool_loop_and_later_turn_continue_BTW_and_compaction_are_plain_then_summary_creates()
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(
            6,
            async (index, stream, request) =>
            {
                var reply = Reply(index);
                if (index is 0 or 4)
                {
                    var tool = Obj(
                        """{"type":"tool_use","id":"call","name":"task","input":{"action":"list"}}"""
                    );
                    if (index == 4)
                    {
                        var matches = Regex.Matches(
                            request.Body.Replace("\\n", "\n"),
                            @"^- M#(\d+)(?:-#(\d+))?\s",
                            RegexOptions.Multiline
                        );
                        var end = matches[^1].Groups;
                        tool["name"] = "submit_compact_plan";
                        tool["input"] = new JsonObject
                        {
                            ["replaceAsBlocks"] = new JsonArray(
                                new JsonObject
                                {
                                    ["level"] = 1,
                                    ["sourceKind"] = "message",
                                    ["sourceStart"] = long.Parse(matches[0].Groups[1].Value),
                                    ["sourceEnd"] = long.Parse(
                                        (end[2].Success ? end[2] : end[1]).Value
                                    ),
                                    ["summary"] = "Synthetic compacted history.",
                                }
                            ),
                        };
                    }
                    reply["content"] = new JsonArray(tool);
                    reply["stop_reason"] = "tool_use";
                }
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    Encoding.UTF8.GetBytes(reply.ToJsonString())
                );
            }
        );
        var provider = Provider();
        provider["baseUrl"] = new Uri(peer.BaseUri, "/").AbsoluteUri;
        provider["asyncCompact"] = false;
        provider["perMessageEffort"] = true;
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(Path.Combine(data, "state", "config.yaml"), "vector: false\n");
        await using var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            new(peer.BaseUri, "wire", Leaf, "", "", 1024),
            Catalog(provider)
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "threads", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        for (var i = 0; i < 6; i++)
        {
            var row = User($"Source {i} " + new string('a', 2500));
            if (i % 2 == 1)
                row["role"] = "model";
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.Prebuilt(row));
            await owner
                .Registry.HostFor(owner.Id)
                .AppendQueuedInputsAsync(owner.Entry.State.Queue.ToArray());
        }
        async Task Turn(string prompt)
        {
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText(prompt));
            await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        }
        await Turn("List tasks.");
        await manager.RunBtwAsync(owner, "Side question.");
        await owner.UpdateSettingsAsync(new JsonObject { ["effort"] = "low" }, false);
        await Turn("Second turn.");
        var admission = await owner
            .Compactor.StartManualAsync(keepPercent: .3)
            .WaitAsync(TimeSpan.FromSeconds(20));
        Assert.True(admission.Started);
        await owner.Compactor.DrainAsync().WaitAsync(TimeSpan.FromSeconds(20));
        Assert.Contains(owner.History(), row => row["__meta"]?["contextBlock"] is not null);
        await Turn("After compaction.");
        var captured = await Task.WhenAll(Enumerable.Range(0, 6).Select(peer.RequestAt));
        var bodies = captured.Select(r => Obj(r.Body)).ToArray();
        Assert.Equal(
            ["create", "continue", null, "continue", null, "create"],
            bodies.Select(b => SessionWait.Text(b["thread"]?["type"]))
        );
        var toolResult = Assert.Single(bodies[1]["messages"]!.AsArray())!;
        Assert.Equal("user", toolResult["role"]!.ToString());
        Assert.Equal("tool_result", toolResult["content"]![0]!["type"]!.ToString());
        Assert.Equal("call", toolResult["content"]![0]!["tool_use_id"]!.ToString());
        Assert.Equal("reply-0", bodies[1]["thread"]!["previous_message_id"]!.ToString());
        Assert.Equal("reply-1", bodies[3]["thread"]!["previous_message_id"]!.ToString());
        Assert.Contains(
            bodies[3]["messages"]!.AsArray(),
            m => SessionWait.Text(m?["output_config"]?["effort"]) == "low"
        );
        foreach (var i in new[] { 1, 3 })
        {
            Assert.False(bodies[i].ContainsKey("system"));
            Assert.False(bodies[i].ContainsKey("tools"));
            Assert.True(
                JsonNode.DeepEquals(bodies[0]["output_config"], bodies[i]["output_config"])
            );
            Assert.Equal(
                captured[0].Headers["anthropic-beta"],
                captured[i].Headers["anthropic-beta"]
            );
        }
        foreach (var i in new[] { 2, 4 })
            Assert.DoesNotContain(
                AnthropicMessageThreads.Beta,
                captured[i].Headers["anthropic-beta"]
            );
        Assert.Contains("Synthetic compacted history.", bodies[5]["messages"]!.ToJsonString());
        await manager.ShutdownAsync();
    }

    [Fact]
    public async Task Redacted_assistant_text_and_tool_arguments_restore_locally_and_continue_from_the_provider_reply()
    {
        const string email = "contact@example.invalid";
        using var temp = new TempDirectory();
        await using var detector = await TextDetectionPeer.StartAsync(email);
        detector.Labels[email] = "private_email";
        string? placeholder = null;
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            async (i, stream, request) =>
            {
                var reply = Reply(i);
                if (i == 0)
                {
                    placeholder = Regex
                        .Match(
                            request.Body,
                            Regex.Escape(TextRedactor.Prefix) + @"[0-9a-f]{16}\]\]"
                        )
                        .Value;
                    reply["stop_reason"] = "tool_use";
                    reply["content"] = new JsonArray(
                        new JsonObject
                        {
                            ["type"] = "text",
                            ["text"] = "Creating task for " + placeholder,
                        },
                        new JsonObject
                        {
                            ["type"] = "tool_use",
                            ["id"] = "create-task",
                            ["name"] = "task",
                            ["input"] = new JsonObject
                            {
                                ["action"] = "create",
                                ["title"] = "Contact " + placeholder,
                            },
                        }
                    );
                }
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "application/json",
                    Encoding.UTF8.GetBytes(reply.ToJsonString())
                );
            }
        );
        var provider = Provider();
        provider["baseUrl"] = new Uri(peer.BaseUri, "/").AbsoluteUri;
        provider["textRedaction"] = TextRedactionTests.Settings(detector.Endpoint);
        var data = Path.Combine(temp.Path, "data");
        var state = Directory.CreateDirectory(Path.Combine(data, "state")).FullName;
        await File.WriteAllTextAsync(Path.Combine(state, "config.yaml"), "vector: false\n");
        await File.WriteAllTextAsync(
            Path.Combine(state, "models.yaml"),
            new JsonObject
            {
                ["default"] = Leaf,
                ["providers"] = new JsonObject { ["a"] = provider },
            }.ToJsonString()
        );
        var models = new HostModels(
            new ModelConfiguration(HostPaths.ForDataRoot(data, temp.Path, environment: _ => null))
        );
        await using var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            new(peer.BaseUri, "wire", Leaf, "", "", 1024),
            models,
            Path.Combine(temp.Path, "skills")
        );
        await manager.LoadMainHostAsync();
        var owner = await manager.CreateNamedAsync("main", "redacted-thread", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        foreach (var prompt in new[] { "Create a task for " + email, "Follow up." })
        {
            await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText(prompt));
            await owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(30));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        }
        var captured = await Task.WhenAll(Enumerable.Range(0, 3).Select(peer.RequestAt));
        var bodies = captured.Select(r => Obj(r.Body)).ToArray();
        Assert.StartsWith(TextRedactor.Prefix, placeholder);
        Assert.All(captured, request => Assert.DoesNotContain(email, request.Body));
        Assert.Equal("create", bodies[0]["thread"]!["type"]!.ToString());
        Assert.Equal("reply-0", bodies[1]["thread"]!["previous_message_id"]!.ToString());
        var suffix = Assert.Single(bodies[1]["messages"]!.AsArray())!;
        Assert.Equal("tool_result", suffix["content"]![0]!["type"]!.ToString());
        Assert.Equal("create-task", suffix["content"]![0]!["tool_use_id"]!.ToString());
        Assert.Equal("reply-1", bodies[2]["thread"]!["previous_message_id"]!.ToString());
        var parts = owner.History().SelectMany(row => row["parts"]!.AsArray()).ToArray();
        Assert.Contains(parts, p => SessionWait.Text(p?["text"]) == "Creating task for " + email);
        Assert.Contains(
            parts,
            p => SessionWait.Text(p?["functionCall"]?["args"]?["title"]) == "Contact " + email
        );
        var tasks = await manager.Tasks.ExecuteAsync(
            new JsonObject { ["action"] = "list" },
            owner.Id
        );
        Assert.Equal(
            "Contact " + email,
            Assert.Single(tasks.Payload["tasks"]!.AsArray())!["title"]!.ToString()
        );
    }

    [Fact]
    public async Task Paused_turn_resumes_with_empty_messages_and_later_turn_matches_merged_assistants()
    {
        using var c = new Conversation();
        c.ProviderSettings["webSearch"] = true;
        c.Peer.Respond = i =>
        {
            var reply = Reply(i);
            if (i == 0)
            {
                reply["stop_reason"] = "pause_turn";
                reply["content"] = new JsonArray(
                    Obj(
                        """{"type":"server_tool_use","name":"web_search","id":"search","input":{"query":"example"}}"""
                    )
                );
            }
            if (i == 1)
                reply["content"]!
                    .AsArray()
                    .Insert(
                        0,
                        Obj(
                            """{"type":"web_search_tool_result","tool_use_id":"search","content":[]}"""
                        )
                    );
            return Peer.Json(200, reply);
        };
        Assert.True((await c.Send()).ContinueTurn);
        await c.Send();
        c.History.Add(User("next"));
        await c.Send();
        Assert.Equal(["create", "continue", "continue"], c.Modes());
        Assert.Empty(c.Peer.Sends[1].Body["messages"]!.AsArray());
        Assert.Equal(
            "next",
            Assert.Single(c.Peer.Sends[2].Body["messages"]!.AsArray())!["content"]!.ToString()
        );
    }

    [Fact]
    public void Model_overrides_provider_default_and_configuration_rejects_other_protocols_and_nonbooleans()
    {
        var provider = Provider();
        provider["models"]![1] = Obj("""{"id":"other","messageThreads":false}""");
        var catalog = Catalog(provider);
        Assert.True(catalog.Resolve(Leaf).Configuration["messageThreads"]!.GetValue<bool>());
        Assert.False(catalog.Resolve("a/other").Configuration["messageThreads"]!.GetValue<bool>());
        provider.Remove("messageThreads");
        Assert.False(
            Catalog(provider).Resolve(Leaf).Configuration["messageThreads"]!.GetValue<bool>()
        );
        provider["models"]![1]!["messageThreads"] = true;
        Assert.True(
            Catalog(provider).Resolve("a/other").Configuration["messageThreads"]!.GetValue<bool>()
        );
        foreach (
            var type in new[] { "openai", "openai-ws", "openai-completions", "openai-responses" }
        )
        {
            provider["providerType"] = type;
            Assert.Contains(
                "messageThreads",
                Assert.Throws<InvalidDataException>(() => Catalog(provider)).Message
            );
        }
        provider["providerType"] = "anthropic";
        provider["messageThreads"] = 1;
        Assert.Contains(
            "boolean",
            Assert.Throws<InvalidDataException>(() => Catalog(provider)).Message
        );
        provider.Remove("messageThreads");
        provider["models"]![1]!["messageThreads"] = "true";
        Assert.Contains(
            "boolean",
            Assert.Throws<InvalidDataException>(() => Catalog(provider)).Message
        );
        foreach (var type in new[] { "session-hash", "failover" })
        {
            var routing = new JsonObject
            {
                ["providerType"] = type,
                ["targets"] = new JsonArray("a/wire", "a/other"),
                ["messageThreads"] = false,
            };
            var document = new JsonObject
            {
                ["default"] = "route",
                ["providers"] = new JsonObject { ["a"] = Provider(), ["route"] = routing },
            };
            Assert.Contains(
                "messageThreads",
                Assert
                    .Throws<InvalidDataException>(() =>
                        HostModels.Parse(document, new JsonObject())
                    )
                    .Message
            );
        }
    }
}
