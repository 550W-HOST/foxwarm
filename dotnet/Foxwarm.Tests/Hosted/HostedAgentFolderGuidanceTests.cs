using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;
using Xunit.Abstractions;
using static Foxwarm.Tests.Hosted.HostedAgentFolderTests;

namespace Foxwarm.Tests.Hosted;

/// <summary>
/// Reaching a file users sent without master: the `@agent` spelling of `ctl node copy`, and where
/// a call that looked in the wrong place is pointed. File mode keeps its results.
/// </summary>
[Trait("Backend", "postgres")]
public sealed class HostedAgentFolderGuidanceTests(ITestOutputHelper output)
{
    private const string MasterHint = "Node is not available: master. This Agent's folder is `@agent`.";
    private const string Received = "$fw_agentdir/.temp/channel-files/telegram/photo.png";

    private const string ReadHint =
        "This looked on Node remote. For this Agent's folder on the server, use call_tool(\"node:@agent/read\", ...) in run_script.";

    // A fixture in one mode, over the store without master or over folders with it.
    private sealed class Mode : IAsyncDisposable
    {
        private HostedAgentStoreTests.StoreFixture? store;
        internal HostedCapabilityProfileTests.Fixture Inner = null!;
        private WebApplication? app;
        private NodeCoreClient? node;

        internal string NodeRoot => Path.Combine(Inner.Temp.Path, "node");

        internal static async Task<Mode> CreateAsync(bool master)
        {
            var mode = new Mode();
            if (master)
                mode.Inner = await HostedCapabilityProfileTests.Fixture.Create(RuntimeCapabilities.File);
            else
            {
                mode.store = await HostedAgentStoreTests.StoreFixture.Create(store: true);
                mode.Inner = mode.store.Inner;
            }
            await SeedAsync(mode.Inner, "main");
            await mode.Inner.Manager.FolderFiles.WriteAsync(
                "main", Received["$fw_agentdir/".Length..], HostedWebUiFileDeliveryTests.Png, null, default
            );
            return mode;
        }

        // A real CLI Node client, selected by the fixture's Session.
        internal async Task ConnectAsync()
        {
            var credential = Inner.Manager.Nodes.Registry.Create("remote");
            Directory.CreateDirectory(Path.Combine(NodeRoot, "agents", "main"));
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            app = builder.Build();
            app.UseWebSockets();
            app.Map("/node_ws", Inner.Manager.Nodes.HandleAsync);
            Inner.Manager.Nodes.RegisterFileStreamRoutes(app);
            await app.StartAsync();
            node = new NodeCoreClient(
                app.Urls.Single(),
                NodeRoot,
                nodeId: "remote",
                authToken: credential["authToken"]!.GetValue<string>()
            ).Start();
            await node.State(NodeConnectionState.Registered);
            await Inner.Manager.SelectNodeAsync(Inner.Owner, "remote");
        }

        internal Task<JsonObject> Call(string name, JsonObject args) => Inner.Call(name, args, Inner.Executor(Inner.Owner));

        internal Task<JsonObject> Script(string code) => Call("run_script", new() { ["code"] = code });

        public async ValueTask DisposeAsync()
        {
            if (node is not null)
                await node.DisposeAsync();
            if (app is not null)
            {
                await app.StopAsync();
                await app.DisposeAsync();
            }
            if (store is not null)
                await store.DisposeAsync();
            else
                await Inner.DisposeAsync();
        }
    }

    private static JsonObject Copy(string source, string target, JsonObject? values = null)
    {
        var args = new JsonObject { ["command"] = $"node copy {source} docs/a.md {target} docs/b.md --overwrite" };
        if (values is not null)
            args["values"] = values;
        return args;
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Node_copy_takes_the_Agent_folder_as_it_is_written_in_file_tags(bool master)
    {
        await using var mode = await Mode.CreateAsync(master);
        Assert.Null((await mode.Call("ctl", Copy("@agent", "@agent"))).FailureMessage());
        Assert.Equal("a\n", await mode.Inner.Manager.FolderFiles.ReadTextAsync("main", "docs/b.md", default));
        Assert.Null((await mode.Call("ctl", Copy("@@agent", "@@agent"))).FailureMessage());
        // A value of that name is still what @agent means.
        var bound = await mode.Call("ctl", Copy("@agent", "@@agent", new() { ["agent"] = "nowhere" }));
        Assert.Contains("nowhere", bound.FailureMessage());
        // Other arguments and commands keep the general rule.
        foreach (var command in new[] { "node copy @agent @agent @agent x", "node select @agent", "memory read @agent" })
            Assert.Contains(
                "`@agent` has no value: supply values.agent.",
                (await mode.Call("ctl", new() { ["command"] = command })).FailureMessage()
            );
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Both_spellings_are_authorized_alike(bool master)
    {
        await using var mode = await Mode.CreateAsync(master);
        var layers = new (string Name, string Rules)[]
        {
            ("open", "[]"),
            ("endpoint", """[{"id":"no-endpoint","node":{"exact":"@agent"},"action":"deny"}]"""),
            ("nomaster", """[{"id":"no-master","node":{"exact":"master"},"action":"deny"}]"""),
            ("nowrite", """[{"id":"no-write","op":"env.write","node":{"exact":"master"},"action":"deny"}]"""),
            (
                "within",
                """[{"id":"copy","match":{"tool":{"source":"builtin","name":"copy_between_nodes"},"path":{"arg":["sourcePath","targetPath"],"allWithin":"${agent.dir}/docs"}},"action":"allow"},{"id":"rest","action":"deny"}]"""
            ),
        };
        var decisions = new List<string>();
        foreach (var (name, rules) in layers)
        {
            await mode.Inner.Manager.CreateAgentAsync(name, createMainSession: false, rules: JsonNode.Parse(rules)!.AsArray());
            await SeedAsync(mode.Inner, name);
            var owner = await mode.Inner.Manager.CreateNamedAsync(name, "s", null, null);
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            var tools = mode.Inner.Executor(owner);
            foreach (var (source, target) in new[] { ("agent", "agent"), ("agent", "remote"), ("remote", "agent") })
            {
                async Task<(string Explained, string Result)> RunAsync(string prefix)
                {
                    string Name(string id) => id == "agent" ? prefix + id : id;
                    var call = Copy(Name(source), Name(target));
                    var probe = new JsonObject { ["sessionId"] = owner.Id, ["command"] = call["command"]!.DeepClone() };
                    var explained = await mode.Call("explain_tool_authorization", new() { ["probes"] = new JsonArray(probe) });
                    Assert.Null(explained.FailureMessage());
                    var text = SessionWait.Text(explained["output"]) is { } json ? JsonNode.Parse(json)! : explained;
                    var facts = text["probes"]![0]!["active"]!.ToJsonString();
                    return (facts, (await mode.Inner.Call("ctl", call, tools)).FailureMessage() ?? "OK");
                }
                var plain = await RunAsync("@");
                Assert.Equal(await RunAsync("@@"), plain);
                output.WriteLine($"{name} {source}->{target}: {plain.Result}\n  {plain.Explained}");
                decisions.Add(plain.Explained);
            }
        }
        Assert.Contains(decisions, text => text.Contains("\"decision\":\"allow\"", StringComparison.Ordinal));
        Assert.Contains(decisions, text => text.Contains("\"decision\":\"deny\"", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_Node_argument_of_master_names_the_Agent_folder_only_without_master()
    {
        await using var hosted = await Mode.CreateAsync(master: false);
        var calls = new (string Name, JsonObject Args)[]
        {
            ("ctl", new() { ["command"] = $"node copy master {Received} remote /tmp/photo.png" }),
            ("ctl", new() { ["command"] = $"node copy remote /tmp/photo.png master {Received}" }),
            ("ctl", new() { ["command"] = "node select master" }),
            ("ctl", new() { ["command"] = "node inspect master" }),
            ("ctl", new() { ["command"] = "node preview 8080 --node-id master" }),
            ("ctl", new() { ["command"] = "skill copy demo /tmp/demo --node master" }),
            ("ctl", new() { ["command"] = $"file send {Received} --node master" }),
            ("ctl", new() { ["command"] = "tool call node:master/read --args @a", ["values"] = Values(new() { ["filePath"] = Received }) }),
            ("run_script", new() { ["node"] = "master", ["filePath"] = "$fw_agentdir/x.py" }),
            ("run_script", new() { ["code"] = "return call_tool('node:master/read', {'filePath': '" + Received + "'})" }),
        };
        foreach (var (name, args) in calls)
        {
            var error = (await hosted.Call(name, args)).FailureMessage();
            Assert.True(error?.Contains(MasterHint, StringComparison.Ordinal) == true, $"{name} {args.ToJsonString()}: {error}");
        }
        var search = await hosted.Call("ctl", new() { ["command"] = "tool search --node-id master --source node" });
        Assert.Contains(MasterHint, search.ToJsonString().Replace("\\u0060", "`").Replace("\\u0027", "'"));
        // A Main-local file argument is no Node argument.
        var bootstrap = await hosted.Call("node_bootstrap_info", new() { ["filePath"] = "/tmp/token" });
        Assert.DoesNotContain("@agent", bootstrap.FailureMessage());

        await using var file = await Mode.CreateAsync(master: true);
        Assert.Null((await file.Call("ctl", new() { ["command"] = "node select master" })).FailureMessage());
        var missing = await file.Call("ctl", new() { ["command"] = "node copy master /missing-file nowhere x" });
        Assert.DoesNotContain("This Agent's folder", missing.FailureMessage());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task A_missing_Agent_folder_path_on_a_Node_points_to_the_server_only_without_master(bool master)
    {
        await using var mode = await Mode.CreateAsync(master);
        await mode.ConnectAsync();
        var direct = (await mode.Call("read", new() { ["filePath"] = Received })).FailureMessage()!;
        output.WriteLine(direct);
        Assert.Contains("ENOENT", direct);
        var scripted = (await mode.Script($"return call_tool('read', {{'filePath': '{Received}'}})")).FailureMessage()!;
        Assert.Contains("ENOENT", scripted);
        if (master)
        {
            Assert.DoesNotContain("This looked on Node", direct);
            Assert.DoesNotContain("This looked on Node", scripted);
        }
        else
        {
            Assert.EndsWith(". " + ReadHint, direct);
            Assert.Contains(ReadHint, scripted);
        }
        // Other missing paths and other tools say nothing about the folder.
        foreach (
            var (name, args) in new (string, JsonObject)[]
            {
                ("read", new() { ["filePath"] = "missing.txt" }),
                ("edit", new() { ["filePath"] = Received, ["oldText"] = "a", ["newText"] = "b" }),
            }
        )
            Assert.DoesNotContain("This looked on Node", (await mode.Call(name, args)).FailureMessage()!);
        // The Node's own file of that name is read: a read is never redirected to the server.
        var local = Path.Combine(mode.NodeRoot, "agents", "main", "docs");
        Directory.CreateDirectory(local);
        await File.WriteAllTextAsync(Path.Combine(local, "a.md"), "on the Node\n");
        Assert.Contains("on the Node", (await mode.Call("read", new() { ["filePath"] = "$fw_agentdir/docs/a.md" })).ToJsonString());
    }

    [Fact]
    public async Task A_Provider_Node_refuses_the_Agent_folder_and_points_to_the_server()
    {
        await using var mode = await Mode.CreateAsync(master: false);
        await mode.Inner.Manager.SelectNodeAsync(mode.Inner.Owner, "fixture/target");
        var expected = "Native Agent path variables are unavailable on this Node. " + ReadHint.Replace("Node remote", "Node fixture/target");
        Assert.Equal(expected, (await mode.Call("read", new() { ["filePath"] = Received })).FailureMessage());
        Assert.Contains(expected, (await mode.Script($"return call_tool('read', {{'filePath': '{Received}'}})")).FailureMessage());
        Assert.DoesNotContain("This looked on Node", (await mode.Call("read", new() { ["filePath"] = "missing.txt" })).FailureMessage()!);

        await using var file = await Mode.CreateAsync(master: true);
        await file.Inner.Manager.SelectNodeAsync(file.Inner.Owner, "fixture/target");
        Assert.DoesNotContain("This looked on Node", (await file.Call("read", new() { ["filePath"] = Received })).FailureMessage()!);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Tool_search_and_call_take_the_Agent_folder_as_their_Node(bool master)
    {
        await using var mode = await Mode.CreateAsync(master);
        async Task<string> Run(string command, string? agent = null)
        {
            var values = Values(new() { ["filePath"] = "docs/a.md" });
            if (agent is not null)
                values["agent"] = agent;
            return (await mode.Call("ctl", new() { ["command"] = command, ["values"] = values })).ToJsonString();
        }
        var read = await Run("tool call --source node --name read --node-id @agent --args @a");
        Assert.Contains("a\\n", read);
        Assert.Equal(await Run("tool call --source node --name read --node-id @@agent --args @a"), read);
        Assert.Contains("not advertised by Node", await Run("tool call --source node --name read --node-id @agent --args @a", "nowhere"));
        async Task<string> Search(string node) =>
            SessionWait.Text((await mode.Call("ctl", new() { ["command"] = $"tool search --node-id {node} --source node --limit 20" }))["output"])!;
        var found = await Search("@agent");
        Assert.Contains("--source node --name read --node-id @agent", found);
        Assert.Equal(await Search("@@agent"), found);
    }

    // A clip read back is audio for a model that hears it, from a script as from a direct read.
    [Fact]
    public async Task Received_files_carry_the_reading_hint_and_the_call_reads_each_kind()
    {
        await using var mode = await Mode.CreateAsync(master: false);
        await mode.ConnectAsync();
        foreach (var (name, mime, bytes, tag, expected) in new[]
        {
            ("photo.png", "image/png", HostedWebUiFileDeliveryTests.Png, "foxwarm-image", "image/png"),
            ("note.txt", "text/plain", "words"u8.ToArray(), "foxwarm-file", "words"),
            ("voice.wav", "audio/wav", AudioClipTests.Wav(1), "foxwarm-audio", "audio/wav"),
        })
        {
            var parts = await mode.Inner.Manager.SaveInboundChannelFileAsync("telegram", "room", bytes, name, mime, "", default);
            var descriptor = SessionWait.Text(parts[0]["channelMarkup"] ?? parts[0]["text"])!;
            output.WriteLine(descriptor);
            Assert.StartsWith("<" + tag, descriptor.Trim());
            Assert.Contains("hint=\"On the Foxwarm server", descriptor);
            var path = System.Text.RegularExpressions.Regex.Match(descriptor, "path=\"([^\"]+)\"").Groups[1].Value;
            var result = await mode.Script($"return call_tool('node:@agent/read', {{'filePath': '{path}'}})");
            var text = result.ToJsonString();
            output.WriteLine(text[..Math.Min(500, text.Length)]);
            Assert.Null(result.FailureMessage());
            Assert.Contains(expected, text);
        }
        await using var file = await Mode.CreateAsync(master: true);
        var saved = await file.Inner.Manager.SaveInboundChannelFileAsync("telegram", "room", "words"u8.ToArray(), "note.txt", "text/plain", "", default);
        Assert.DoesNotContain("hint=", SessionWait.Text(saved[0]["channelMarkup"] ?? saved[0]["text"]));
    }

    // The template's rules deny every tool they don't name; its memory tells the assistant to read
    // received files from a script.
    [Fact]
    public async Task The_channel_assistant_template_reads_a_received_file_as_its_memory_says()
    {
        await using var mode = await Mode.CreateAsync(master: false);
        await mode.Inner.Manager.CreateAgentAsync(
            "assistant", createMainSession: false, rules: JsonNode.Parse(Template("channel-assistant"))!.AsArray()
        );
        await SeedAsync(mode.Inner, "assistant");
        var owner = await mode.Inner.Manager.CreateNamedAsync("assistant", "s", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        async Task<JsonObject> Read(string path) =>
            await mode.Inner.Call(
                "run_script",
                new() { ["code"] = $"return call_tool(\"node:@agent/read\", {{\"filePath\": \"{path}\"}})" },
                mode.Inner.Executor(owner)
            );
        var received = await Read("$fw_agentdir/.temp/channel-files/in.txt");
        Assert.Null(received.FailureMessage());
        Assert.Contains("in\\n", received.ToJsonString());
        Assert.NotNull((await Read("$fw_agentdir/docs/a.md")).FailureMessage());
    }

    // Without master, a new Node's token goes to a connected Node; only a file on the server is refused.
    [Fact]
    public async Task A_new_Nodes_token_is_written_to_a_connected_Node()
    {
        await using var mode = await Mode.CreateAsync(master: false);
        await mode.ConnectAsync();
        var registry = mode.Inner.Manager.Nodes.Registry;
        async Task<JsonObject> Token(string id, string options, SessionToolExecutor? tools = null) =>
            await mode.Inner.Call("ctl", new() { ["command"] = $"node token {id} {options}" }, tools ?? mode.Inner.Executor(mode.Inner.Owner));
        var path = Path.Combine(mode.NodeRoot, "new.token");

        var created = await Token("fresh", $"--destination-node remote --file-path {path}");
        Assert.Null(created.FailureMessage());
        var credential = (await File.ReadAllTextAsync(path)).Trim();
        Assert.NotEmpty(credential);
        Assert.DoesNotContain(credential, created.ToJsonString());
        Assert.True(registry.Forest().Contains("fresh"));
        if (!OperatingSystem.IsWindows())
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite, File.GetUnixFileMode(path));

        // An existing file stays, and its Node ID is not reserved.
        Assert.Contains("already exists", (await Token("second", $"--destination-node remote --file-path {path}")).FailureMessage());
        Assert.Equal(credential, (await File.ReadAllTextAsync(path)).Trim());
        // Both permissions are still needed: creating the credential and writing on that Node.
        foreach (var (name, rule) in new[]
        {
            ("nowrite", """[{"id":"no-write","match":{"tool":{"source":"node","name":"write"}},"action":"deny"}]"""),
            ("nocreate", """[{"id":"no-create","match":{"tool":{"source":"builtin","name":"node_create_auth_token"}},"action":"deny"}]"""),
        })
        {
            await mode.Inner.Manager.CreateAgentAsync(name, createMainSession: false, rules: JsonNode.Parse(rule)!.AsArray());
            var owner = await mode.Inner.Manager.CreateNamedAsync(name, "s", null, null);
            owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            var denied = await Token("denied", $"--destination-node remote --file-path {path}.{name}", mode.Inner.Executor(owner));
            Assert.NotNull(denied.FailureMessage());
            output.WriteLine(denied.ToJsonString());
            Assert.False(File.Exists($"{path}.{name}"));
        }
        // The rules node-setup gives a team's coordinator: new Nodes under its root only.
        await mode.Inner.Manager.CreateAgentAsync("lead", createMainSession: false, rules: JsonNode.Parse("""
            [
              {"tool":{"source":"builtin","name":"node_create_auth_token"},"node":"remote","args":{"destinationNode":"remote"},"action":"allow"},
              {"tool":{"source":"node","name":"write"},"node":{"exact":"remote"},"action":"allow"},
              {"tool":{"source":"builtin","name":"node_remove"},"node":{"exact":"remote"},"action":"deny"},
              {"tool":{"source":"builtin","name":"node_remove"},"node":"remote","action":"allow"},
              {"action":"deny"}
            ]
            """)!.AsArray());
        var lead = await mode.Inner.Manager.CreateNamedAsync("lead", "s", null, null);
        lead.Registry.TriggerOverride = _ => Task.CompletedTask;
        var leading = mode.Inner.Executor(lead);
        Assert.Null((await Token("job", $"--parent-node remote --destination-node remote --file-path {path}.job", leading)).FailureMessage());
        Assert.True(File.Exists(path + ".job"));
        Assert.NotNull((await Token("denied", $"--destination-node remote --file-path {path}.root", leading)).FailureMessage());
        Assert.NotNull((await mode.Inner.Call("ctl", new() { ["command"] = "node remove remote --cascade" }, leading)).FailureMessage());
        Assert.Null((await mode.Inner.Call("ctl", new() { ["command"] = "node remove job" }, leading)).FailureMessage());
        Assert.False(registry.Forest().Contains("job"));
        // A script that searches for these commands reads what their help says here.
        foreach (var (commandPath, name) in new[] { ("node token", "node_create_auth_token"), ("node bootstrap-info", "node_bootstrap_info") })
        {
            var command = CtlRegistry.ForTarget("builtin", name).Single();
            var found = await mode.Call("run_script", new() { ["code"] = $"return call_tool('ctl', {{'command': 'tool search \"{commandPath}\" --schema'}})" });
            var row = found["result"]!["tools"]!.AsArray().Single(item => item!["name"]!.GetValue<string>() == name)!;
            Assert.StartsWith(command.WithoutMaster!.Summary!, row["description"]!.GetValue<string>());
            Assert.Equal(command.WithoutMaster.Parameters["filePath"], row["inputSchema"]!["properties"]!["filePath"]!["description"]!.GetValue<string>());
        }
        // A Provider Node can't keep the file private.
        Assert.Contains("connected resident Node", (await Token("third", $"--destination-node fixture/target --file-path {path}.b")).FailureMessage());

        var server = Path.Combine(mode.Inner.Temp.Path, "server.token");
        foreach (var command in new[]
        {
            $"node token third --file-path {server}", $"node token third --destination-node master --file-path {server}", $"node bootstrap-info --file-path {server}",
        })
        {
            var refused = (await mode.Call("ctl", new() { ["command"] = command })).FailureMessage();
            Assert.StartsWith("Node is not available: master. ", refused);
            Assert.Contains("ctl node token <new-node-id> --destination-node", refused);
        }
        Assert.False(File.Exists(server));
        foreach (var id in new[] { "second", "third", "denied" })
            Assert.False(registry.Forest().Contains(id));
    }

    // What the prompt says about a received image, with a Node selected.
    [Fact]
    public async Task The_prompts_calls_read_and_copy_a_received_image_while_a_Node_is_selected()
    {
        await using var mode = await Mode.CreateAsync(master: false);
        await mode.ConnectAsync();
        var read = $"return call_tool(\"node:@agent/read\", {{\"filePath\": \"{Received}\"}})";
        var image = await mode.Script(read);
        output.WriteLine(image.ToJsonString());
        Assert.Null(image.FailureMessage());
        Assert.Contains("image/png", image.ToJsonString());
        // Another Session of this Agent, with no Node of its own, uses the same path and call.
        var other = await mode.Inner.Manager.CreateNamedAsync("main", "other", null, null);
        other.Registry.TriggerOverride = _ => Task.CompletedTask;
        var handed = await mode.Inner.Call("run_script", new() { ["code"] = read }, mode.Inner.Executor(other));
        Assert.Null(handed.FailureMessage());
        Assert.Contains("image/png", handed.ToJsonString());
        var target = Path.Combine(mode.NodeRoot, "photo.png");
        Assert.Null((await mode.Call("ctl", new() { ["command"] = $"node copy @agent {Received} remote {target}" })).FailureMessage());
        Assert.Equal(HostedWebUiFileDeliveryTests.Png, await File.ReadAllBytesAsync(target));
    }
}
