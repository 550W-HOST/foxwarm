using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class ResponsesClientTests
{
    [Fact]
    public async Task RealFunctionCallLoopWritesFixtureAndSendsPairedSecondRequestUnderOneProcessor()
    {
        var root = NewTempDirectory();
        try
        {
            var first = CompletedSse(
                new JsonArray(
                    new JsonObject
                    {
                        ["type"] = "function_call",
                        ["call_id"] = "call_write",
                        ["name"] = "write_fixture",
                        ["arguments"] = "{\"fileName\":\"result.txt\",\"content\":\"héllo\"}",
                    }
                )
            );
            var second = CompletedSse(
                new JsonArray(
                    new JsonObject
                    {
                        ["type"] = "message",
                        ["role"] = "assistant",
                        ["phase"] = "final_answer",
                        ["content"] = new JsonArray(
                            new JsonObject { ["type"] = "output_text", ["text"] = "done" }
                        ),
                    }
                )
            );
            await using var server = new ScriptedResponsesSequenceServer(
                2,
                (index, stream, _) =>
                    LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        200,
                        "text/event-stream",
                        Encoding.UTF8.GetBytes(index == 0 ? first : second),
                        1,
                        3,
                        7,
                        13
                    )
            );
            using var http = new HttpClient();
            var executor = new WriteFixtureToolExecutor(root);
            var store = new PersistentSessionAuthorityStore(root, "s");
            var registry = new SessionRegistry(store, NewService(http, server.BaseUri), executor);
            var entry = registry.Add("s");
            entry.State.Queue.Add(QueueItem.UserText("write it"));

            await registry.Runner.ProcessQueueAsync("s");

            var firstRequest =
                JsonNode.Parse((await server.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(5))).Body)
                as JsonObject;
            var secondRequest =
                JsonNode.Parse((await server.RequestAt(1).WaitAsync(TimeSpan.FromSeconds(5))).Body)
                as JsonObject;
            Assert.NotNull(firstRequest);
            Assert.NotNull(secondRequest);
            Assert.Equal(2, server.RequestCount);
            Assert.Equal("instructions", ResponsesRequestShape.SystemPrompt(secondRequest!));
            var secondInput = Assert.IsType<JsonArray>(secondRequest!["input"]);
            Assert.Equal(
                new[] { "message", "message", "function_call", "function_call_output" },
                secondInput.Select(item => item!["type"]!.GetValue<string>())
            );
            Assert.Equal("call_write", secondInput[2]?["call_id"]?.GetValue<string>());
            Assert.Equal(
                "{\"fileName\":\"result.txt\",\"content\":\"héllo\"}",
                secondInput[2]?["arguments"]?.GetValue<string>()
            );
            Assert.Equal("call_write", secondInput[3]?["call_id"]?.GetValue<string>());
            var output = Assert.IsType<JsonArray>(secondInput[3]?["output"]);
            Assert.StartsWith(
                "<foxwarm-system kind=\"time\"",
                output[0]?["text"]?.GetValue<string>()
            );
            Assert.Equal("created", output[1]?["text"]?.GetValue<string>());

            var snapshot = entry.Snapshot();
            Assert.Equal(
                new[] { "user", "model", "tool", "model" },
                snapshot
                    .History.Materialize()
                    .Select(message => message["role"]!.GetValue<string>())
            );
            Assert.Equal(
                new long[] { 1, 2, 3, 4 },
                snapshot
                    .History.Materialize()
                    .Select(message => message["__meta"]!["seq"]!.GetValue<long>())
            );
            Assert.Equal(5, snapshot.NextMessageSeq);
            Assert.Equal(1, entry.ProcessorClaimCount);
            Assert.Equal(1, executor.SuccessfulEffects);
            Assert.Equal(
                Encoding.UTF8.GetBytes("héllo"),
                await File.ReadAllBytesAsync(Path.Combine(root, "result.txt"))
            );
            var stored = await store.LoadAsync("s");
            Assert.Equal(
                snapshot.History.Select(message => message.ToJsonString()),
                stored!.History.Select(message => message.ToJsonString())
            );
            var archive = store.Archive.ReadMessages();
            Assert.Equal(4, archive.Count);
            Assert.Equal(
                snapshot.History.Materialize().Select(EcmaJson.Stringify),
                archive.Select(record => record.MessageJson)
            );
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    [Fact]
    public async Task ToolResponseSaveFailureKeepsOneEffectButDoesNotReexecuteOrSendSecondRequest()
    {
        var root = NewTempDirectory();
        try
        {
            var completed = CompletedSse(
                new JsonArray(
                    new JsonObject
                    {
                        ["type"] = "function_call",
                        ["call_id"] = "call_once",
                        ["name"] = "write_fixture",
                        ["arguments"] = "{\"fileName\":\"once.txt\",\"content\":\"once\"}",
                    }
                )
            );
            await using var server = new LoopbackResponsesServer(
                (stream, _) =>
                    LoopbackResponsesServer.WriteResponseAsync(
                        stream,
                        200,
                        "text/event-stream",
                        Encoding.UTF8.GetBytes(completed)
                    )
            );
            using var http = new HttpClient();
            var persistenceRoot = Path.Combine(root, "persistence");
            var store = new PersistentSessionAuthorityStore(
                persistenceRoot,
                "s",
                canonicalCommitBarrier: (ordinal, _) =>
                    ordinal == 3
                        ? Task.FromException(new IOException("strict tool response save failed"))
                        : Task.CompletedTask
            );
            var executor = new WriteFixtureToolExecutor(root);
            var registry = new SessionRegistry(store, NewService(http, server.BaseUri), executor);
            var entry = registry.Add("s");
            entry.State.Queue.Add(QueueItem.UserText("request"));

            await registry.Runner.ProcessQueueAsync("s");

            Assert.Equal(1, server.RequestCount);
            Assert.Equal(1, executor.SuccessfulEffects);
            Assert.Equal("once", await File.ReadAllTextAsync(Path.Combine(root, "once.txt")));
            Assert.Equal(
                new[] { "user", "model" },
                entry
                    .Snapshot()
                    .History.Materialize()
                    .Select(message => message["role"]!.GetValue<string>())
            );
            Assert.Equal(2, store.Archive.ReadMessages().Count);
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    private static ResponsesChatService NewService(HttpClient http, Uri baseUri) =>
        new(
            http,
            new ResponsesClientOptions(
                baseUri,
                "test-model",
                "openai/test-model",
                "test-token",
                "instructions",
                321
            )
        );

    private static string CompletedSse(JsonArray output) =>
        $"data: {{\"type\":\"response.completed\",\"response\":{{\"output\":{output.ToJsonString()}}}}}\n\n";

    private static string NewTempDirectory()
    {
        var path = Path.Combine(Path.GetTempPath(), $"foxwarm-dotnet-fixture-{Guid.NewGuid():N}");
        Directory.CreateDirectory(path);
        return path;
    }
}
