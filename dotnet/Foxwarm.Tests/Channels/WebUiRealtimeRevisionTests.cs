using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class WebUiRealtimeRevisionTests
{

    [Fact]
    public async Task Missing_authority_error_precedes_close_over_real_websockets()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        using (var catalog = new SessionCatalog(data))
        {
            catalog.Initialize();
            catalog.Upsert([SessionCatalogTests.Row("known", 0)]);
        }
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
            work,
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadAsync();
        await manager.CreateNamedAsync("main", "healthy", null, null);
        await using var terminals = new Foxwarm.Terminal.TerminalRegistry(
            data,
            CancellationToken.None
        );
        var runtime = new SessionRuntime(manager);
        var server = new HttpServer(
            [],
            0,
            "owned-test",
            null,
            manager,
            terminals,
            webUiEnabled: true
        );
        new WebUIChannel(
            manager,
            runtime,
            new MessageRouter(runtime),
            terminals,
            server.Downloads
        ).Register(server.App);
        await server.App.StartAsync();
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        try
        {
            var uri = new UriBuilder(server.App.Urls.Single())
            {
                Scheme = "ws",
                Path = "/api/webui/stream",
            }.Uri;
            async Task Probe()
            {
                using var socket = new ClientWebSocket();
                socket.Options.SetRequestHeader("Authorization", "Bearer owned-test");
                await socket.ConnectAsync(uri, stop.Token);
                async Task<JsonObject?> ReadFrame()
                {
                    using var stream = new MemoryStream();
                    var buffer = new byte[4096];
                    WebSocketReceiveResult result;
                    do
                    {
                        result = await socket.ReceiveAsync(buffer, stop.Token);
                        if (result.MessageType == WebSocketMessageType.Close)
                            return null;
                        stream.Write(buffer, 0, result.Count);
                    } while (!result.EndOfMessage);
                    return JsonNode.Parse(stream.ToArray())!.AsObject();
                }
                async Task Subscribe(long revision, params string[] ids)
                {
                    var message = new JsonObject
                    {
                        ["type"] = "set-subscriptions",
                        ["revision"] = revision,
                        ["sessionListActive"] = false,
                        ["sessionListIds"] = new JsonArray(),
                        ["sessionIds"] = new JsonArray(
                            ids.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                        ),
                    };
                    await socket.SendAsync(
                        Encoding.UTF8.GetBytes(message.ToJsonString()),
                        WebSocketMessageType.Text,
                        true,
                        stop.Token
                    );
                }
                Assert.Equal("connected", (await ReadFrame())?["type"]?.ToString());
                await Subscribe(1, "healthy");
                JsonObject? frame;
                do
                {
                    frame = await ReadFrame();
                    Assert.NotNull(frame);
                } while (frame["type"]?.ToString() != "subscriptions-applied");
                await Subscribe(2, "healthy", "known");
                var seenError = false;
                while ((frame = await ReadFrame()) is not null)
                {
                    if (frame["code"]?.ToString() == "SESSION_STATE_UNAVAILABLE")
                    {
                        Assert.Equal(2, frame["revision"]!.GetValue<int>());
                        seenError = true;
                    }
                    Assert.NotEqual("session-deleted", frame["type"]?.ToString());
                }
                Assert.True(seenError);
                await socket.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", stop.Token);
            }
            await Task.WhenAll(Enumerable.Range(0, 32).Select(_ => Probe()));
        }
        finally
        {
            await server.App.StopAsync();
            await server.App.DisposeAsync();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task StalledSocketIsDroppedAndReconnectGetsCurrentToolSnapshot(bool conversation)
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "current", null, null);
        var runtime = new SessionRuntime(manager);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var slow = new ProbeSocket();
        var paused = Signal();
        slow.BeforeSend = async (frame, token) =>
        {
            if (SessionWait.Text(frame["type"]) == (conversation ? "conversation-start" : "session-state"))
            {
                paused.TrySetResult();
                await Task.Delay(Timeout.Infinite, token);
            }
        };
        var running = new WebUiRealtime(runtime, backlogLimit: 8192).RunAsync(slow, deadline.Token);
        if (conversation) slow.SetConversation(1, owner.Id);
        else slow.SetSessionUnion(1, [owner.Id]);
        await paused.Task.WaitAsync(deadline.Token);
        owner.BeginTool(new JsonObject { ["id"] = "retained", ["name"] = "read" });
        owner.Emit(SessionEventKind.CommandReply, new JsonObject
        {
            ["__meta"] = new JsonObject { ["temporary"] = true }, ["text"] = new string('x', 8192),
        });
        await running.WaitAsync(TimeSpan.FromSeconds(2));
        using var fresh = new ProbeSocket();
        var next = new WebUiRealtime(runtime).RunAsync(fresh, deadline.Token);
        try
        {
            if (conversation) fresh.SetConversation(1, owner.Id);
            else fresh.SetSessionUnion(1, [owner.Id]);
            await Until(() => fresh.Frames.Any(frame => SessionWait.Text(frame["type"]) == "subscriptions-applied"), deadline.Token);
            Assert.Contains(fresh.Frames, frame => SessionWait.Text(frame["event"]?["type"]) == "tool-call-snapshot" && frame.ToJsonString().Contains("retained"));
        }
        finally { deadline.Cancel(); await next; }
    }

    [Fact]
    public async Task A_queued_notice_survives_a_newer_subscription_revision()
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "current", null, null);
        var principal = new BrowserPrincipal("identity", "synthetic", "admin", [], "synthetic");
        var viewer = principal.Viewer!;
        manager.Seen.Read(viewer, _ => true);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var socket = new ProbeSocket();
        var held = Signal();
        var release = Signal();
        var server = new WebUiRealtime(new SessionRuntime(manager))
        {
            // Holds the sender on the first notice, so the second one is still queued.
            BeforeQueuedSend = async (frame, token) =>
            {
                if (SessionWait.Text(frame["type"]) != "session-seen" || held.Task.IsCompleted)
                    return;
                held.SetResult();
                await release.Task.WaitAsync(token);
            },
        };
        var running = server.RunAsync(socket, deadline.Token, principal: principal);
        try
        {
            bool Received(string type, long revision) =>
                socket.Frames.Any(frame => SessionWait.Text(frame["type"]) == type && frame["revision"]?.GetValue<long>() == revision);
            socket.SetSubscriptions(1, null);
            await Until(() => Received("subscriptions-applied", 1), deadline.Token);
            var first = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 1000;
            manager.Seen.Mark(viewer, owner.Id, first);
            await held.Task.WaitAsync(deadline.Token);
            manager.Seen.Mark(viewer, owner.Id, first + 1);
            socket.SetSubscriptions(2, null);
            await Until(() => Received("subscriptions-accepted", 2), deadline.Token);
            release.SetResult();
            await Until(() => Received("subscriptions-applied", 2), deadline.Token);
            await Until(
                () => socket.Frames.Count(frame => SessionWait.Text(frame["type"]) == "session-seen") == 2,
                deadline.Token
            );
        }
        finally
        {
            deadline.Cancel();
            await running;
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_queued_seen_notice_is_checked_again_when_it_is_written(bool unsubscribes)
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "current", null, null);
        var runtime = new SessionRuntime(manager);
        var visible = new List<string> { owner.Id };
        var principal = new BrowserPrincipal("identity", "synthetic", "member", visible, "synthetic");
        var viewer = principal.Viewer!;
        manager.Seen.Read(viewer, _ => true);
        using var access = new WebUiAccess(runtime, new AccessConfiguration(new JsonObject()));
        var scoped = new WebUiRequest(access, principal, "synthetic", false, () => true);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var socket = new ProbeSocket();
        var held = Signal();
        var release = Signal();
        var server = new WebUiRealtime(runtime)
        {
            BeforeQueuedSend = async (frame, token) =>
            {
                if (SessionWait.Text(frame["type"]) != "session-seen")
                    return;
                held.TrySetResult();
                await release.Task.WaitAsync(token);
            },
        };
        var running = server.RunAsync(socket, deadline.Token, scoped, principal);
        try
        {
            bool Received(string type, long revision) =>
                socket.Frames.Any(frame => SessionWait.Text(frame["type"]) == type && frame["revision"]?.GetValue<long>() == revision);
            socket.SetSubscriptions(1, null);
            await Until(() => Received("subscriptions-applied", 1), deadline.Token);
            manager.Seen.Mark(viewer, owner.Id, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 1000);
            await held.Task.WaitAsync(deadline.Token);
            if (unsubscribes)
                socket.SetSessionUnion(2, []);
            else
            {
                visible.Clear();
                socket.SetSubscriptions(2, null);
            }
            await Until(() => Received("subscriptions-accepted", 2), deadline.Token);
            release.SetResult();
            // Queued behind the notice, so the notice has been written or dropped by now.
            await Until(() => Received("subscriptions-applied", 2), deadline.Token);
            Assert.DoesNotContain(socket.Frames, frame => SessionWait.Text(frame["type"]) == "session-seen");
        }
        finally
        {
            deadline.Cancel();
            await running;
        }
    }

    [Fact]
    public async Task A_new_subscription_replays_the_clock_stop_that_never_reached_the_socket()
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "finishing", null, null);
        await ForkClearLifecycleTests.AppendAsync(owner, new JsonObject
        {
            ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = "Start a turn" }),
        });
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var socket = new ProbeSocket();
        var held = Signal();
        var release = Signal();
        var server = new WebUiRealtime(new SessionRuntime(manager))
        {
            BeforeQueuedSend = async (frame, token) =>
            {
                if (frame["rows"] is not JsonArray || frame["state"]?["busy"]?.GetValue<bool>() != false) return;
                held.TrySetResult();
                await release.Task.WaitAsync(token);
            },
        };
        var running = server.RunAsync(socket, deadline.Token);
        try
        {
            socket.SetConversation(1, owner.Id);
            await Until(() => socket.Frames.Any(frame => SessionWait.Text(frame["type"]) == "subscriptions-applied"), deadline.Token);
            owner.Entry.WithState(state => { state.Busy = true; state.BusyStartedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(); });
            owner.BeginModelAttempt();
            await Until(() => socket.Frames.Any(frame => frame["rows"]?.AsArray().Any(row => SessionWait.Text(row?["kind"]) == "live") == true), deadline.Token);
            owner.Entry.WithState(state => { state.Busy = false; state.BusyStartedAt = null; });
            owner.PublishStateChanged();
            await held.Task.WaitAsync(deadline.Token);
            socket.SetConversation(2, owner.Id, expanded: true);
            await Until(() => socket.Frames.Count(frame => SessionWait.Text(frame["type"]) == "conversation-start") == 2, deadline.Token);
            var recovered = socket.Frames.Last(frame => SessionWait.Text(frame["type"]) == "conversation-start");
            Assert.Equal(1, recovered["latestSeq"]!.GetValue<long>());
            Assert.NotNull(recovered["after"]);
            Assert.Empty(recovered["rows"]!.AsArray());
        }
        finally
        {
            release.TrySetResult();
            deadline.Cancel();
            await running;
        }
    }

    [Fact]
    public async Task Cold_replacement_while_writing_the_last_snapshot_cannot_ack_a_stale_baseline()
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "changing", null, null);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var socket = new ProbeSocket();
        var held = Signal();
        var release = Signal();
        socket.BeforeSend = async (frame, token) =>
        {
            if (SessionWait.Text(frame["type"]) != "model-stream-snapshot") return;
            held.TrySetResult();
            await release.Task.WaitAsync(token);
        };
        var running = new WebUiRealtime(new SessionRuntime(manager)).RunAsync(socket, deadline.Token);
        try
        {
            socket.SetConversation(1, owner.Id);
            await held.Task.WaitAsync(deadline.Token);
            manager.IdleReleaseDelay = TimeSpan.Zero;
            Assert.Equal(1, manager.ReleaseIdleOwners());
            var replacement = Assert.IsType<SessionOwner>(await manager.GetExistingAsync(owner.Id));
            replacement.PublishStateChanged();
            release.SetResult();
            await running.WaitAsync(deadline.Token);
            Assert.False(deadline.IsCancellationRequested);
            Assert.DoesNotContain(socket.Frames, frame => SessionWait.Text(frame["type"]) == "subscriptions-applied");
        }
        finally
        {
            deadline.Cancel();
            await running;
        }
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public async Task Losing_one_session_keeps_the_other_binding_live(bool movedOutOfScope, bool member)
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var removed = await manager.CreateNamedAsync("main", "removed", null, null);
        var id = removed.Id;
        var stay = await manager.CreateNamedAsync("main", "stay", null, null);
        var runtime = new SessionRuntime(manager);
        using var access = new WebUiAccess(runtime, new AccessConfiguration(new JsonObject()));
        var principal = new BrowserPrincipal("identity", "test", "member", ["main/*"], "test");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(12));
        using var socket = new ProbeSocket();
        var held = Signal();
        var release = Signal();
        var server = new WebUiRealtime(runtime)
        {
            BeforeQueuedSend = async (frame, token) =>
            {
                if (SessionWait.Text(frame["sessionId"]) != id || frame["projection"] is null) return;
                held.TrySetResult();
                await release.Task.WaitAsync(token);
            },
        };
        if (movedOutOfScope)
            await manager.MoveIdentityAsync(removed, new JsonObject { ["newAgentName"] = "elsewhere", ["createAgent"] = true });
        var running = member
            ? server.RunAsync(socket, deadline.Token, new WebUiRequest(access, principal, "test", false, () => true), principal)
            : server.RunAsync(socket, deadline.Token);
        bool Seen(string type) => socket.Frames.Any(frame => SessionWait.Text(frame["type"]) == type);
        try
        {
            socket.SetConversation(1, id, other: stay.Id);
            await Until(() => running.IsCompleted || Seen("subscriptions-applied"), deadline.Token);
            Assert.False(running.IsCompleted);
            if (!movedOutOfScope)
            {
                removed.BeginDraft("discard-this");
                await held.Task.WaitAsync(deadline.Token);
                await manager.DeleteAsync(id);
                release.SetResult();
            }
            await Until(() => running.IsCompleted || Seen("session-deleted"), deadline.Token);
            Assert.False(running.IsCompleted);
            Assert.Single(socket.Frames, f => SessionWait.Text(f["type"]) == "session-deleted" && SessionWait.Text(f["sessionId"]) == id);
            stay.BeginDraft("still-visible");
            await Until(() => socket.Frames.Any(f => f.ToJsonString().Contains("still-visible")), deadline.Token);
            Assert.DoesNotContain(socket.Frames, f => f.ToJsonString().Contains("discard-this") || f.ToJsonString().Contains("elsewhere/"));
        }
        finally
        {
            release.TrySetResult();
            deadline.Cancel();
            await running;
        }
    }

    [Fact]
    public async Task Moving_a_watched_session_reopens_its_alias_under_the_new_canonical_key()
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "moving", null, null);
        var requestedId = owner.Id;
        var server = new WebUiRealtime(new SessionRuntime(manager));
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        using (var first = new ProbeSocket())
        {
            var connected = server.RunAsync(first, deadline.Token);
            first.SetConversation(1, requestedId);
            await Until(() => first.Frames.Any(frame => SessionWait.Text(frame["type"]) == "subscriptions-applied"), deadline.Token);
            await manager.MoveIdentityAsync(owner, new JsonObject { ["newAgentName"] = "destination", ["createAgent"] = true });
            await connected.WaitAsync(deadline.Token);
            Assert.False(deadline.IsCancellationRequested);
        }
        using var next = new ProbeSocket();
        var running = server.RunAsync(next, deadline.Token);
        try
        {
            next.SetConversation(1, requestedId);
            await Until(() => next.Frames.Any(frame => SessionWait.Text(frame["type"]) == "subscriptions-applied"), deadline.Token);
            Assert.NotEqual(requestedId, owner.Id);
            Assert.Contains(next.Frames, frame => SessionWait.Text(frame["sessionResolutions"]?[requestedId]) == owner.Id);
            owner.BeginDraft("moved-stream");
            await Until(() => next.Frames.Any(frame => SessionWait.Text(frame["sessionId"]) == owner.Id
                && frame.ToJsonString().Contains("moved-stream")), deadline.Token);
        }
        finally
        {
            deadline.Cancel();
            await running;
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Conversation_follows_rehydrated_owner_without_a_new_subscription(bool expanded)
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var socket = new ProbeSocket();
        var running = new WebUiRealtime(new SessionRuntime(manager)).RunAsync(socket, deadline.Token);
        try
        {
            async Task<WeakReference> OpenAndRelease()
            {
                var original = await manager.CreateNamedAsync("main", "quiet", null, null);
                socket.SetConversation(1, original.Id, expanded);
                await Until(() => socket.Frames.Any(frame => SessionWait.Text(frame["type"]) == "subscriptions-applied"), deadline.Token);
                manager.IdleReleaseDelay = TimeSpan.Zero;
                Assert.Equal(1, manager.ReleaseIdleOwners());
                return new WeakReference(original);
            }
            var retired = await OpenAndRelease();
            for (var attempt = 0; attempt < 10 && retired.IsAlive; attempt++)
            {
                GC.Collect();
                GC.WaitForPendingFinalizers();
                await Task.Delay(50, deadline.Token);
            }
            Assert.False(retired.IsAlive);
            for (var turn = 1; turn <= 2; turn++)
            {
                if (turn > 1) Assert.Equal(1, manager.ReleaseIdleOwners());
                Assert.Null(manager.Find("quiet"));
                var current = Assert.IsType<SessionOwner>(await manager.GetExistingAsync("quiet"));
                var text = $"after release {turn}";
                var message = new JsonObject { ["role"] = "user", ["parts"] = new JsonArray(new JsonObject { ["text"] = text }) };
                await current.Entry.SaveLane.CommitCanonicalAppendAsync(state =>
                    LocalSessionTurnHost.PrepareCanonicalAppend(state, [message], [], true, false,
                        () => DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()));
                current.PublishStateChanged();
                await Until(() => socket.Frames.Any(frame => frame["rows"]?.ToJsonString().Contains(text) == true), deadline.Token);
            }
            var live = manager.Find("quiet")!;
            live.BeginDraft("resumed-stream");
            await Until(() => socket.Frames.Any(frame => frame.ToJsonString().Contains("resumed-stream")), deadline.Token);
            Assert.Single(socket.Frames, frame => SessionWait.Text(frame["type"]) == "subscriptions-accepted");
        }
        finally
        {
            deadline.Cancel();
            await running;
        }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Queued_conversation_projection_cannot_outlive_its_revision_or_grant(bool unsubscribe)
    {
        using var temp = new TempDirectory();
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        await using var manager = new SessionManager(temp.Path + "/data", temp.Path + "/work", options, HostModels.ForTest(options));
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "current", null, null);
        var runtime = new SessionRuntime(manager);
        var visible = new List<string> { owner.Id };
        var principal = new BrowserPrincipal("identity", "synthetic", "member", visible, "synthetic");
        using var access = new WebUiAccess(runtime, new AccessConfiguration(new JsonObject()));
        var viewer = new WebUiRequest(access, principal, "synthetic", false, () => true);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        using var socket = new ProbeSocket();
        var held = Signal();
        var release = Signal();
        var server = new WebUiRealtime(runtime)
        {
            BeforeQueuedSend = async (frame, token) =>
            {
                if (SessionWait.Text(frame["type"]) != "session-event" || frame["projection"] is null) return;
                held.TrySetResult();
                await release.Task.WaitAsync(token);
            },
        };
        var running = server.RunAsync(socket, deadline.Token, viewer, principal);
        try
        {
            bool Received(string type, long revision) => socket.Frames.Any(frame => SessionWait.Text(frame["type"]) == type
                && frame["revision"]?.GetValue<long>() == revision);
            socket.SetConversation(1, owner.Id);
            await Until(() => Received("subscriptions-applied", 1), deadline.Token);
            owner.BeginDraft("private-request");
            await held.Task.WaitAsync(deadline.Token);
            if (unsubscribe)
            {
                socket.SetSessionUnion(2, []);
                await Until(() => Received("subscriptions-accepted", 2), deadline.Token);
            }
            else visible.Clear();
            release.SetResult();
            if (unsubscribe) await Until(() => Received("subscriptions-applied", 2), deadline.Token);
            else await running.WaitAsync(deadline.Token);
            Assert.DoesNotContain(socket.Frames, frame => frame.ToJsonString().Contains("private-request"));
        }
        finally
        {
            deadline.Cancel();
            await running;
        }
    }

    private static TaskCompletionSource Signal() =>
        new(TaskCreationOptions.RunContinuationsAsynchronously);

    private static async Task Until(Func<bool> condition, CancellationToken token)
    {
        while (!condition())
            await Task.Delay(5, token);
    }

    internal sealed class ProbeSocket : WebSocket
    {
        private readonly Channel<byte[]?> incoming = Channel.CreateUnbounded<byte[]?>();
        internal bool AutoReplyToClose { get; init; } = true;
        internal bool ReceiveCancelled { get; private set; }
        internal TaskCompletionSource CloseOutputStarted { get; } = Signal();

        internal void ReplyToClose() => incoming.Writer.TryWrite(null);

        private WebSocketState state = WebSocketState.Open;
        public ConcurrentQueue<JsonObject> Frames { get; } = new();
        internal Func<JsonObject, CancellationToken, Task>? BeforeSend { get; set; }

        internal void SetLogs(long revision, string? id) =>
            incoming.Writer.TryWrite(
                Encoding.UTF8.GetBytes(
                    new JsonObject
                    {
                        ["type"] = "set-subscriptions",
                        ["revision"] = revision,
                        ["sessionListActive"] = false,
                        ["sessionIds"] = new JsonArray(),
                        ["sessionListIds"] = new JsonArray(),
                        ["logs"] = id is null ? null : new JsonObject { ["id"] = id },
                    }.ToJsonString()
                )
            );

        public void SetSubscriptions(
            long revision,
            string? id,
            string[]? list = null,
            string? logsId = null
        ) =>
            incoming.Writer.TryWrite(
                Encoding.UTF8.GetBytes(
                    new JsonObject
                    {
                        ["type"] = "set-subscriptions",
                        ["revision"] = revision,
                        ["logs"] = logsId is null ? null : new JsonObject { ["id"] = logsId },
                        ["sessionListActive"] = true,
                        ["sessionIds"] = id is null ? new JsonArray() : new JsonArray(id),
                        ["sessionListIds"] = new JsonArray(
                            (list ?? (id is null ? [] : [id]))
                                .Select(value => (JsonNode?)JsonValue.Create(value))
                                .ToArray()
                        ),
                    }.ToJsonString()
                )
            );

        internal void SetConversation(long revision, string id, bool expanded = false, string? other = null) => incoming.Writer.TryWrite(Encoding.UTF8.GetBytes(
            new JsonObject
            {
                ["type"] = "set-subscriptions", ["revision"] = revision, ["sessionListActive"] = false,
                ["sessionIds"] = other is null ? new JsonArray() : new JsonArray(other), ["sessionListIds"] = new JsonArray(),
                ["conversations"] = new JsonArray(new JsonObject
                {
                    ["sessionId"] = id, ["projection"] = "commentary=1&communications=all&usage=1", ["expanded"] = expanded,
                }),
            }.ToJsonString()));

        public void SetSessionUnion(long revision, string[] ids) =>
            incoming.Writer.TryWrite(
                Encoding.UTF8.GetBytes(
                    new JsonObject
                    {
                        ["type"] = "set-subscriptions",
                        ["revision"] = revision,
                        ["sessionListActive"] = false,
                        ["sessionIds"] = new JsonArray(
                            ids.Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
                        ),
                        ["sessionListIds"] = new JsonArray(),
                    }.ToJsonString()
                )
            );

        public override WebSocketCloseStatus? CloseStatus =>
            state == WebSocketState.Closed ? WebSocketCloseStatus.NormalClosure : null;
        public override string? CloseStatusDescription => null;
        public override WebSocketState State => state;
        public override string? SubProtocol => null;

        public override void Abort() => state = WebSocketState.Aborted;

        public override void Dispose() => state = WebSocketState.Closed;

        public override Task CloseAsync(
            WebSocketCloseStatus status,
            string? description,
            CancellationToken token
        )
        {
            state = WebSocketState.Closed;
            return Task.CompletedTask;
        }

        public override Task CloseOutputAsync(
            WebSocketCloseStatus status,
            string? description,
            CancellationToken token
        )
        {
            state = WebSocketState.CloseSent;
            CloseOutputStarted.TrySetResult();
            if (AutoReplyToClose)
                ReplyToClose();
            return Task.CompletedTask;
        }

        public override async Task<WebSocketReceiveResult> ReceiveAsync(
            ArraySegment<byte> buffer,
            CancellationToken token
        )
        {
            byte[]? bytes;
            try
            {
                bytes = await incoming.Reader.ReadAsync(token);
            }
            catch (OperationCanceledException)
            {
                ReceiveCancelled = true;
                throw;
            }
            if (bytes is null)
            {
                state = WebSocketState.Closed;
                return new WebSocketReceiveResult(0, WebSocketMessageType.Close, true);
            }
            bytes.AsSpan().CopyTo(buffer.AsSpan());
            return new WebSocketReceiveResult(bytes.Length, WebSocketMessageType.Text, true);
        }

        public override async Task SendAsync(
            ArraySegment<byte> buffer,
            WebSocketMessageType type,
            bool end,
            CancellationToken token
        )
        {
            var frame = JsonNode.Parse(buffer.AsSpan())!.AsObject();
            if (BeforeSend is { } before)
                await before(frame, token);
            Frames.Enqueue(frame);
        }
    }
}
