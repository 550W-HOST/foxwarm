using System.Collections.Concurrent;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SessionAutoTitleTests
{
    private const string TitleMarker = "short titles for conversations";

    // Answers title requests with `title` and turns with `reply`, whatever order they arrive in.
    private static ScriptedResponsesSequenceServer Peer(
        int requests,
        Func<string, string> title,
        string reply = "Sure."
    ) =>
        new(
            requests,
            async (index, stream, request) =>
                await SendAsync(
                    stream,
                    request.Body.Contains(TitleMarker) ? title(request.Body) : reply
                )
        );

    private static async Task<JsonObject> TitleRequestAsync(ScriptedResponsesSequenceServer peer)
    {
        for (var index = 0; index < peer.RequestCount; index++)
        {
            var request = await peer.RequestAt(index);
            if (request.Body.Contains(TitleMarker))
                return JsonNode.Parse(request.Body)!.AsObject();
        }
        throw new InvalidOperationException("No title request.");
    }

    private static string? Name(Fixture f, string id) =>
        SessionCatalog.Text(f.Manager.Catalog.Get(id)?["displayName"]);

    [Fact]
    public async Task First_user_message_titles_an_unnamed_Session_once_outside_its_history()
    {
        // User decision (2026-12-18): the title comes from the first message as soon as it is sent.
        var release = new TaskCompletionSource();
        await using var peer = new ScriptedResponsesSequenceServer(
            3,
            async (index, stream, request) =>
            {
                if (request.Body.Contains(TitleMarker))
                {
                    await SendAsync(stream, "\"Check Nginx Config.\"");
                    return;
                }
                // The first reply waits until the title is in: titling doesn't wait for it.
                if (request.Body.Contains("nginx config"))
                    await release.Task.WaitAsync(TimeSpan.FromSeconds(10));
                await SendAsync(stream, "Use `nginx -t` first.");
            }
        );
        await using var f = await FixtureAsync(peer.BaseUri);
        var owner = await f.Manager.CreateNamedAsync("main", "plain", null, null);
        var states = new ConcurrentQueue<string?>();
        f.Manager.Changed += value =>
        {
            if (value.SessionId == owner.Id && value.Kind == SessionEventKind.StateChanged)
                states.Enqueue(owner.Metadata().DisplayName);
        };
        var turn = RunUserTurnAsync(f.Manager, owner, "How do I check my nginx config?");
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (owner.AutoTitle.Pending is null && DateTime.UtcNow < deadline)
            await Task.Delay(20);
        var pending = owner.AutoTitle.Pending;
        Assert.NotNull(pending);
        await pending.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("Check Nginx Config", owner.Metadata().DisplayName);
        Assert.Equal("Check Nginx Config", Name(f, owner.Id));
        Assert.Contains("Check Nginx Config", states);
        release.SetResult();
        await turn;

        var title = await TitleRequestAsync(peer);
        Assert.Equal(SessionAutoTitle.Instructions, ResponsesRequestShape.SystemPrompt(title));
        Assert.True(title["tools"] is null || title["tools"]!.AsArray().Count == 0);
        // The system prompt leads; the title request carries one item after it: the message.
        var transcript = title["input"]!.AsArray().Skip(1).ToArray();
        var input = string.Concat(
            transcript
                .SelectMany(item => item!["content"]!.AsArray())
                .Select(part => part!["text"]?.ToString())
        );
        Assert.Single(transcript);
        Assert.Contains("How do I check my nginx config?", input);
        Assert.DoesNotContain("nginx -t", input);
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

    [Fact]
    public async Task A_first_message_is_titled_while_its_turn_still_runs()
    {
        var reply = new TaskCompletionSource();
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            async (index, stream, request) =>
            {
                if (request.Body.Contains(TitleMarker))
                    await SendAsync(stream, "Long travel guide");
                else
                {
                    await reply.Task.WaitAsync(TimeSpan.FromSeconds(10));
                    await SendAsync(stream, "Here is the guide.");
                }
            }
        );
        await using var f = await FixtureAsync(peer.BaseUri);
        var owner = await f.Manager.CreateNamedAsync("main", "stopped", null, null);
        var turn = RunUserTurnAsync(f.Manager, owner, "Write a 2000-word travel guide");
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (owner.AutoTitle.Pending is null && DateTime.UtcNow < deadline)
            await Task.Delay(20);
        await owner.AutoTitle.Pending!.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("Long travel guide", Name(f, owner.Id));
        Assert.False(turn.IsCompleted);
        reply.SetResult();
        await turn;
    }

    [Fact]
    public async Task Simple_welcome_topic_name_gives_way_to_the_first_message_title()
    {
        await using var peer = Peer(3, body => body.Contains("小王") ? "称呼和用途" : "unexpected");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.Chinese, simple: true);
        Assert.Equal("欢迎", Name(f, id!));
        var welcome = f.Manager.Find(id!)!;

        await RunUserTurnAsync(f.Manager, welcome, "叫我小王，我想学英语");
        await welcome.AutoTitle.Pending!.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Equal("称呼和用途", Name(f, id!));

        // The same name on an ordinary Session, set by the user, is kept.
        var named = await f.Manager.CreateNamedAsync("main", "named", "Welcome", null);
        await RunUserTurnAsync(f.Manager, named, "Hi");
        Assert.Null(named.AutoTitle.Pending);
        Assert.Equal("Welcome", Name(f, named.Id));
        Assert.Equal(3, peer.RequestCount);
    }

    [Fact]
    public async Task A_rename_of_the_welcome_topic_is_kept()
    {
        await using var peer = Peer(1, _ => "unexpected", "Nice to meet you.");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.English, simple: true);
        Assert.Equal("Welcome", Name(f, id!));
        await f.Manager.RenameAsync(id!, "Getting started");
        await RunUserTurnAsync(f.Manager, f.Manager.Find(id!)!, "Call me Sam.");
        Assert.Null(f.Manager.Find(id!)!.AutoTitle.Pending);
        Assert.Equal("Getting started", Name(f, id!));
        Assert.Equal(1, peer.RequestCount);
    }

    [Fact]
    public async Task Full_mode_welcome_stays_unnamed_until_titled()
    {
        await using var peer = Peer(1, _ => "unused");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.English);
        Assert.Null(Name(f, id!));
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
