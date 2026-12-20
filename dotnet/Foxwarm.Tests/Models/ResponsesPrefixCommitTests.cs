using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Tests;

public sealed partial class ResponsesPrefixCommitTests
{
    private static JsonObject Commentary(string text, string phase = "commentary") =>
        new()
        {
            ["type"] = "message",
            ["role"] = "assistant",
            ["status"] = "completed",
            ["phase"] = phase,
            ["content"] = new JsonArray(
                new JsonObject { ["type"] = "output_text", ["text"] = text }
            ),
        };

    private static JsonObject Reasoning(string encrypted = "encrypted-replay") =>
        new()
        {
            ["type"] = "reasoning",
            ["status"] = "completed",
            ["encrypted_content"] = encrypted,
            ["summary"] = new JsonArray(
                new JsonObject { ["type"] = "summary_text", ["text"] = "summary" }
            ),
        };

    internal static JsonObject Done(int index, JsonObject item) =>
        new()
        {
            ["type"] = "response.output_item.done",
            ["output_index"] = index,
            ["item"] = item,
        };

    internal static JsonObject Completed(params JsonObject[] output) =>
        new()
        {
            ["type"] = "response.completed",
            ["response"] = new JsonObject
            {
                ["id"] = Guid.NewGuid().ToString("N"),
                ["status"] = "completed",
                ["output"] = new JsonArray(output.Select(item => item.DeepClone()).ToArray()),
                ["usage"] = new JsonObject { ["input_tokens"] = 7, ["output_tokens"] = 3 },
            },
        };

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Completed_ordered_commentary_is_durable_before_failure_and_the_real_retry_replays_it(
        bool websocket
    )
    {
        var delivered = new TaskCompletionSource<JsonObject>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        Owner? owner = null;
        await using var peer = await StreamingModelPeer.StartAsync(
            websocket,
            async (context, number) =>
            {
                if (number == 1)
                {
                    await context.Send(Done(1, Commentary("retained-prefix")));
                    await context.Send(Done(0, Reasoning()));
                    var row = await delivered.Task.WaitAsync(TimeSpan.FromSeconds(5));
                    Assert.False(row["__meta"]!["llmSegment"]!["complete"]!.GetValue<bool>());
                    var disk = (await owner!.Store.LoadAsync("s"))!;
                    Assert.Contains(
                        "retained-prefix",
                        disk.History.Materialize().Last().ToJsonString()
                    );
                    context.Abort();
                }
                else
                {
                    Assert.Contains("retained-prefix", context.Request.ToJsonString());
                    Assert.Contains("encrypted-replay", context.Request.ToJsonString());
                    await context.Send(Completed(Commentary("retry-final", "final_answer")));
                }
            }
        );
        await using var owned = owner = new Owner(
            peer.Uri,
            websocket,
            diagnostics: true,
            priced: true
        );
        owner.Entry.AssistantCommitted = row =>
        {
            delivered.TrySetResult(row);
            return Task.CompletedTask;
        };
        await owner.Run();
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        Assert.Equal(2, peer.Requests.Count);
        // The ordinary Session retry recaptures its committed prefix and must
        // own a fresh raw pair, not only a new semantic journal identity.
        var rawRequests = Directory.GetFiles(owner.RecentLogs, "*_req.json");
        Assert.Equal(2, rawRequests.Length);
        var recaptured = Assert.Single(
            rawRequests,
            path => File.ReadAllText(path).Contains("retained-prefix", StringComparison.Ordinal)
        );
        var rawResponse = JsonNode.Parse(
            await File.ReadAllTextAsync(
                recaptured.Replace("_req.json", "_res.json", StringComparison.Ordinal)
            )
        )!;
        Assert.Contains("retry-final", rawResponse["body"]!.ToJsonString());
        Assert.Null(rawResponse["attempts"]);
        var rows = owner.Visible;
        Assert.Equal(3, rows.Count);
        Assert.Contains("retained-prefix", rows[1].ToJsonString());
        Assert.DoesNotContain("retained-prefix", rows[2].ToJsonString());
        Assert.Null(rows[1]["__meta"]?["usage"]);
        Assert.Equal(
            0.000023,
            SessionCatalog.Number(rows[2]["__meta"]?["usage"]?["cost"])!.Value,
            10
        );
        Assert.Equal(
            0.000023,
            SessionCatalog
                .Number(owner.Entry.Snapshot().AuthorityEnvelope["stats"]?["totalCost"])!
                .Value,
            10
        );
        Assert.Equal(0, rows[1]["__meta"]!["llmSegment"]!["outputStart"]!.GetValue<int>());
        Assert.Equal(2, rows[1]["__meta"]!["llmSegment"]!["outputEndExclusive"]!.GetValue<int>());
        Assert.Equal(
            3,
            owner.Entry.Snapshot().AuthorityEnvelope["stats"]![
                "totalOutputTokens"
            ]!.GetValue<double>()
        );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Successful_stream_commits_only_its_suffix_and_socket_reuse_contains_each_item_once(
        bool websocket
    )
    {
        var prefix = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = await StreamingModelPeer.StartAsync(
            websocket,
            async (context, number) =>
            {
                if (number == 1)
                {
                    await context.Send(Done(0, Reasoning()));
                    await context.Send(Done(1, Commentary("early")));
                    await prefix.Task.WaitAsync(TimeSpan.FromSeconds(5));
                    await context.Send(Done(2, Commentary("late", "final_answer")));
                    await context.Send(
                        Completed(
                            Reasoning(),
                            Commentary("early"),
                            Commentary("late", "final_answer")
                        )
                    );
                }
                else
                    await context.Send(Completed(Commentary("next", "final_answer")));
            }
        );
        await using var owner = new Owner(peer.Uri, websocket);
        var events = new List<SessionRuntimeEvent>();
        owner.Hosted.Changed += events.Add;
        owner.Entry.AssistantCommitted = row =>
        {
            if (row["__meta"]?["llmSegment"]?["complete"]?.GetValue<bool>() == false)
                prefix.TrySetResult();
            return Task.CompletedTask;
        };
        await owner.Run();
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        var rows = owner.Visible;
        Assert.Equal(3, rows.Count);
        Assert.DoesNotContain("early", rows[2].ToJsonString());
        Assert.Equal("late", rows[2]["parts"]![0]!["text"]!.GetValue<string>());
        Assert.Equal(2, rows[2]["__meta"]!["llmSegment"]!["outputStart"]!.GetValue<int>());
        Assert.True(rows[2]["__meta"]!["llmSegment"]!["complete"]!.GetValue<bool>());
        Assert.Contains(
            events,
            e =>
                e.Kind == SessionEventKind.ModelStream
                && e.Data?["trimBeforeOutputIndex"]?.GetValue<int>() == 2
        );
        var journalRow = Assert.Single(await owner.Journal.ListAsync("s", null, null, null, 10));
        var restored = await owner.Journal.ReconstructAsync(
            journalRow!["requestId"]!.GetValue<string>()
        );
        Assert.Contains("early", restored["attempts"]!.ToJsonString());
        Assert.Contains("late", restored["attempts"]!.ToJsonString());
        await owner.Run("second input");
        if (websocket)
        {
            Assert.True(peer.Requests[1].ContainsKey("previous_response_id"));
            Assert.Single(peer.Requests[1]["input"]!.AsArray());
        }
        else
        {
            var input = peer.Requests[1]["input"]!.AsArray();
            Assert.Single(
                input,
                item => item?["encrypted_content"]?.GetValue<string>() == "encrypted-replay"
            );
            Assert.Single(
                input,
                item =>
                    item?["content"]?.ToJsonString().Contains("early", StringComparison.Ordinal)
                    == true
            );
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Stop_preserves_delivered_commentary_but_never_commits_a_later_reasoning_item(
        bool websocket
    )
    {
        var prefix = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = await StreamingModelPeer.StartAsync(
            websocket,
            async (context, _) =>
            {
                await context.Send(Done(0, Commentary("before-stop")));
                await prefix.Task.WaitAsync(TimeSpan.FromSeconds(5));
                await context.Send(Done(1, Reasoning("must-not-retain")));
                waiting.TrySetResult();
                await Task.Delay(Timeout.InfiniteTimeSpan, context.Token);
            }
        );
        await using var owner = new Owner(peer.Uri, websocket, keep: true);
        owner.Entry.AssistantCommitted = _ =>
        {
            prefix.TrySetResult();
            return Task.CompletedTask;
        };
        var processing = owner.Run();
        await waiting.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await owner.Hosted.Registry.Control.StopAsync("s");
        await processing.WaitAsync(TimeSpan.FromSeconds(5));
        var rows = (await owner.Store.LoadAsync("s"))!.History.Materialize();
        Assert.Contains(
            rows,
            row => row.ToJsonString().Contains("before-stop", StringComparison.Ordinal)
        );
        Assert.DoesNotContain(
            rows,
            row => row.ToJsonString().Contains("must-not-retain", StringComparison.Ordinal)
        );
        Assert.Single(peer.Requests);
    }

    [Theory]
    [InlineData(true, false)]
    [InlineData(false, false)]
    [InlineData(false, true)]
    public async Task Shutdown_during_segment_commit_keeps_the_busy_checkpoint(
        bool websocket,
        bool retainReasoningOnFailure
    )
    {
        var prefix = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var closing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = await StreamingModelPeer.StartAsync(
            websocket,
            async (context, _) =>
            {
                await context.Send(Done(0, Commentary("committed before shutdown")));
                await closing.Task.WaitAsync(TimeSpan.FromSeconds(5));
                if (retainReasoningOnFailure)
                {
                    await context.Send(Done(1, Reasoning()));
                    // EOF without response.completed attempts the optional reasoning save.
                    return;
                }
                await context.Send(Done(1, Commentary("arrived during shutdown")));
            }
        );
        await using var owner = new Owner(peer.Uri, websocket, keep: retainReasoningOnFailure);
        owner.Hosted.Registry.OnTurnFailure = (error, durable) =>
            owner.Hosted.PresentFailureAsync(error, durable);
        owner.Entry.AssistantCommitted = _ =>
        {
            prefix.TrySetResult();
            return Task.CompletedTask;
        };
        var processing = owner.Run();
        await prefix.Task.WaitAsync(TimeSpan.FromSeconds(5));
        owner.Hosted.Registry.Runner.CloseAdmission();
        closing.TrySetResult();
        await processing.WaitAsync(TimeSpan.FromSeconds(5));

        var saved = (await owner.Store.LoadAsync("s"))!;
        var rows = saved.History.Materialize();
        Assert.DoesNotContain(rows, row => row["__meta"]?["noticeType"] is not null);
        Assert.True(saved.Busy);
        Assert.Equal(2, rows.Length);
        Assert.Equal("committed before shutdown", rows[1]["parts"]![0]!["text"]!.GetValue<string>());
        var journalRow = Assert.Single(await owner.Journal.ListAsync("s", null, null, null, 10));
        var journal = await owner.Journal.ReconstructAsync(journalRow!["requestId"]!.GetValue<string>());
        var attempt = Assert.Single(journal["attempts"]!.AsArray());
        Assert.Equal("abort", attempt!["result"]!["outcome"]!.GetValue<string>());
    }

    [Fact]
    public async Task Shutdown_interrupts_provider_retry_backoff_without_another_attempt()
    {
        var backoff = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = await StreamingModelPeer.StartAsync(false, (context, _) =>
        {
            context.Abort();
            return Task.CompletedTask;
        });
        await using var owner = new Owner(peer.Uri, false, retryDelay: (_, token) =>
        {
            backoff.TrySetResult();
            return Task.Delay(Timeout.Infinite, token);
        });
        var processing = owner.Run();
        await backoff.Task.WaitAsync(TimeSpan.FromSeconds(5));
        await owner.Hosted.Registry.Runner.ShutdownAsync(TimeSpan.FromMinutes(1)).WaitAsync(TimeSpan.FromSeconds(5));
        await processing;
        Assert.Single(peer.Requests);
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        Assert.True((await owner.Store.LoadAsync("s"))!.Busy);
    }

    private sealed class Owner : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        private readonly HttpClient http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        private readonly ResponsesWsTransport transport = new(Foxwarm.Net.EgressPolicy.Unguarded, diagnostics: _ => { });
        internal readonly LlmRequestJournalStore Journal;
        internal readonly Foxwarm.Secrets.InstanceSecrets Secrets;
        internal readonly PersistentSessionAuthorityStore Store;
        internal readonly SessionOwner Hosted;
        internal SessionEntry Entry => Hosted.Entry;
        internal IReadOnlyList<JsonObject> Visible =>
            Hosted.History().Where(row => row["modelVisible"]?.GetValue<bool>() != false).ToArray();
        internal readonly Effects Tools = new();
        internal string RecentLogs => Path.Combine(temp.Path, "state", "logs", "recent");

        internal Owner(
            Uri uri,
            bool websocket,
            bool keep = false,
            bool failProgress = false,
            bool generated = false,
            Action<ResponsesStreamProgress>? observed = null,
            bool diagnostics = false,
            bool priced = false,
            JsonObject? providerFields = null,
            Func<int, CancellationToken, Task>? retryDelay = null
        )
        {
            var document = new JsonObject
            {
                ["default"] = "a/m",
                ["providers"] = new JsonObject
                {
                    ["a"] = new JsonObject
                    {
                        ["providerType"] = websocket ? "openai-ws" : "openai-responses",
                        ["baseUrl"] = uri.ToString(),
                        ["models"] = priced
                            ? new JsonArray(
                                new JsonObject
                                {
                                    ["id"] = "m",
                                    ["pricing"] = new JsonObject
                                    {
                                        ["cached"] = 1,
                                        ["input"] = 2,
                                        ["output"] = 3,
                                    },
                                }
                            )
                            : new JsonArray("m"),
                        ["keepReasoningOnError"] = keep,
                        ["imageGeneration"] = new JsonObject { ["enabled"] = generated },
                    },
                },
            };
            foreach (var (key, value) in providerFields ?? new JsonObject())
                document["providers"]!["a"]![key] = value?.DeepClone();
            var catalog = HostModels.Parse(document, new JsonObject());
            var defaults = new ResponsesClientOptions(uri, "m", "a/m", "", "", 713);
            Journal = new(temp.Path);
            Store = new(temp.Path, "s");
            // Owned instance key for text-redaction placeholders.
            Secrets = new(Path.Combine(temp.Path, "instance"));
            Hosted = new("s", "main", catalog);
            var agents = new AgentCatalog(temp.Path, Path.Combine(temp.Path, "work"));
            var requests = TestModelOwners.Create(
                http,
                defaults,
                new ModelRouting(),
                retryDelay ?? ((_, _) => Task.CompletedTask),
                transport,
                images: Store.Images,
                journal: Journal,
                diagnostics: diagnostics ? new(temp.Path) : null,
                secrets: Secrets
            );
            var chat = new RequestChatService(
                new SessionChatService(
                    requests,
                    defaults,
                    Hosted,
                    catalog,
                    new AgentMemory(agents, new Skills(agents, Path.Combine(temp.Path, "skills"))),
                    (_, update) =>
                    {
                        Hosted.PublishDraftProgress(update);
                        observed?.Invoke(update);
                        if (
                            failProgress
                            && update.Text.Contains("fail-progress", StringComparison.Ordinal)
                        )
                            throw new InvalidOperationException("owned progress callback failure");
                    }
                ),
                Hosted
            );
            Hosted.Registry = new SessionRegistry(
                Store,
                chat,
                Tools
            );
            Hosted.Registry.TriggerOverride = _ => Task.CompletedTask;
            Hosted.Registry.Add("s");
            Hosted.EnableCommittedNotifications();
            Entry.State.AuthorityEnvelope["persistentMemorySnapshot"] =
                ConditionalMemory.BuildCurrentModelSnapshot("a/m", "prompt");
        }

        internal async Task Run(string text = "input")
        {
            await Hosted.Registry.Ingress.EnqueueAsync("s", QueueItem.UserText(text));
            await Hosted.Registry.Runner.ProcessQueueAsync("s");
        }

        public async ValueTask DisposeAsync()
        {
            await transport.DisposeAsync();
            await Journal.DisposeAsync();
            Secrets.Dispose();
            http.Dispose();
            temp.Dispose();
        }
    }

    private sealed class Effects : ITurnToolExecutor
    {
        internal int Count;
        internal readonly List<JsonObject> Calls = [];

        public Task<JsonNode?> ExecuteAsync(JsonObject call, CancellationToken token)
        {
            Count++;
            Calls.Add((JsonObject)call.DeepClone());
            return Task.FromResult<JsonNode?>(new JsonObject());
        }
    }
}
