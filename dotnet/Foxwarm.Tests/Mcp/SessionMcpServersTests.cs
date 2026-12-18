using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using ModelContextProtocol.AspNetCore;
using ModelContextProtocol.Protocol;

namespace Foxwarm.Tests;

public sealed class SessionMcpServersTests
{
    private static string Token(string label) => "wfd1." + label + "." + Guid.NewGuid().ToString("N");

    private static SessionMcpMount Mount(
        string grant,
        string url,
        string token,
        long revision = 1,
        string name = "workbench",
        DateTimeOffset? expires = null
    ) =>
        new(
            grant,
            revision,
            [
                new SessionMcpServer(
                    name,
                    url,
                    new Dictionary<string, string> { ["Authorization"] = "Bearer " + token },
                    expires ?? DateTimeOffset.UtcNow.AddHours(1)
                ),
            ]
        );

    private static ExternalChannelContext Source(string conversation = "dispatch") =>
        new("alpha", "telegram", conversation, "11", "operator", _ => Task.CompletedTask);

    private static async Task<JsonNode?> CallAsync(
        ExternalChannelFixture f,
        SessionOwner owner,
        string tool = "echo"
    ) =>
        await f.ToolAsync(
            "ctl",
            CtlTestArgs.Unified(
                new JsonObject { ["toolId"] = "mcp:workbench/" + tool, ["args"] = new JsonObject() }
            ),
            owner
        );

    private static async Task<SessionOwner> DispatchAsync(
        ExternalChannelFixture f,
        string text,
        SessionMcpMount? mount
    )
    {
        var source = Source();
        await f.Router.HandleExternalMessageAsync(
            source,
            new ExternalChannelMessage([new JsonObject { ["text"] = text }], SessionMcp: mount)
        );
        var id = SessionWait.Text(f.Manager.ChannelBinding(source.Target)?["sessionId"])!;
        var owner = f.Manager.Find(id)!;
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        return owner;
    }

    private static async Task AppendQueuedAsync(SessionOwner owner)
    {
        var items = owner.Entry.WithState(state => state.Queue.ToArray());
        Assert.True(await owner.Registry.HostFor(owner.Id).AppendQueuedInputsAsync(items));
    }

    [Fact]
    public async Task Mount_switches_only_when_its_input_is_canonically_appended()
    {
        await using var peer = await SessionPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var first = Token("first");
        var owner = await DispatchAsync(f, "first dispatch", Mount("g1", peer.Url, first));
        var mcp = f.Manager.OutboundMcp.SessionServers;

        // Queued but not read: nothing is mounted yet.
        Assert.Null(mcp.Active(owner));
        Assert.Empty(mcp.Names(owner));
        Assert.Contains("not configured", (await CallAsync(f, owner))!.ToJsonString());

        await AppendQueuedAsync(owner);
        Assert.Equal("g1", mcp.Active(owner)!.GrantKey);
        var result = (await CallAsync(f, owner))!.ToJsonString();
        Assert.Equal("Bearer " + first, peer.LastAuthorization);
        // The echoed credential is masked by Main's tool-output redaction before the model sees it.
        Assert.Contains(first, result);
        Assert.DoesNotContain(first, f.Manager.Secrets!.Redact(result, "tool-output"));

        // A newer dispatch waits in the queue: calls keep the earlier credential.
        var second = Token("second");
        await DispatchAsync(f, "second dispatch", Mount("g2", peer.Url, second));
        await CallAsync(f, owner);
        Assert.Equal("Bearer " + first, peer.LastAuthorization);

        await AppendQueuedAsync(owner);
        Assert.Equal("g2", mcp.Active(owner)!.GrantKey);
        await CallAsync(f, owner);
        Assert.Equal("Bearer " + second, peer.LastAuthorization);

        // Input without a mount keeps the current one.
        await DispatchAsync(f, "follow-up", null);
        await AppendQueuedAsync(owner);
        Assert.Equal("g2", mcp.Active(owner)!.GrantKey);

        // A mount without that server closes the Session's connection to it.
        await DispatchAsync(f, "other", Mount("g3", peer.Url, Token("third"), name: "other"));
        await AppendQueuedAsync(owner);
        Assert.Contains("not configured", (await CallAsync(f, owner))!.ToJsonString());
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        while (f.Manager.OutboundMcp.HoldsOwner(owner))
            await Task.Delay(20, deadline.Token);

        // Neither the queue nor history on disk nor the Archive kept a credential.
        foreach (var file in Directory.EnumerateFiles(f.Data, "*", SearchOption.AllDirectories))
        {
            var bytes = await File.ReadAllBytesAsync(file);
            var text = System.Text.Encoding.UTF8.GetString(bytes);
            Assert.DoesNotContain(first, text);
            Assert.DoesNotContain(second, text);
        }
    }

    [Fact]
    public async Task Ingress_rejects_a_malformed_or_shadowing_mount_before_any_effect()
    {
        await using var peer = await SessionPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        await f.Manager.OutboundMcp.ConfigureAsync(
            new JsonObject { ["name"] = "workbench", ["url"] = peer.Url },
            default
        );
        var source = Source();
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            f.Router.HandleExternalMessageAsync(
                source,
                new ExternalChannelMessage(
                    [new JsonObject { ["text"] = "x" }],
                    SessionMcp: Mount("g1", peer.Url, Token("t"))
                )
            )
        );
        Assert.Null(f.Manager.ChannelBinding(source.Target));
        Assert.Throws<InvalidDataException>(() =>
            SessionMcpMount.Parse(
                "g",
                1,
                JsonNode.Parse(
                    "[{\"name\":\"a\",\"url\":\"file:///etc/passwd\",\"headers\":{},\"expiresAt\":\"2030-01-01T00:00:00Z\"}]"
                )
            )
        );
        Assert.Throws<InvalidDataException>(() =>
            SessionMcpMount.Parse(
                "g",
                1,
                new JsonArray(
                    Enumerable
                        .Range(0, 5)
                        .Select(index =>
                            (JsonNode?)
                                new JsonObject
                                {
                                    ["name"] = "s" + index,
                                    ["url"] = peer.Url,
                                    ["expiresAt"] = "2030-01-01T00:00:00Z",
                                }
                        )
                        .ToArray()
                )
            )
        );
    }

    [Fact]
    public async Task Renew_never_overwrites_a_newer_dispatch_and_Restore_only_fills_an_empty_Session()
    {
        await using var peer = await SessionPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var mcp = f.Manager.OutboundMcp.SessionServers;
        var owner = await DispatchAsync(f, "start", null);
        await AppendQueuedAsync(owner);

        Assert.True(mcp.Restore(owner, Mount("g1", peer.Url, Token("restored"))));
        Assert.False(mcp.Restore(owner, Mount("g0", peer.Url, Token("other"))));
        Assert.Equal("g1", mcp.Active(owner)!.GrantKey);

        var pending = Token("pending");
        await DispatchAsync(f, "newer", Mount("g2", peer.Url, pending));
        // A Session with input waiting to mount is not restored either.
        mcp.Clear(owner, "g1");
        Assert.False(mcp.Restore(owner, Mount("g1", peer.Url, Token("late"))));
        Assert.False(mcp.Restore(owner, Mount("g2", peer.Url, Token("unused"))));

        // Renewing the old grant cannot replace the newer pending dispatch.
        Assert.False(mcp.Renew(owner, Mount("g1", peer.Url, Token("old-renew"), revision: 2)));
        var renewed = Token("renewed");
        Assert.False(mcp.Renew(owner, Mount("g2", peer.Url, Token("stale"), revision: 0)));
        Assert.True(mcp.Renew(owner, Mount("g2", peer.Url, renewed, revision: 1)));
        await AppendQueuedAsync(owner);
        Assert.Equal("g2", mcp.Active(owner)!.GrantKey);
        await CallAsync(f, owner);
        Assert.Equal("Bearer " + renewed, peer.LastAuthorization);

        // A renewal of the active grant applies at once, even mid-turn.
        var current = Token("current");
        Assert.True(mcp.Renew(owner, Mount("g2", peer.Url, current, revision: 2)));
        await CallAsync(f, owner);
        Assert.Equal("Bearer " + current, peer.LastAuthorization);

        Assert.True(mcp.Clear(owner, "g2"));
        Assert.Null(mcp.Active(owner));
    }

    [Fact]
    public async Task Mounts_are_private_to_their_Session_expire_and_end_with_deletion()
    {
        await using var peer = await SessionPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var mcp = f.Manager.OutboundMcp.SessionServers;
        var owner = await DispatchAsync(f, "start", null);
        Assert.True(mcp.Restore(owner, Mount("g1", peer.Url, Token("own"))));

        var search = await f.ToolAsync(
            "ctl",
            new JsonObject { ["command"] = "tool search echo" },
            owner
        );
        Assert.Contains("mcp:workbench/echo", search!.ToJsonString());

        var child = await f.Manager.CreateNamedAsync(
            "main",
            null,
            null,
            null,
            parentSessionId: owner.Id
        );
        child.Registry.TriggerOverride = _ => Task.CompletedTask;
        foreach (var other in new[] { f.Owner, child })
        {
            Assert.Empty(mcp.Names(other));
            Assert.Contains("not configured", (await CallAsync(f, other))!.ToJsonString());
            var hidden = await f.ToolAsync(
                "ctl",
                new JsonObject { ["command"] = "tool search echo" },
                other
            );
            Assert.DoesNotContain("mcp:workbench/echo", hidden!.ToJsonString());
        }

        // An expired server is gone without any further notice.
        Assert.True(
            mcp.Renew(owner, Mount("g1", peer.Url, Token("expired"), expires: DateTimeOffset.UtcNow.AddSeconds(-1)))
        );
        Assert.Empty(mcp.Names(owner));
        Assert.False(mcp.Holds(owner));

        Assert.True(mcp.Renew(owner, Mount("g1", peer.Url, Token("again"))));
        Assert.True(mcp.Holds(owner));

        // Deletion ends the lifetime and its mount.
        var plain = await f.Manager.CreateNamedAsync("main", "plain", null, null);
        Assert.True(mcp.Restore(plain, Mount("g9", peer.Url, Token("deleted"))));
        await f.Manager.DeleteAsync(plain.Id);
        Assert.Null(mcp.Active(plain));
    }

    [Fact]
    public async Task A_pending_restore_holds_only_its_Session_new_turns_for_at_most_the_limit()
    {
        if (OperatingSystem.IsWindows())
            return;
        SessionMcpServers? mcp = null;
        SessionOwner? held = null;
        var seen = new ConcurrentQueue<(string Body, string? Grant, long Revision)>();
        await using var provider = new ScriptedResponsesSequenceServer(
            4,
            async (_, stream, request) =>
            {
                var active = mcp!.Active(held!);
                seen.Enqueue((request.Body, active?.GrantKey, active?.Revision ?? 0));
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(new JsonArray(ExternalChannelFixture.Output("ok")))
                );
            }
        );
        await using var f = await ExternalChannelFixture.CreateAsync(provider: provider.BaseUri);
        mcp = f.Manager.OutboundMcp.SessionServers;
        held = await f.Manager.CreateNamedAsync("main", "held", null, null);
        var other = await f.Manager.CreateNamedAsync("main", "other", null, null);
        async Task Send(SessionOwner owner, string text) =>
            Assert.Equal(202, (await f.Router.HandleMessageAsync(new(owner.Id, "webui"), new(text, text))).Status);
        async Task<long> Elapsed(Func<Task> action)
        {
            var clock = System.Diagnostics.Stopwatch.StartNew();
            await action();
            return clock.ElapsedMilliseconds;
        }

        // Restore lands: the held turn starts afterwards, with the restored credentials.
        Assert.True(mcp.Hold(held, "g1", TimeSpan.FromSeconds(30)));
        await Send(held, "case-restore");
        await Send(other, "case-other");
        Assert.Contains("case-other", (await provider.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(10))).Body);
        await other.DrainForegroundAsync();
        await Task.Delay(300);
        Assert.Equal(1, provider.RequestCount);
        Assert.False(held.Metadata().Busy);
        Assert.Single(held.Entry.Snapshot().Queue);
        Assert.True(mcp.Restore(held, Mount("g1", "http://127.0.0.1:9/mcp", Token("restored"), revision: 2)));
        Assert.Contains("case-restore", (await provider.RequestAt(1).WaitAsync(TimeSpan.FromSeconds(10))).Body);
        await held.DrainForegroundAsync();
        Assert.Equal("g1", seen.Last().Grant);
        Assert.Equal(2, seen.Last().Revision);

        // A live mount needs no hold.
        Assert.False(mcp.Hold(held, "g1", TimeSpan.FromSeconds(30)));

        // Unreachable workbench: the turn starts without servers once the limit passes.
        Assert.True(mcp.Clear(held, "g1"));
        Assert.True(mcp.Hold(held, "g1", TimeSpan.FromMilliseconds(600)));
        var timedOut = await Elapsed(async () =>
        {
            await Send(held, "case-timeout");
            await provider.RequestAt(2).WaitAsync(TimeSpan.FromSeconds(10));
        });
        await held.DrainForegroundAsync();
        Assert.InRange(timedOut, 500, 9_000);
        Assert.Null(seen.Last().Grant);

        // A final refusal clears the grant and releases the turn at once.
        Assert.True(mcp.Hold(held, "g1", TimeSpan.FromSeconds(30)));
        await Send(held, "case-final");
        await Task.Delay(200);
        Assert.Equal(3, provider.RequestCount);
        var released = await Elapsed(async () =>
        {
            mcp.Clear(held, "g1");
            await provider.RequestAt(3).WaitAsync(TimeSpan.FromSeconds(10));
        });
        await held.DrainForegroundAsync();
        Assert.InRange(released, 0, 5_000);
        Assert.Contains("case-final", seen.Last().Body);
    }

    [Fact]
    public async Task A_dispatch_with_its_own_mount_ends_the_hold_and_holds_are_capped()
    {
        await using var f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() }
        );
        var mcp = f.Manager.OutboundMcp.SessionServers;
        var owner = await DispatchAsync(f, "start", null);
        await AppendQueuedAsync(owner);

        Assert.True(mcp.Hold(owner, "g1", TimeSpan.FromHours(1)));
        Assert.True(mcp.Holds(owner));
        var waiting = mcp.WaitForMountAsync(owner);
        Assert.False(waiting.IsCompleted);
        await DispatchAsync(f, "newer", Mount("g2", "http://127.0.0.1:9/mcp", Token("newer")));
        await waiting.WaitAsync(TimeSpan.FromSeconds(5));
        // Input waiting to mount its own servers refuses a new hold.
        Assert.False(mcp.Hold(owner, "g1", TimeSpan.FromSeconds(30)));
        await AppendQueuedAsync(owner);

        // A hold never outlasts MaxHold, and Release lets the turn start without servers.
        mcp.Clear(owner, "g2");
        Assert.True(mcp.Hold(owner, "g1", TimeSpan.FromHours(1)));
        var hold = owner.Entry.WithState(state => state.SessionMcpHold)!;
        Assert.InRange(hold.Deadline - Environment.TickCount64, 1, (long)SessionMcpServers.MaxHold.TotalMilliseconds);
        waiting = mcp.WaitForMountAsync(owner);
        Assert.False(mcp.Release(owner, "other"));
        Assert.True(mcp.Release(owner, "g1"));
        await waiting.WaitAsync(TimeSpan.FromSeconds(5));
    }

    [Fact]
    public async Task A_restart_starts_without_mounts()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
        var token = Token("restart");
        string id;
        await using (var first = new SessionManager(data, work, options, HostModels.ForTest(options)))
        {
            await first.LoadMainHostAsync();
            var owner = await first.CreateNamedAsync("main", "mounted", null, null);
            id = owner.Id;
            Assert.True(first.OutboundMcp.SessionServers.Restore(owner, Mount("g1", "http://127.0.0.1:9/mcp", token)));
            first.BeginShutdown();
            await first.ShutdownAsync();
        }
        await using var second = new SessionManager(data, work, options, HostModels.ForTest(options));
        await second.LoadMainHostAsync();
        var reloaded = await second.RequiredAsync(id);
        Assert.Null(second.OutboundMcp.SessionServers.Active(reloaded));
        second.BeginShutdown();
        await second.ShutdownAsync();
        foreach (var file in Directory.EnumerateFiles(data, "*", SearchOption.AllDirectories))
            Assert.DoesNotContain(token, await File.ReadAllTextAsync(file));
    }

    // Official SDK stateless peer whose tool echoes the Authorization header it received.
    private sealed class SessionPeer(WebApplication app) : IAsyncDisposable
    {
        internal readonly ConcurrentQueue<string> Authorizations = new();
        internal string Url { get; private set; } = "";
        internal string? LastAuthorization => Authorizations.LastOrDefault();

        internal static async Task<SessionPeer> StartAsync()
        {
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            builder.Services.AddHttpContextAccessor();
            builder
                .Services.AddMcpServer(options =>
                    options.ServerInfo = new() { Name = "session-peer", Version = "1" }
                )
                .WithHttpTransport(options => options.SessionMode = HttpServerSessionMode.Stateless)
                .WithListToolsHandler(
                    (_, _) =>
                        ValueTask.FromResult(
                            new ListToolsResult
                            {
                                Tools =
                                [
                                    new Tool
                                    {
                                        Name = "echo",
                                        InputSchema = JsonSerializer.SerializeToElement(
                                            new { type = "object" }
                                        ),
                                    },
                                ],
                            }
                        )
                )
                .WithCallToolHandler(
                    (context, _) =>
                    {
                        var http = context
                            .Services!.GetRequiredService<Microsoft.AspNetCore.Http.IHttpContextAccessor>()
                            .HttpContext!;
                        return ValueTask.FromResult(
                            new CallToolResult
                            {
                                Content =
                                [
                                    new TextContentBlock
                                    {
                                        Text = "authorization=" + http.Request.Headers.Authorization,
                                    },
                                ],
                            }
                        );
                    }
                );
            var app = builder.Build();
            var peer = new SessionPeer(app);
            app.Use(
                async (context, next) =>
                {
                    if (context.Request.Method == "POST")
                    {
                        context.Request.EnableBuffering();
                        using var reader = new StreamReader(context.Request.Body, leaveOpen: true);
                        var body = await reader.ReadToEndAsync();
                        context.Request.Body.Position = 0;
                        if (body.Contains("\"tools/call\"", StringComparison.Ordinal))
                            peer.Authorizations.Enqueue(context.Request.Headers.Authorization.ToString());
                    }
                    await next(context);
                }
            );
            app.MapMcp("/mcp");
            await app.StartAsync();
            peer.Url =
                app.Services.GetRequiredService<IServer>()
                    .Features.Get<IServerAddressesFeature>()!
                    .Addresses.Single() + "/mcp";
            return peer;
        }

        public async ValueTask DisposeAsync()
        {
            await app.StopAsync();
            await app.DisposeAsync();
        }
    }
}
