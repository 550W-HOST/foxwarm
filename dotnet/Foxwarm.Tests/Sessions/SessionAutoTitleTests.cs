using System.Collections.Concurrent;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SessionAutoTitleTests
{
    private const string TitleMarker = AutomaticTitleRequests.Marker;

    // Answers title requests with `title(body)` and turns with `reply`, in whatever order they
    // arrive; `hold` delays turn replies until it completes.
    private static ConcurrentResponsesServer Peer(
        Func<string, string> title,
        string reply = "Sure.",
        Task? hold = null
    ) =>
        new(
            async (request, stream) =>
            {
                if (request.Body.Contains(TitleMarker))
                {
                    await SendAsync(stream, title(request.Body));
                    return;
                }
                if (hold is not null)
                    await hold.WaitAsync(TimeSpan.FromSeconds(10));
                await SendAsync(stream, reply);
            }
        );

    private static CapturedHttpRequest[] Titles(ConcurrentResponsesServer peer) =>
        peer.Requests.Where(request => request.Body.Contains(TitleMarker)).ToArray();

    private static string? Name(Fixture f, string id) =>
        SessionCatalog.Text(f.Manager.Catalog.Get(id)?["displayName"]);

    private static async Task<Task> PendingTitleAsync(SessionOwner owner)
    {
        var deadline = DateTime.UtcNow.AddSeconds(10);
        while (owner.AutoTitle.Pending is null && DateTime.UtcNow < deadline)
            await Task.Delay(20);
        var pending = owner.AutoTitle.Pending;
        Assert.NotNull(pending);
        await pending.WaitAsync(TimeSpan.FromSeconds(10));
        return pending;
    }

    private static QueueItem UserMessage(string text) =>
        new(
            QueueItemType.User,
            SessionBoundary.ChannelInput([new JsonObject { ["text"] = text }], "webui")
        );

    [Fact]
    public async Task First_user_message_titles_an_unnamed_Session_once_outside_its_history()
    {
        // User decision (2026-12-18): the title comes from the first message as soon as it is
        // sent. The reply is held until the title is in, so titling doesn't wait for it.
        var release = new TaskCompletionSource();
        await using var peer = Peer(
            _ => "\"Check Nginx Config.\"",
            "Use `nginx -t` first.",
            release.Task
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
        var pending = await PendingTitleAsync(owner);
        Assert.Equal("Check Nginx Config", owner.Metadata().DisplayName);
        Assert.Equal("Check Nginx Config", Name(f, owner.Id));
        Assert.Contains("Check Nginx Config", states);
        Assert.False(turn.IsCompleted);
        release.SetResult();
        await turn;

        // The scripted servers recognize title requests by this phrase.
        Assert.Contains(TitleMarker, SessionAutoTitle.Instructions);
        var title = JsonNode.Parse(Assert.Single(Titles(peer)).Body)!.AsObject();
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
    public async Task A_first_message_stopped_while_waiting_for_a_turn_is_titled()
    {
        await using var peer = Peer(_ => "Long travel guide");
        await using var f = await FixtureAsync(peer.BaseUri);
        var owner = await f.Manager.CreateNamedAsync("main", "stopped", null, null);
        // Stop must reach a processor waiting for a slot. The queue is visible before it starts.
        var waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        owner.Registry.TurnAdmissionWaiting = () => waiting.TrySetResult();
        owner.Registry.TurnAdmission = async token =>
        {
            await Task.Delay(TimeSpan.FromSeconds(10), token);
            throw new TimeoutException("Stop did not cancel turn admission.");
        };
        var runtime = new SessionRuntime(f.Manager);
        await runtime.SubmitAndRunAsync(owner.Id, UserMessage("Write a 2000-word travel guide"));
        await waiting.Task.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.Null(owner.AutoTitle.Pending);
        Assert.True((await runtime.StopAsync(owner.Id)).AbortedInFlight);
        await PendingTitleAsync(owner);
        Assert.Equal("Long travel guide", Name(f, owner.Id));
        Assert.Contains(
            owner.History(),
            row => row.ToJsonString().Contains("Write a 2000-word travel guide")
        );
        Assert.Equal(1, peer.RequestCount);
    }

    [Fact]
    public async Task Simple_welcome_topic_name_gives_way_to_the_first_message_title()
    {
        await using var peer = Peer(body => body.Contains("小王") ? "称呼和用途" : "unexpected");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.Chinese, simple: true);
        Assert.Equal("欢迎", Name(f, id!));
        var welcome = f.Manager.Find(id!)!;

        await RunUserTurnAsync(f.Manager, welcome, "叫我小王，我想学英语");
        await PendingTitleAsync(welcome);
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
        await using var peer = Peer(_ => "unexpected", "Nice to meet you.");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.English, simple: true);
        Assert.Equal("Welcome", Name(f, id!));
        // Renamed to the other language's prepared name: still the user's choice.
        await f.Manager.RenameAsync(id!, "欢迎");
        await RunUserTurnAsync(f.Manager, f.Manager.Find(id!)!, "Call me Sam.");
        Assert.Null(f.Manager.Find(id!)!.AutoTitle.Pending);
        Assert.Equal("欢迎", Name(f, id!));
        Assert.Equal(1, peer.RequestCount);
    }

    [Fact]
    public async Task A_rename_back_to_the_prepared_name_is_kept()
    {
        await using var peer = Peer(_ => "unexpected");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.English, simple: true);
        await f.Manager.RenameAsync(id!, "Chosen");
        await f.Manager.RenameAsync(id!, "Welcome");
        await RunUserTurnAsync(f.Manager, f.Manager.Find(id!)!, "Hello");
        Assert.Null(f.Manager.Find(id!)!.AutoTitle.Pending);
        Assert.Equal("Welcome", Name(f, id!));
        Assert.Empty(Titles(peer));
    }

    [Fact]
    public async Task A_name_cleared_before_the_first_message_lets_it_title_the_Session()
    {
        await using var peer = Peer(_ => "Learning English");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.English, simple: true);
        await f.Manager.RenameAsync(id!, "Chosen");
        await f.Manager.RenameAsync(id!, null);
        var welcome = f.Manager.Find(id!)!;
        await RunUserTurnAsync(f.Manager, welcome, "I want to practise English");
        await PendingTitleAsync(welcome);
        Assert.Equal("Learning English", Name(f, id!));
        Assert.Single(Titles(peer));
    }

    [Fact]
    public async Task A_rename_from_an_earlier_owner_lifetime_is_kept()
    {
        // The catalog alone records the rename, as after a restart: only the exact prepared
        // name recorded in the welcome history counts as provisional.
        await using var peer = Peer(_ => "unexpected");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.Chinese, simple: true);
        f.Manager.Catalog.Rename(id!, "Welcome");
        await RunUserTurnAsync(f.Manager, f.Manager.Find(id!)!, "你好");
        Assert.Null(f.Manager.Find(id!)!.AutoTitle.Pending);
        Assert.Equal("Welcome", Name(f, id!));
    }

    [Fact]
    public async Task Full_mode_welcome_is_unnamed_and_a_name_the_user_gives_it_is_kept()
    {
        await using var peer = Peer(_ => "unexpected");
        await using var f = await FixtureAsync(peer.BaseUri);
        var id = await f.Manager.EnsureFirstRunSessionAsync(FirstRunWelcome.English);
        Assert.Null(Name(f, id!));
        await f.Manager.RenameAsync(id!, "Welcome");
        await RunUserTurnAsync(f.Manager, f.Manager.Find(id!)!, "Hello");
        Assert.Null(f.Manager.Find(id!)!.AutoTitle.Pending);
        Assert.Equal("Welcome", Name(f, id!));
        Assert.Empty(Titles(peer));
    }

    private static async Task RunUserTurnAsync(
        SessionManager manager,
        SessionOwner owner,
        string text
    )
    {
        await new SessionRuntime(manager).SubmitAndRunAsync(owner.Id, UserMessage(text));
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
