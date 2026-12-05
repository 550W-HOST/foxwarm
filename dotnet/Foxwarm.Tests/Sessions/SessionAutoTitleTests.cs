using System.Collections.Concurrent;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SessionAutoTitleTests
{
    [Fact]
    public async Task First_completed_user_turn_titles_an_unnamed_Session_once_outside_its_history()
    {
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            async (index, stream, request) =>
                await SendAsync(
                    stream,
                    index switch
                    {
                        0 => "Use `nginx -t` first.",
                        1 => "\"Check Nginx Config.\"",
                        _ => "Second answer.",
                    }
                )
        );
        await using var f = await FixtureAsync(peer.BaseUri);
        var owner = await f.Manager.CreateNamedAsync("main", "plain", null, null);
        var states = new ConcurrentQueue<string?>();
        f.Manager.Changed += value =>
        {
            if (value.SessionId == owner.Id && value.Kind == SessionEventKind.StateChanged)
                states.Enqueue(owner.Metadata().DisplayName);
        };
        await RunUserTurnAsync(f.Manager, owner, "How do I check my nginx config?");
        var pending = owner.AutoTitle.Pending;
        Assert.NotNull(pending);
        await pending.WaitAsync(TimeSpan.FromSeconds(10));

        Assert.Equal("Check Nginx Config", owner.Metadata().DisplayName);
        Assert.Equal(
            "Check Nginx Config",
            SessionCatalog.Text(f.Manager.Catalog.Get(owner.Id)?["displayName"])
        );
        Assert.Contains("Check Nginx Config", states);
        var title = JsonNode.Parse((await peer.RequestAt(1)).Body)!.AsObject();
        Assert.Equal(SessionAutoTitle.Instructions, ResponsesRequestShape.SystemPrompt(title));
        Assert.True(title["tools"] is null || title["tools"]!.AsArray().Count == 0);
        // The system prompt leads; the title request carries one transcript item after it.
        var transcript = title["input"]!.AsArray().Skip(1).ToArray();
        var input = string.Concat(
            transcript
                .SelectMany(item => item!["content"]!.AsArray())
                .Select(part => part!["text"]?.ToString())
        );
        Assert.Single(transcript);
        Assert.Contains("How do I check my nginx config?", input);
        Assert.Contains("Use `nginx -t` first.", input);
        Assert.DoesNotContain("foxwarm-message", input);
        Assert.DoesNotContain("currentSessionId", input);
        // The title exchange is not part of the Session conversation.
        var history = owner.History();
        Assert.Single(history, row => row["role"]?.ToString() == "model");
        Assert.DoesNotContain(history, row => row.ToJsonString().Contains("Check Nginx Config"));
        var manifests = await f.Manager.Journal.ListAsync(
            owner.Id,
            SessionAutoTitle.JournalPurpose,
            null,
            null,
            10
        );
        Assert.Single(manifests);

        await RunUserTurnAsync(f.Manager, owner, "And reload it?");
        Assert.Same(pending, owner.AutoTitle.Pending);
        Assert.Equal(3, peer.RequestCount);
        Assert.Equal("Check Nginx Config", owner.Metadata().DisplayName);
    }

    private static async Task RunUserTurnAsync(
        SessionManager manager,
        SessionOwner owner,
        string text
    )
    {
        await new SessionRuntime(manager).SubmitAndRunAsync(
            owner.Id,
            new QueueItem(
                QueueItemType.User,
                SessionBoundary.ChannelInput([new JsonObject { ["text"] = text }], "webui")
            )
        );
        await owner.DrainForegroundAsync().WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
    }

    private static Task SendAsync(NetworkStream stream, string text) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            Encoding.UTF8.GetBytes(
                "data: "
                    + new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = new JsonObject
                        {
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
                        },
                    }.ToJsonString()
                    + "\n\n"
            )
        );

    private sealed class Fixture(TempDirectory temp, SessionManager manager) : IAsyncDisposable
    {
        internal SessionManager Manager => manager;

        public async ValueTask DisposeAsync()
        {
            await manager.DisposeAsync();
            temp.Dispose();
        }
    }

    private static async Task<Fixture> FixtureAsync(
        Uri provider,
        string? appConfig = "sessionAutoTitle: true\n"
    )
    {
        var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            ModelsYaml(provider)
        );
        if (appConfig is not null)
            await File.WriteAllTextAsync(Path.Combine(data, "state", "config.yaml"), appConfig);
        var configuration = new ModelConfiguration(data);
        var manager = new SessionManager(
            data,
            Path.Combine(temp.Path, "work"),
            new ResponsesClientOptions(provider, "wire", "", "", "", 713),
            configuration.Models
        );
        await manager.LoadAsync();
        return new(temp, manager);
    }

    private static string ModelsYaml(Uri provider) =>
        new JsonObject
        {
            ["default"] = "local/wire",
            ["providers"] = new JsonObject
            {
                ["local"] = new JsonObject
                {
                    ["providerType"] = "openai-responses",
                    ["baseUrl"] = provider.ToString(),
                    ["models"] = new JsonArray("wire"),
                },
            },
        }.ToJsonString();

    private static SessionHistory History(params JsonObject[] rows) =>
        SessionHistory.FromJson(rows);
}
