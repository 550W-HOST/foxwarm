using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ClearReasoningCommandTests
{
    private static ExternalChannelContext Source(List<string> replies) =>
        new(
            "alpha",
            "telegram",
            "commands",
            "11",
            "operator",
            text =>
            {
                replies.Add(text);
                return Task.CompletedTask;
            }
        );

    private static JsonObject Text(string text, string role = "user") =>
        new() { ["role"] = role, ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };

    private static JsonObject Call(string id, string name) =>
        new()
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionCall"] = new JsonObject
                    {
                        ["id"] = id,
                        ["name"] = name,
                        ["args"] = new JsonObject(),
                    },
                }
            ),
        };

    private static JsonObject ToolResult(string id) =>
        new()
        {
            ["role"] = "tool",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["functionResponse"] = new JsonObject
                    {
                        ["tool_use_id"] = id,
                        ["name"] = "read",
                        ["response"] = new JsonObject { ["output"] = "result" },
                    },
                }
            ),
        };

    private static JsonObject ReasoningMessage() =>
        new()
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["thinking"] = "signed thought",
                    ["providerMeta"] = new JsonObject { ["signature"] = "opaque-signature" },
                },
                new JsonObject
                {
                    ["thinking"] = "summary thought",
                    ["providerMeta"] = new JsonObject
                    {
                        ["thinkingSummaries"] = new JsonArray("summary thought"),
                        ["encryptedThinking"] = "opaque-encrypted",
                    },
                },
                new JsonObject
                {
                    ["providerMeta"] = new JsonObject { ["redactedThinking"] = "opaque-redacted" },
                },
                new JsonObject
                {
                    ["providerMeta"] = new JsonObject
                    {
                        ["openaiResponses"] = new JsonObject
                        {
                            ["sourceModelId"] = "a/wire",
                            ["outputItem"] = new JsonObject
                            {
                                ["type"] = "reasoning",
                                ["encrypted_content"] = "opaque-item",
                            },
                        },
                    },
                },
                new JsonObject
                {
                    ["providerMeta"] = new JsonObject
                    {
                        ["openaiResponses"] = new JsonObject
                        {
                            ["sourceModelId"] = "a/wire",
                            ["outputItem"] = new JsonObject
                            {
                                ["type"] = "web_search_call",
                                ["id"] = "search-call",
                                ["action"] = new JsonObject
                                {
                                    ["type"] = "search",
                                    ["query"] = "synthetic query",
                                },
                            },
                        },
                    },
                },
                new JsonObject
                {
                    ["text"] = "answer",
                    ["providerMeta"] = new JsonObject
                    {
                        ["anthropic"] = new JsonObject
                        {
                            ["sourceModelId"] = "a/wire",
                            ["contentBlocks"] = new JsonArray(
                                new JsonObject
                                {
                                    ["type"] = "thinking",
                                    ["thinking"] = "native thought",
                                    ["signature"] = "native-signature",
                                },
                                new JsonObject { ["type"] = "text", ["text"] = "answer" }
                            ),
                        },
                    },
                }
            ),
            ["providerMeta"] = new JsonObject
            {
                ["sourceModelId"] = "a/wire",
                ["providerSpecificFields"] = new JsonObject
                {
                    ["reasoning_signature"] = "signature",
                    ["keep"] = true,
                    ["nested"] = new JsonObject
                    {
                        ["reasoning_content"] = "nested thought",
                        ["keep"] = 2,
                    },
                },
                ["extraFields"] = new JsonObject
                {
                    ["reasoning_details"] = new JsonArray(
                        new JsonObject { ["text"] = "detail thought" }
                    ),
                    ["keep"] = "value",
                },
            },
            ["__meta"] = new JsonObject
            {
                ["modelId"] = "a/wire",
                ["usage"] = new JsonObject { ["reasoningTokens"] = 42, ["outputTokens"] = 50 },
            },
        };

    private static Task AppendAsync(SessionOwner owner, params JsonObject[] supplied) =>
        owner.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
        {
            var seq = state.NextMessageSeq;
            var rows = supplied
                .Select(row =>
                {
                    var copy = (JsonObject)row.DeepClone();
                    var meta =
                        copy["__meta"] is JsonObject existing
                            ? (JsonObject)existing.DeepClone()
                            : new JsonObject();
                    meta["seq"] = seq++;
                    meta["timestamp"] = 1000;
                    copy["__meta"] = meta;
                    return copy;
                })
                .ToArray();
            var snapshot = state.Snapshot();
            var meta = (JsonObject)snapshot.Meta.DeepClone();
            meta["messageCount"] = snapshot.History.Count + rows.Length;
            return new CanonicalAppendPreparation(
                snapshot with
                {
                    History = snapshot.History.AppendJson(rows),
                    NextMessageSeq = seq,
                    Meta = meta,
                },
                rows,
                live =>
                {
                    live.History.AddRange(rows);
                    live.NextMessageSeq = seq;
                    live.Meta["messageCount"] = live.History.Count;
                }
            );
        });

    private static JsonObject ReasoningOnlyMessage() =>
        new()
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["thinking"] = "only thought",
                    ["providerMeta"] = new JsonObject { ["signature"] = "only-signature" },
                }
            ),
        };

    [Fact]
    public async Task Command_clears_reasoning_shapes_and_keeps_archive_and_non_reasoning_fields()
    {
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var replies = new List<string>();
        var source = Source(replies);
        f.Manager.AttachChannel(source.Target, f.Owner);
        await AppendAsync(
            f.Owner,
            Text("question"),
            ReasoningMessage(),
            ReasoningOnlyMessage(),
            Call("call-1", "read"),
            ToolResult("call-1"),
            Text("next")
        );
        var beforeVersion = f.Owner.Entry.Snapshot().HistoryVersion;
        var archiveBefore = f.Owner.Archive.ReadMessages().Select(row => row.MessageJson).ToArray();
        Assert.Equal(6, f.Owner.History().Count);

        await f.Router.HandleExternalMessageAsync(
            source,
            new ExternalChannelMessage([new JsonObject { ["text"] = "/session clear-reasoning" }])
        );

        var reply = Assert.Single(replies);
        Assert.Contains("Cleared reasoning from 2 message(s)", reply);
        Assert.Contains("1 reasoning-only message(s) dropped", reply);
        Assert.Contains("Archive is unchanged", reply);
        Assert.Equal(5, f.Owner.History().Count);
        Assert.True(f.Owner.Entry.Snapshot().HistoryVersion > beforeVersion);

        var model = f.Owner.History()[1];
        var parts = model["parts"]!.AsArray().OfType<JsonObject>().ToArray();
        Assert.DoesNotContain(parts, part => part.ContainsKey("thinking"));
        Assert.DoesNotContain(
            parts,
            part =>
                part["providerMeta"] is JsonObject meta
                && (
                    meta.ContainsKey("signature")
                    || meta.ContainsKey("redactedThinking")
                    || meta.ContainsKey("encryptedThinking")
                    || meta.ContainsKey("thinkingSummaries")
                )
        );
        Assert.Contains(parts, part => SessionWait.Text(part["text"]) == "answer");
        var native = Assert.Single(
            parts,
            part => part["providerMeta"]?["anthropic"]?["contentBlocks"] is JsonArray
        );
        var blocks = native["providerMeta"]!["anthropic"]!["contentBlocks"]!.AsArray();
        Assert.Single(blocks);
        Assert.Equal("text", SessionWait.Text(blocks[0]!["type"]));
        var search = Assert.Single(
            parts,
            part => part["providerMeta"]?["openaiResponses"]?["outputItem"]?["type"] is not null
        );
        Assert.Equal(
            "web_search_call",
            SessionWait.Text(search["providerMeta"]!["openaiResponses"]!["outputItem"]!["type"])
        );
        var providerMeta = model["providerMeta"]!.AsObject();
        Assert.Equal("a/wire", SessionWait.Text(providerMeta["sourceModelId"]));
        var providerFields = providerMeta["providerSpecificFields"]!.AsObject();
        Assert.True(providerFields["keep"]!.GetValue<bool>());
        Assert.False(providerFields.ContainsKey("reasoning_signature"));
        Assert.False(providerFields["nested"]!.AsObject().ContainsKey("reasoning_content"));
        Assert.Equal(2, providerFields["nested"]!["keep"]!.GetValue<int>());
        var extraFields = providerMeta["extraFields"]!.AsObject();
        Assert.Equal("value", SessionWait.Text(extraFields["keep"]));
        Assert.False(extraFields.ContainsKey("reasoning_details"));
        Assert.Equal(42, model["__meta"]!["usage"]!["reasoningTokens"]!.GetValue<int>());

        var archiveAfter = f.Owner.Archive.ReadMessages().Select(row => row.MessageJson).ToArray();
        Assert.Equal(archiveBefore, archiveAfter);
        Assert.Contains(archiveAfter, row => row.Contains("signed thought"));
        Assert.Contains(archiveAfter, row => row.Contains("opaque-signature"));

        var loaded = await new PersistentSessionAuthorityStore(f.Data, f.Owner.Id).LoadAsync(
            f.Owner.Id
        );
        Assert.NotNull(loaded);
        Assert.Equal(5, loaded.History.Count);
        Assert.DoesNotContain(
            "signed thought",
            string.Join("\n", loaded.History.Select(message => message.ToJsonString()))
        );

        Assert.Contains(
            "clear-reasoning",
            UserCommands.Find("/session")!.ToJsonString()
        );
    }

    [Fact]
    public async Task Command_reports_no_reasoning_without_rewriting_history()
    {
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var replies = new List<string>();
        var source = Source(replies);
        f.Manager.AttachChannel(source.Target, f.Owner);
        await AppendAsync(f.Owner, Text("plain"));
        var before = f.Owner.Entry.Snapshot();

        await f.Router.HandleExternalMessageAsync(
            source,
            new ExternalChannelMessage([new JsonObject { ["text"] = "/session clear-reasoning" }])
        );

        Assert.Equal("No reasoning found in active history.", Assert.Single(replies));
        Assert.Equal(before.HistoryVersion, f.Owner.Entry.Snapshot().HistoryVersion);
        Assert.Equal(1, f.Owner.History().Count);
    }

    [Fact]
    public async Task Command_runs_while_busy_without_stopping_or_clearing_busy_state()
    {
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var replies = new List<string>();
        var source = Source(replies);
        f.Manager.AttachChannel(source.Target, f.Owner);
        await AppendAsync(f.Owner, Text("question"), ReasoningMessage());
        var version = f.Owner.Entry.MarkBusy(false, out _);
        Assert.NotEqual(0, version);

        await f.Router.HandleExternalMessageAsync(
            source,
            new ExternalChannelMessage([new JsonObject { ["text"] = "/session clear-reasoning" }])
        );

        Assert.Contains("Cleared reasoning", Assert.Single(replies));
        var snapshot = f.Owner.Entry.Snapshot();
        Assert.True(snapshot.Busy);
        Assert.False(snapshot.Stopping);
        Assert.Equal(2, snapshot.History.Count);
        Assert.DoesNotContain(
            "signed thought",
            string.Join("\n", snapshot.History.Select(message => message.ToJsonString()))
        );
    }

    [Fact]
    public async Task In_flight_request_keeps_its_payload_and_next_request_uses_cleared_history()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            async (index, stream, _) =>
            {
                if (index == 0)
                    await release.Task;
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(
                        new JsonArray(ExternalChannelFixture.Output("done-" + index))
                    )
                );
            }
        );
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() },
            provider: peer.BaseUri
        );
        var replies = new List<string>();
        var source = Source(replies);
        f.Manager.AttachChannel(source.Target, f.Owner);
        var seeded = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = new JsonArray(
                new JsonObject
                {
                    ["thinking"] = "summary thought",
                    ["providerMeta"] = new JsonObject
                    {
                        ["thinkingSummaries"] = new JsonArray("summary thought"),
                        ["encryptedThinking"] = "opaque-encrypted",
                    },
                },
                new JsonObject { ["text"] = "earlier answer" }
            ),
            ["providerMeta"] = new JsonObject { ["sourceModelId"] = "local/wire" },
            ["__meta"] = new JsonObject { ["modelId"] = "local/wire" },
        };
        await AppendAsync(f.Owner, Text("earlier question"), seeded);
        await f.Owner.Registry.Ingress.EnqueueAsync(f.Owner.Id, QueueItem.UserText("first"));
        var processing = f.Owner.StartProcessing();
        try
        {
            var firstRequest = await peer.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(5));
            Assert.True(
                firstRequest.Body.Contains("opaque-encrypted"),
                firstRequest.Body
            );
            Assert.True(f.Owner.Entry.Snapshot().Busy);

            await f.Router.HandleExternalMessageAsync(
                source,
                new ExternalChannelMessage([new JsonObject { ["text"] = "/session clear-reasoning" }])
            );

            Assert.Contains("Cleared reasoning", Assert.Single(replies));
            Assert.True(f.Owner.Entry.Snapshot().Busy);
            release.TrySetResult();
            await processing.WaitAsync(TimeSpan.FromSeconds(10));
            await f.Owner.Registry.Ingress.EnqueueAsync(f.Owner.Id, QueueItem.UserText("second"));
            await f.Owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(10));
            var secondRequest = await peer.RequestAt(1);
            Assert.DoesNotContain("opaque-encrypted", secondRequest.Body);
            Assert.DoesNotContain("summary thought", secondRequest.Body);
            Assert.Contains("earlier answer", secondRequest.Body);
        }
        finally
        {
            release.TrySetResult();
        }
    }

    [Fact]
    public void Clearing_covers_nested_compaction_planner_messages()
    {
        var row = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["system"] = "compaction marker" }),
            ["compaction"] = new JsonObject
            {
                ["planner"] = new JsonObject
                {
                    ["messages"] = new JsonArray(
                        new JsonObject
                        {
                            ["role"] = "model",
                            ["parts"] = new JsonArray(
                                new JsonObject { ["thinking"] = "planner thought" },
                                new JsonObject { ["text"] = "plan" }
                            ),
                        }
                    ),
                },
            },
        };

        Assert.True(SessionReasoningCleaner.Clear(row, out var removed));
        Assert.True(removed >= 1);
        Assert.DoesNotContain("planner thought", row.ToJsonString());
        Assert.Contains("plan", row.ToJsonString());
    }

    [Fact]
    public void Clearing_leaves_serialized_history_without_reasoning_in_each_protocol()
    {
        var assistant = ReasoningMessage();
        // Keep the tool call in the same assistant message as the reasoning.
        assistant["parts"]!.AsArray().Add(
            new JsonObject
            {
                ["functionCall"] = new JsonObject
                {
                    ["id"] = "call-1",
                    ["name"] = "read",
                    ["args"] = new JsonObject(),
                },
            }
        );
        var rows = new[] { Text("question"), assistant, ToolResult("call-1") };
        Assert.True(SessionReasoningCleaner.Clear(rows[1], out var removed));
        Assert.True(removed > 0);
        Assert.DoesNotContain("thinking", rows[1].ToJsonString());

        var anthropic = AnthropicRequestSerializer.ConvertHistory(
            rows,
            new Uri("https://api.example.com/"),
            "a/wire"
        );
        var anthropicAssistant = anthropic
            .OfType<JsonObject>()
            .Single(message => SessionWait.Text(message["role"]) == "assistant");
        Assert.DoesNotContain("thinking", anthropicAssistant.ToJsonString());
        Assert.Contains("tool_use", anthropicAssistant.ToJsonString());
        var anthropicBody = AnthropicRequestSerializer.BuildRequest(
            rows,
            new ResponsesClientOptions(
                new Uri("https://api.example.com/"),
                "wire",
                "a/wire",
                "",
                "",
                1024,
                ExtraFields: new JsonObject
                {
                    ["thinking"] = new JsonObject
                    {
                        ["type"] = "enabled",
                        ["budget_tokens"] = 1024,
                    },
                }
            )
        );
        Assert.Equal("enabled", SessionWait.Text(anthropicBody["thinking"]!["type"]));
        Assert.DoesNotContain("thinking", anthropicAssistant.ToJsonString());

        var completions = CompletionsRequestSerializer.ConvertHistory(
            rows,
            "a/wire",
            "reasoning_content"
        );
        var completionsAssistant = completions
            .OfType<JsonObject>()
            .Single(message => SessionWait.Text(message["role"]) == "assistant");
        Assert.False(completionsAssistant.ContainsKey("reasoning_content"));
        Assert.False(completionsAssistant.ContainsKey("reasoning"));
        Assert.True(completionsAssistant.ContainsKey("tool_calls"));

        var responses = ResponsesRequestSerializer.ConvertHistory(rows, "a/wire");
        Assert.DoesNotContain(
            responses,
            item => SessionWait.Text(item?["type"]) == "reasoning"
        );
        Assert.DoesNotContain("encrypted_content", responses.ToJsonString());
        Assert.Contains(
            responses,
            item => SessionWait.Text(item?["type"]) == "function_call"
        );
    }
}
