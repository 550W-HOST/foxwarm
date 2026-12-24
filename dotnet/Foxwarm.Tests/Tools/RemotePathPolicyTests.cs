using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Http.Features;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Tests;

// Directory rules over paths on another Node, against a real Node client.
public sealed class RemotePathPolicyTests
{
    // Observe the actual Main-to-Node messages, including the final dispatch after approval.
    private sealed class RecordingFeature(IHttpWebSocketFeature inner, Action<JsonObject> observe) : IHttpWebSocketFeature
    {
        public bool IsWebSocketRequest => inner.IsWebSocketRequest;
        public async Task<WebSocket> AcceptAsync(WebSocketAcceptContext context) =>
            new RecordingSocket(await inner.AcceptAsync(context), observe);
    }

    private sealed class RecordingSocket(WebSocket inner, Action<JsonObject> observe) : WebSocket
    {
        public override WebSocketCloseStatus? CloseStatus => inner.CloseStatus;
        public override string? CloseStatusDescription => inner.CloseStatusDescription;
        public override string? SubProtocol => inner.SubProtocol;
        public override WebSocketState State => inner.State;
        public override void Abort() => inner.Abort();
        public override void Dispose() => inner.Dispose();
        public override Task CloseAsync(WebSocketCloseStatus status, string? description, CancellationToken token) =>
            inner.CloseAsync(status, description, token);
        public override Task CloseOutputAsync(WebSocketCloseStatus status, string? description, CancellationToken token) =>
            inner.CloseOutputAsync(status, description, token);
        public override Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken token) =>
            inner.ReceiveAsync(buffer, token);
        public override Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType type, bool end, CancellationToken token)
        {
            if (type == WebSocketMessageType.Text && end)
                observe(JsonNode.Parse(buffer.AsSpan())!.AsObject());
            return inner.SendAsync(buffer, type, end, token);
        }
    }

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        private ToolRegistry registry = null!;
        private WebApplication app = null!;
        private readonly List<NodeCoreClient> clients = [];
        internal readonly ConcurrentQueue<(string Node, JsonObject Frame)> Sent = new();
        internal Action<JsonObject>? BeforeSend;

        // On disk under the real path, since the Node reports resolved locations.
        internal string Root => CanonicalPaths.Potential(Temp.Path);
        internal string Docs => Path.Combine(Root, "node", "docs");
        internal string Outside => Path.Combine(Root, "node", "outside");

        internal static async Task<Fixture> Create()
        {
            var f = new Fixture();
            Directory.CreateDirectory(f.Docs);
            Directory.CreateDirectory(f.Outside);
            var options = new ResponsesClientOptions(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);
            f.Manager = new(Path.Combine(f.Root, "data"), Path.Combine(f.Root, "work"), options, HostModels.ForTest(options));
            await f.Manager.LoadAsync();
            f.Owner = await f.Manager.CreateNamedAsync("main", "paths", null, null);
            f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            f.app = builder.Build();
            f.app.UseWebSockets();
            f.app.Map("/node_ws", (HttpContext context) =>
            {
                var node = context.Request.Query["id"].ToString();
                context.Features.Set<IHttpWebSocketFeature>(new RecordingFeature(
                    context.Features.Get<IHttpWebSocketFeature>()!, frame =>
                    {
                        f.Sent.Enqueue((node, frame));
                        f.BeforeSend?.Invoke(frame);
                    }
                ));
                return f.Manager.Nodes.HandleAsync(context);
            });
            f.Manager.Nodes.RegisterFileStreamRoutes(f.app);
            await f.app.StartAsync();
            var definitions = WorkspaceTools.Definitions();
            foreach (
                var item in NodeToolDefinitions.All()
                    .Concat(UnifiedToolDefinitions.All())
                    .Concat(FileDeliveryDefinitions.Definitions())
            )
                definitions.Add(item!.DeepClone());
            f.registry = SessionToolExecutor.CreateRegistry(
                definitions,
                f.Manager.OutboundMcp,
                owner => f.Manager.IdentityWorkspace(owner).ToolDirectory,
                f.Manager.Nodes,
                f.Manager.NodeProviders
            );
            await f.Connect("remote");
            await f.Manager.SelectNodeAsync(f.Owner, "remote");
            return f;
        }

        internal async Task<NodeCoreClient> Connect(string id)
        {
            var credential = Manager.Nodes.Registry.Create(id);
            var client = new NodeCoreClient(
                app.Urls.Single(),
                Path.Combine(Root, "node"),
                nodeId: id,
                authToken: credential["authToken"]!.GetValue<string>()
            ).Start();
            clients.Add(client);
            await client.State(NodeConnectionState.Registered);
            return client;
        }

        // A client from before path resolution: it runs tools and knows no such service.
        internal async Task<System.Net.WebSockets.ClientWebSocket> ConnectOld(string id)
        {
            var credential = Manager.Nodes.Registry.Create(id);
            var socket = new System.Net.WebSockets.ClientWebSocket();
            await socket.ConnectAsync(
                new Uri(app.Urls.Single().Replace("http", "ws") + $"/node_ws?id={id}&auth={credential["authToken"]!.GetValue<string>()}"),
                default
            );
            await NodeFileTransferTests.Fixture.Send(
                socket,
                new JsonObject
                {
                    ["type"] = "node_register",
                    ["nodeType"] = "old",
                    ["capabilities"] = new JsonObject
                    {
                        ["tools"] = new JsonArray(new JsonObject { ["name"] = "write" }),
                        ["features"] = new JsonObject(),
                    },
                    ["nodeProtocol"] = new JsonObject { ["min"] = 1, ["max"] = 3 },
                }
            );
            Assert.Equal("registered", (await NodeFileTransferTests.Fixture.Read(socket))["type"]!.GetValue<string>());
            return socket;
        }

        internal Task Policy(string yaml) => Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(yaml), default);

        // Denied by default, with one directory of any Node writable, in either rule form.
        internal Task AllowDocs(bool operations) =>
            Policy(
                "version: 1\ndefaultAction: deny\nrules:\n"
                    + (
                        operations
                            ? $"- {{op: [env.read, env.write, env.exec], path: {{within: '{Docs}'}}, action: allow}}\n"
                            : $"- {{action: allow, match: {{path: {{allWithin: '{Docs}'}}}}}}\n"
                    )
            );

        internal async Task<JsonNode?> Call(string name, JsonObject args)
        {
            var executor = new SessionToolExecutor(
                new WorkspaceTools(Manager.IdentityWorkspace(Owner).ToolDirectory),
                Owner,
                Manager,
                registry
            );
            executor.BeginTurn();
            return await executor.ExecuteAsync(new JsonObject { ["name"] = name, ["args"] = args }, default);
        }

        internal async Task<JsonNode?> Decide(Task<JsonNode?> call, bool approve, Action beforeDecision)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            string? id;
            while ((id = Owner.Entry.WithState(state =>
                SessionApprovals.Pending(state.Meta).FirstOrDefault()?["id"]?.GetValue<string>())) is null)
            {
                Assert.False(call.IsCompleted, "Call finished without asking for approval.");
                await Task.Delay(25, timeout.Token);
            }
            beforeDecision();
            await Manager.DecideToolApprovalAsync(Owner, id, approve, null, new JsonObject { ["kind"] = "administrator" });
            return await call.WaitAsync(TimeSpan.FromSeconds(30));
        }

        internal Task<JsonNode?> Write(string path) =>
            Call("write", new() { ["filePath"] = path, ["content"] = "x", ["createDirs"] = true });

        internal Task Authorize(string name, string path, string node) =>
            Manager.AuthorizeToolAsync(
                Owner,
                new(name, "builtin", name, new() { ["filePath"] = path, ["node"] = node, ["id"] = "i" }, ExecutionNode: node),
                Manager.IdentityWorkspace(Owner),
                default
            );

        public async ValueTask DisposeAsync()
        {
            foreach (var client in clients)
                await client.DisposeAsync();
            await app.StopAsync();
            await app.DisposeAsync();
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    private static void Success(JsonNode? result) =>
        Assert.True(result?.AsObject().FailureMessage() is null, result?.ToJsonString());

    private static void Failed(JsonNode? result) =>
        Assert.True(result?.AsObject().FailureMessage() is not null, result?.ToJsonString());

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task An_allowed_directory_covers_new_files_and_nothing_that_leaves_it(bool operations)
    {
        await using var f = await Fixture.Create();
        await f.AllowDocs(operations);
        Success(await f.Write(Path.Combine(f.Docs, "new", "deep", "a.md")));
        Assert.True(File.Exists(Path.Combine(f.Docs, "new", "deep", "a.md")));
        Success(await f.Call("read", new() { ["filePath"] = Path.Combine(f.Docs, "new", "deep", "a.md") }));

        Failed(await f.Write(f.Docs + "/../outside/a.md"));
        Failed(await f.Write(f.Docs + "-sibling/a.md"));
        Directory.CreateSymbolicLink(Path.Combine(f.Docs, "link"), f.Outside);
        Failed(await f.Write(Path.Combine(f.Docs, "link", "a.md")));
        File.CreateSymbolicLink(Path.Combine(f.Docs, "dangling.md"), Path.Combine(f.Outside, "dangling.md"));
        Failed(await f.Write(Path.Combine(f.Docs, "dangling.md")));
        Assert.Empty(Directory.EnumerateFileSystemEntries(f.Outside));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_patch_with_one_path_outside_changes_nothing(bool operations)
    {
        await using var f = await Fixture.Create();
        await f.AllowDocs(operations);
        string Patch(string second) =>
            $"*** Begin Patch\n*** Add File: {f.Docs}/one.md\n+1\n*** Add File: {second}\n+2\n*** End Patch";
        Failed(await f.Call("edit", new() { ["apply_patch"] = Patch(f.Outside + "/two.md") }));
        Assert.Empty(Directory.EnumerateFileSystemEntries(f.Docs));
        Success(await f.Call("edit", new() { ["apply_patch"] = Patch(f.Docs + "/two.md") }));
        Assert.True(File.Exists(Path.Combine(f.Docs, "two.md")));
    }

    [Theory]
    [InlineData(false, 10)]
    [InlineData(true, 10)]
    [InlineData(false, 200_000)]
    public async Task A_copy_needs_both_ends_inside(bool operations, int size)
    {
        await using var f = await Fixture.Create();
        await f.Connect("second");
        if (operations)
            await f.Policy(
                "version: 1\ndefaultAction: deny\nrules:\n"
                    + $"- {{op: [env.read, env.write], path: {{within: '{f.Docs}'}}, action: allow}}\n"
            );
        else
            await f.AllowDocs(false);
        await File.WriteAllTextAsync(Path.Combine(f.Docs, "a"), new string('a', size));
        await File.WriteAllTextAsync(Path.Combine(f.Outside, "a"), "secret");
        JsonObject Copy(string from, string to) =>
            new()
            {
                ["sourceNode"] = "remote",
                ["sourcePath"] = from,
                ["targetNode"] = "second",
                ["targetPath"] = to,
            };
        Failed(await f.Call("copy_between_nodes", Copy(f.Outside + "/a", f.Docs + "/b")));
        Failed(await f.Call("copy_between_nodes", Copy(f.Docs + "/a", f.Outside + "/b")));
        Assert.False(File.Exists(Path.Combine(f.Outside, "b")));
        Assert.False(File.Exists(Path.Combine(f.Docs, "b")));
        Success(await f.Call("copy_between_nodes", Copy(f.Docs + "/a", f.Docs + "/b")));
        Assert.Equal(size, new FileInfo(Path.Combine(f.Docs, "b")).Length);
    }

    [Fact]
    public async Task Copies_disclose_only_each_endpoints_roots_and_require_approval_for_production()
    {
        await using var f = await Fixture.Create();
        await f.Connect("build-box");
        await f.Connect("qa-laptop");
        await f.Connect("prod");
        var build = Directory.CreateDirectory(Path.Combine(f.Root, "dist")).FullName;
        var qa = Directory.CreateDirectory(Path.Combine(f.Root, "qa")).FullName;
        var prod = Directory.CreateDirectory(Path.Combine(f.Root, "prod")).FullName;
        await f.Policy($$"""
            version: 1
            defaultAction: deny
            rules:
              - {op: env.read, node: {exact: build-box}, path: {within: '{{build}}'}, action: allow}
              - {op: env.write, node: {exact: qa-laptop}, path: {within: '{{qa}}'}, action: allow}
              - {op: env.write, node: {exact: prod}, path: {within: '{{prod}}'}, action: ask}
              - {op: env.exec, path: {within: '{{f.Outside}}'}, action: deny}
              - {op: env.write, node: {exact: build-box}, path: {within: '{{f.Outside}}'}, action: deny}
            """);
        var source = Path.Combine(build, "pkg");
        var outside = Path.Combine(f.Outside, "pkg");
        var qaFile = Path.Combine(qa, "pkg");
        var prodFile = Path.Combine(prod, "pkg");
        await File.WriteAllTextAsync(source, "release");
        await File.WriteAllTextAsync(outside, "other");
        Task<JsonNode?> Copy(string from, string to, string target = "qa-laptop", string origin = "build-box") =>
            f.Call("copy_between_nodes", new()
            {
                ["sourceNode"] = origin, ["sourcePath"] = from, ["targetNode"] = target, ["targetPath"] = to,
            });
        Failed(await Copy(outside, qaFile));
        var invalid = Path.Combine(f.Outside, "copy");
        Failed(await Copy(source, invalid));
        Failed(await Copy(source, qaFile, origin: "remote"));
        Assert.False(File.Exists(invalid));
        Assert.False(File.Exists(qaFile));
        Success(await Copy(source, qaFile));
        Assert.Equal("release", await File.ReadAllTextAsync(qaFile));
        void Pending() => Assert.False(File.Exists(prodFile));
        Failed(await f.Decide(Copy(source, prodFile, "prod"), false, Pending));
        Assert.False(File.Exists(prodFile));
        Success(await f.Decide(Copy(source, prodFile, "prod"), true, Pending));
        Assert.Equal("release", await File.ReadAllTextAsync(prodFile));
        var allowed = new Dictionary<string, string> { ["build-box"] = build, ["qa-laptop"] = qa, ["prod"] = prod };
        var queries = f.Sent.Where(item => item.Frame["args"]?["roots"] is JsonArray).ToArray();
        Assert.Equal(allowed.Keys.Order(), queries.Select(item => item.Node).Distinct().Order());
        foreach (var (node, frame) in queries)
            Assert.Equal(allowed[node], Assert.Single(frame["args"]!["roots"]!.AsArray())!.GetValue<string>());
    }

    [Fact]
    public async Task Whole_call_rules_send_roots_only_for_selected_arguments()
    {
        await using var f = await Fixture.Create();
        await f.Connect("second");
        await f.Policy($$"""
            version: 1
            rules:
              - {action: deny, match: {path: {arg: sourcePath, anyNotWithin: '{{f.Docs}}' } } }
              - {action: deny, match: {args: {sourceNode: other}, path: {allWithin: '{{f.Outside}}' } } }
            """);
        var source = Path.Combine(f.Docs, "file");
        await File.WriteAllTextAsync(source, "ok");
        Success(await f.Call("copy_between_nodes", new()
        {
            ["sourceNode"] = "remote", ["sourcePath"] = source,
            ["targetNode"] = "second", ["targetPath"] = Path.Combine(f.Outside, "file"),
        }));
        var queries = f.Sent.Where(item => item.Frame["args"]?["roots"] is JsonArray).ToArray();
        Assert.NotEmpty(queries);
        foreach (var (node, frame) in queries)
        {
            Assert.Equal("remote", node);
            Assert.Equal(f.Docs, Assert.Single(frame["args"]!["roots"]!.AsArray())!.GetValue<string>());
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Direct_calls_send_authorized_locations_even_after_approval(bool ask)
    {
        await using var f = await Fixture.Create();
        await f.Policy($$"""
            version: 1
            defaultAction: deny
            rules:
              - {op: [env.read, env.write, env.exec], path: {within: '{{f.Docs}}'}, action: {{(ask ? "ask" : "allow")}}}
            """);
        var link = Path.Combine(f.Root, "alias");
        Directory.CreateSymbolicLink(link, f.Docs);
        var raw = Path.Combine(link, "file");
        var actual = Path.Combine(f.Docs, "file");
        async Task Run(string tool, JsonObject args)
        {
            f.Sent.Clear();
            var call = f.Call(tool, args);
            Success(ask ? await f.Decide(call, true, () => Assert.DoesNotContain(f.Sent, item => item.Frame["tool"] is not null)) : await call);
            var frame = Assert.Single(f.Sent, item => item.Frame["tool"]?.GetValue<string>() == tool).Frame;
            if (tool == "exec")
                Assert.Equal(f.Docs, frame["expectedCwd"]!.GetValue<string>());
            else
            {
                var path = Assert.Single(frame["expectedPaths"]!.AsArray())!;
                Assert.Equal(raw, path["path"]!.GetValue<string>());
                Assert.Equal(actual, path["resolved"]!.GetValue<string>());
            }
        }
        await Run("write", new() { ["filePath"] = raw, ["content"] = "start middle end" });
        await Run("read", new() { ["filePath"] = raw });
        await Run("exec", new() { ["command"] = "pwd", ["summary"] = "cwd", ["cwd"] = link });
        JsonObject Edit() => new() { ["filePath"] = raw, ["oldText"] = "start", ["oldTextEnd"] = "end", ["newText"] = "changed" };
        await Run("edit", Edit());
        Assert.Equal("changed", await File.ReadAllTextAsync(actual));
        var outside = Path.Combine(f.Outside, "file");
        await File.WriteAllTextAsync(outside, "start outside end");
        f.BeforeSend = frame =>
        {
            if (frame["tool"]?.GetValue<string>() != "edit")
                return;
            Directory.Delete(link);
            Directory.CreateSymbolicLink(link, f.Outside);
        };
        var edit = f.Call("edit", Edit());
        Failed(ask ? await f.Decide(edit, true, () => { }) : await edit);
        Assert.Equal(f.Outside, Directory.ResolveLinkTarget(link, true)!.FullName);
        Assert.Equal("start outside end", await File.ReadAllTextAsync(outside));
    }

    [Theory]
    [InlineData("send_file")]
    [InlineData("image_write_to_file")]
    public async Task File_delivery_paths_are_resolved_too(string tool)
    {
        await using var f = await Fixture.Create();
        await f.AllowDocs(false);
        await f.Authorize(tool, f.Docs + "/a.png", "remote");
        await Assert.ThrowsAsync<ToolAuthorizationDeniedException>(() =>
            f.Authorize(tool, f.Docs + "/../outside/a.png", "remote")
        );
    }

    [Fact]
    public async Task Exec_is_placed_by_its_resolved_directory()
    {
        await using var f = await Fixture.Create();
        await f.AllowDocs(true);
        JsonObject Touch(string? cwd)
        {
            var args = new JsonObject { ["command"] = "touch ran", ["summary"] = "s" };
            if (cwd is not null)
                args["cwd"] = cwd;
            return args;
        }
        Success(await f.Call("exec", Touch(f.Docs)));
        Assert.True(File.Exists(Path.Combine(f.Docs, "ran")));
        Failed(await f.Call("exec", Touch(f.Outside)));
        Assert.False(File.Exists(Path.Combine(f.Outside, "ran")));
        // The Agent directory on the Node is outside.
        Failed(await f.Call("exec", Touch(null)));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Unknown_locations_satisfy_restrictions_and_no_grant(bool operations)
    {
        await using var f = await Fixture.Create();
        using var old = await f.ConnectOld("old");
        f.Manager.Nodes.Registry.Create("offline");
        async Task Denied(string node) =>
            await Assert.ThrowsAnyAsync<ToolAuthorizationDeniedException>(() =>
                f.Manager.AuthorizeNodeFileAsync(f.Owner, node, f.Outside + "/a", "write", f.Manager.IdentityWorkspace(f.Owner), default)
            );
        await f.AllowDocs(operations);
        await Denied("old");
        await Denied("offline");
        // Neither "inside is denied" nor "outside is allowed" may pass an unknown location.
        foreach (
            var rule in operations
                ? new[]
                {
                    $"rules:\n- {{op: env.write, path: {{within: '{f.Docs}'}}, action: deny}}\n",
                    $"defaultAction: deny\nrules:\n- {{op: env.write, path: {{notWithin: '{f.Docs}'}}, action: allow}}\n",
                }
                : new[]
                {
                    $"rules:\n- {{action: deny, match: {{path: {{allWithin: '{f.Docs}'}}}}}}\n",
                    $"defaultAction: deny\nrules:\n- {{action: allow, match: {{path: {{anyNotWithin: '{f.Docs}'}}}}}}\n",
                }
        )
        {
            await f.Policy("version: 1\n" + rule);
            await Denied("old");
            await Denied("offline");
            // The same file on a Node that answers is known to be outside.
            await f.Manager.AuthorizeNodeFileAsync(
                f.Owner, "remote", f.Outside + "/a", "write", f.Manager.IdentityWorkspace(f.Owner), default
            );
        }
        // A policy whose directory rules cannot concern the Node needs no answer from it.
        await f.Policy($"version: 1\nrules:\n- {{action: deny, match: {{targetNode: remote, path: {{allWithin: '{f.Docs}'}}}}}}\n");
        await f.Manager.AuthorizeNodeFileAsync(
            f.Owner, "old", f.Outside + "/a", "write", f.Manager.IdentityWorkspace(f.Owner), default
        );
    }

    [Fact]
    public async Task An_approval_does_not_cover_a_directory_replaced_while_it_waited()
    {
        await using var f = await Fixture.Create();
        await f.Policy($"version: 1\ndefaultAction: deny\nrules:\n- {{action: ask, match: {{path: {{allWithin: '{f.Docs}'}}}}}}\n");
        Directory.CreateDirectory(Path.Combine(f.Docs, "sub"));
        Task<JsonNode?> Approved(Action meanwhile) =>
            f.Decide(f.Write(Path.Combine(f.Docs, "sub", "a.md")), true, meanwhile);
        Failed(
            await Approved(() =>
            {
                Directory.Delete(Path.Combine(f.Docs, "sub"));
                Directory.CreateSymbolicLink(Path.Combine(f.Docs, "sub"), f.Outside);
            })
        );
        Assert.Empty(Directory.EnumerateFileSystemEntries(f.Outside));
        File.Delete(Path.Combine(f.Docs, "sub"));
        Success(await Approved(() => { }));
        Assert.True(File.Exists(Path.Combine(f.Docs, "sub", "a.md")));
    }

    [Fact]
    public async Task External_callers_and_file_downloads_follow_the_same_directories()
    {
        await using var f = await InboundMcpFixture.CreateAsync(allow: false);
        var root = CanonicalPaths.Potential(f.Temp.Path);
        var docs = Directory.CreateDirectory(Path.Combine(root, "node", "docs")).FullName;
        var outside = Directory.CreateDirectory(Path.Combine(root, "node", "outside")).FullName;
        await File.WriteAllTextAsync(Path.Combine(outside, "secret"), "s");
        await File.WriteAllTextAsync(Path.Combine(docs, "open"), "o");
        File.CreateSymbolicLink(Path.Combine(docs, "link"), Path.Combine(outside, "secret"));
        var credential = f.Manager.Nodes.Registry.Create("remote");
        await using var node = new NodeCoreClient(
            f.Url[..^"/mcp".Length],
            Path.Combine(root, "node"),
            nodeId: "remote",
            authToken: credential["authToken"]!.GetValue<string>()
        ).Start();
        await node.State(NodeConnectionState.Registered);
        await f.PolicyAsync(
            $"version: 1\nrules:\n- {{action: allow, match: {{externalId: alpha, targetNode: remote, path: {{allWithin: '{docs}'}}}}}}\n"
        );
        await using var client = await f.ClientAsync();
        async Task<bool> Write(string path)
        {
            try
            {
                var result = await InboundMcpFixture.ConcreteAsync(
                    client, "node:remote/write", new() { ["filePath"] = path, ["content"] = "x" }
                );
                return result["isError"]?.GetValue<bool>() != true;
            }
            catch (ModelContextProtocol.McpException)
            {
                return false;
            }
        }
        Assert.True(await Write(docs + "/new"));
        Assert.True(File.Exists(Path.Combine(docs, "new")));
        Assert.False(await Write(docs + "/../outside/new"));
        Assert.False(File.Exists(Path.Combine(outside, "new")));

        async Task<System.Net.HttpStatusCode> Download(string path)
        {
            using var request = new HttpRequestMessage(
                HttpMethod.Get,
                f.Url[..^"/mcp".Length] + "/api/vscode-web/fs/read-file?nodeId=remote&path=" + Uri.EscapeDataString(path)
            );
            request.Headers.Add("Authorization", "Bearer " + InboundMcpFixture.Alpha);
            using var response = await f.Http.SendAsync(request);
            return response.StatusCode;
        }
        Assert.Equal(System.Net.HttpStatusCode.OK, await Download(docs + "/open"));
        Assert.Equal(System.Net.HttpStatusCode.Forbidden, await Download(docs + "/link"));
        Assert.Equal(System.Net.HttpStatusCode.Forbidden, await Download(outside + "/secret"));
    }

    // The Node's own check, after Main has authorized and sent the call.
    [Fact]
    public async Task The_Node_refuses_a_path_that_moved_after_it_was_authorized()
    {
        using var temp = new TempDirectory();
        var root = CanonicalPaths.Potential(temp.Path);
        var docs = Directory.CreateDirectory(Path.Combine(root, "docs")).FullName;
        var outside = Directory.CreateDirectory(Path.Combine(root, "outside")).FullName;
        var paths = new NodePaths(root, Path.Combine(root, "agents"));
        Directory.CreateSymbolicLink(Path.Combine(docs, "sub"), outside);
        var raw = Path.Combine(docs, "sub", "a");
        var expected = ExpectedPaths.Parse(new JsonArray(new JsonObject { ["path"] = raw, ["resolved"] = raw }));
        var tools = new NodeFileTools(paths);
        var error = await Assert.ThrowsAsync<NodeFileException>(() =>
            tools.Execute("write", new() { ["filePath"] = raw, ["content"] = "x" }, "main", null, false, expected)
        );
        Assert.Equal(NodePathProtocol.Changed, error.Code);
        await Assert.ThrowsAsync<NodeFileException>(() =>
            tools.Execute(
                "edit",
                new() { ["apply_patch"] = $"*** Begin Patch\n*** Add File: {docs}/first\n+1\n*** Add File: {raw}\n+2\n*** End Patch" },
                "main",
                null,
                false,
                expected
            )
        );
        Assert.False(File.Exists(Path.Combine(docs, "first")));
        await Assert.ThrowsAsync<NodeFileException>(() =>
            new NodeFileTransfer(paths).Write(raw, "main", "eA==", true, false, null, raw)
        );
        Assert.Empty(Directory.EnumerateFileSystemEntries(outside));
    }

    [Fact]
    public void A_link_through_another_link_resolves_as_the_filesystem_follows_it()
    {
        using var temp = new TempDirectory();
        var root = CanonicalPaths.Potential(temp.Path);
        Directory.CreateDirectory(Path.Combine(root, "docs"));
        Directory.CreateDirectory(Path.Combine(root, "other", "deep"));
        Directory.CreateSymbolicLink(Path.Combine(root, "docs", "in"), Path.Combine(root, "other", "deep"));
        // Folding the text would give docs/file; the filesystem goes to other/file.
        File.CreateSymbolicLink(Path.Combine(root, "docs", "escape"), "in/../file");
        Assert.Equal(Path.Combine(root, "other", "file"), CanonicalPaths.Potential(Path.Combine(root, "docs", "escape")));
        File.CreateSymbolicLink(Path.Combine(root, "loop"), "loop");
        Assert.Throws<IOException>(() => CanonicalPaths.Potential(Path.Combine(root, "loop")));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public void A_remote_root_does_not_follow_a_same_named_link_on_master(bool operations)
    {
        using var temp = new TempDirectory();
        var root = Path.Combine(temp.Path, "loop");
        Directory.CreateSymbolicLink(root, root);
        var path = Path.Combine(root, "file");
        var rule = operations
            ? new JsonObject { ["op"] = "env.read", ["path"] = new JsonObject { ["within"] = root } }
            : new JsonObject { ["match"] = new JsonObject { ["path"] = new JsonObject { ["allWithin"] = root } } };
        rule["action"] = "allow";
        var policy = ToolAuthorizationPolicy.Normalize(new JsonObject
        {
            ["version"] = 1, ["defaultAction"] = "deny", ["rules"] = new JsonArray(rule),
        });
        var request = new ToolAuthorizationRequest(
            "node", "read", null, new() { ["filePath"] = path }, [new("filePath", path, path, "remote")],
            "alpha", "alpha/main", "remote", temp.Path, temp.Path, temp.Path
        )
        {
            NodePaths = [new("remote", Path.DirectorySeparatorChar, false, new Dictionary<string, string?> { [root] = root })],
        };
        Assert.True(ToolAuthorizationEvaluation.Evaluate(policy, request).Allowed);
    }

    [Fact]
    public void Windows_answers_compare_conservatively_on_a_Linux_Main()
    {
        ToolAuthorizationEffect Decide(string action, string selector, string resolved)
        {
            const string root = @"C:\docs";
            var policy = ToolAuthorizationPolicy.Normalize(
                new JsonObject
                {
                    ["version"] = 1,
                    ["defaultAction"] = action == "allow" ? "deny" : "allow",
                    ["rules"] = new JsonArray(
                        new JsonObject
                        {
                            ["action"] = action,
                            ["match"] = new JsonObject { ["path"] = new JsonObject { [selector] = root } },
                        }
                    ),
                }
            );
            var request = new ToolAuthorizationRequest(
                "node", "write", null, new(), [new("filePath", "x", resolved, "win")],
                "alpha", "alpha/main", "win", "/w", "/w/a", "/w/a/memory"
            )
            {
                NodePaths = [new("win", '\\', true, new Dictionary<string, string?> { [root] = root })],
            };
            return ToolAuthorizationEvaluation.Evaluate(policy, request).Effect;
        }
        Assert.Equal(ToolAuthorizationEffect.Allow, Decide("allow", "allWithin", @"C:\docs\new\a"));
        Assert.Equal(ToolAuthorizationEffect.Deny, Decide("allow", "allWithin", @"C:\docs2\a"));
        // Only the case differs: maybe the same directory, so no grant and every restriction.
        Assert.Equal(ToolAuthorizationEffect.Deny, Decide("allow", "allWithin", @"C:\DOCS\a"));
        Assert.Equal(ToolAuthorizationEffect.Deny, Decide("allow", "anyNotWithin", @"C:\DOCS\a"));
        Assert.Equal(ToolAuthorizationEffect.Deny, Decide("deny", "allWithin", @"C:\DOCS\a"));
    }
}
