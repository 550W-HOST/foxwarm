using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.CliNode;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;
using Xunit;

namespace Foxwarm.Tests;

public sealed class ConnectedNodeWriteContentRefTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    private static string Reference(string message) =>
        Regex.Match(message, "contentRef: \"(write_[a-f0-9]+)\"").Groups[1].Value;

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal WebApplication App = null!;
        internal ClientWebSocket Socket = null!;
        internal JsonObject Credential = null!;
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string Work => Path.Combine(Temp.Path, "work");

        internal static async Task<Fixture> Start()
        {
            var fixture = new Fixture();
            fixture.Manager = new(
                fixture.Data,
                fixture.Work,
                Options,
                HostModels.ForTest(Options)
            );
            await fixture.Manager.LoadMainHostAsync();
            fixture.Owner = await fixture.Manager.CreateNamedAsync(
                "main",
                "contentref-owner",
                null,
                null
            );
            fixture.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            fixture.Credential = fixture.Manager.Nodes.Registry.Create("remote");
            await fixture.Connect();
            await fixture.Manager.SelectNodeAsync(fixture.Owner, "remote");
            return fixture;
        }

        private async Task Connect()
        {
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            App = builder.Build();
            App.UseWebSockets();
            App.Map("/node_ws", Manager.Nodes.HandleAsync);
            await App.StartAsync();
            Socket = new();
            await Socket.ConnectAsync(
                new Uri(
                    App.Urls.Single().Replace("http", "ws")
                        + "/node_ws?id=remote&auth="
                        + Credential["authToken"]!.GetValue<string>()
                ),
                default
            );
            await Send(
                new JsonObject
                {
                    ["type"] = "node_register",
                    ["nodeType"] = "protocol-peer",
                    ["capabilities"] = new JsonObject
                    {
                        ["tools"] = new JsonArray(
                            new JsonObject { ["name"] = "write" },
                            new JsonObject { ["name"] = "read" }
                        ),
                        ["features"] = new JsonObject(),
                    },
                    ["nodeProtocol"] = new JsonObject { ["min"] = 1, ["max"] = 3 },
                }
            );
            var registered = await Read();
            Assert.Equal("registered", registered["type"]!.GetValue<string>());
        }

        internal Task<JsonNode?> Write(
            JsonObject args,
            bool programmatic = false,
            string? sessionId = null,
            string? agent = null,
            CancellationToken token = default
        ) =>
            Manager.Nodes.ExecuteAsync(
                "remote",
                "write",
                args,
                sessionId ?? Owner.Id,
                agent ?? Owner.Agent,
                "remote",
                null,
                programmatic,
                token,
                Owner
            );

        internal async Task Send(JsonObject message) =>
            await Socket.SendAsync(
                Encoding.UTF8.GetBytes(message.ToJsonString()),
                WebSocketMessageType.Text,
                true,
                default
            );

        internal async Task<JsonObject> Read()
        {
            using var limit = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            using var frame = new MemoryStream();
            var buffer = new byte[65536];
            ValueWebSocketReceiveResult read;
            do
            {
                read = await Socket.ReceiveAsync(buffer.AsMemory(), limit.Token);
                Assert.Equal(WebSocketMessageType.Text, read.MessageType);
                frame.Write(buffer, 0, read.Count);
            } while (!read.EndOfMessage);
            return JsonNode.Parse(frame.ToArray())!.AsObject();
        }

        internal async Task<JsonObject> NextWrite()
        {
            while (true)
            {
                var message = await Read();
                if (
                    message["type"]?.GetValue<string>() == "tool_call"
                    && message["tool"]?.GetValue<string>() == "write"
                )
                    return message;
            }
        }

        internal async Task<(JsonObject Request, InvalidOperationException Error)> FailWrite(
            JsonObject args,
            string detail,
            bool programmatic = false
        )
        {
            var pending = Write(args, programmatic);
            var request = await NextWrite();
            await Send(
                new JsonObject
                {
                    ["type"] = "tool_call_error",
                    ["callId"] = request["callId"]!.DeepClone(),
                    ["error"] = new JsonObject { ["message"] = detail },
                }
            );
            var error = await Assert.ThrowsAnyAsync<InvalidOperationException>(() => pending);
            return (request, error);
        }

        internal async Task<(JsonObject Request, JsonNode? Result)> SucceedWrite(
            JsonObject args,
            bool programmatic = false
        )
        {
            var pending = Write(args, programmatic);
            var request = await NextWrite();
            await Send(
                new JsonObject
                {
                    ["type"] = "tool_call_response",
                    ["callId"] = request["callId"]!.DeepClone(),
                    ["result"] = new JsonObject { ["output"] = "File written successfully" },
                }
            );
            return (request, await pending);
        }

        internal async Task<Exception> RejectedWrite(
            JsonObject args,
            bool programmatic = false,
            string? sessionId = null,
            string? agent = null
        )
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            return await Assert.ThrowsAnyAsync<Exception>(() =>
                Write(args, programmatic, sessionId, agent, timeout.Token)
            );
        }

        public async ValueTask DisposeAsync()
        {
            Socket?.Abort();
            Socket?.Dispose();
            if (App is not null)
            {
                await App.StopAsync();
                await App.DisposeAsync();
            }
            if (Manager is not null)
            {
                await Manager.ShutdownAsync();
                await Manager.DisposeAsync();
            }
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Existing_file_failure_returns_executable_contentRef_hint_and_old_node_retry_receives_content()
    {
        await using var fixture = await Fixture.Start();
        const string detail =
            "File already exists: notes/a.txt. Use overwrite=true to overwrite, or use edit tool to modify existing file.";
        var (request, error) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "notes/a.txt", ["content"] = "hello world" },
            detail
        );
        var args = request["args"]!.AsObject();
        Assert.Equal("notes/a.txt", args["filePath"]!.GetValue<string>());
        Assert.Equal("hello world", args["content"]!.GetValue<string>());
        Assert.False(args.ContainsKey("contentRef"));
        Assert.Contains("Node tool failed: " + detail, error.Message);
        Assert.Contains("The attempted content is cached.", error.Message);
        Assert.Contains("another permitted path in this session and agent", error.Message);
        Assert.Contains("overwrite: true", error.Message);
        var reference = Reference(error.Message);
        Assert.NotEmpty(reference);

        var (retryRequest, result) = await fixture.SucceedWrite(
            new JsonObject
            {
                ["filePath"] = "notes/a.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            }
        );
        var retryArgs = retryRequest["args"]!.AsObject();
        Assert.Equal("notes/a.txt", retryArgs["filePath"]!.GetValue<string>());
        Assert.Equal("hello world", retryArgs["content"]!.GetValue<string>());
        Assert.True(retryArgs["overwrite"]!.GetValue<bool>());
        Assert.False(retryArgs.ContainsKey("contentRef"));
        Assert.False(retryArgs.ContainsKey("createDirs"));
        Assert.Equal("File written successfully", result!["output"]!.GetValue<string>());

        var expired = await fixture.RejectedWrite(
            new JsonObject
            {
                ["filePath"] = "notes/a.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            }
        );
        Assert.Contains("not found or expired", expired.Message);
    }

    [Fact]
    public async Task Failed_write_and_contentRef_retry_each_acquire_one_resident_call_slot()
    {
        await using var fixture = await Fixture.Start();
        var slots = new Foxwarm.Limits.AdmissionSlots(1);
        var admissions = 0;
        fixture.Manager.Nodes.AdmitCall = token =>
        {
            admissions++;
            return slots.EnterAsync(token);
        };

        var (_, error) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "file.txt", ["content"] = "new" },
            "File already exists: file.txt."
        );
        Assert.Equal(1, admissions);
        Assert.Equal(0, slots.InUse);

        var (request, _) = await fixture.SucceedWrite(
            new JsonObject
            {
                ["filePath"] = "file.txt",
                ["contentRef"] = Reference(error.Message),
                ["overwrite"] = true,
            }
        );
        Assert.Equal("new", request["args"]!["content"]!.GetValue<string>());
        Assert.Equal(2, admissions);
        Assert.Equal(0, slots.InUse);
    }

    [Fact]
    public async Task Missing_parent_failure_hints_createDirs_and_retry_forwards_createDirs()
    {
        await using var fixture = await Fixture.Start();
        var (request, error) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "new/dir/a.txt", ["content"] = "payload" },
            "Parent directory does not exist: /remote/new/dir. write does not create parent directories by default. Retry with createDirs=true to create missing parent directories."
        );
        Assert.False(request["args"]!.AsObject().ContainsKey("contentRef"));
        Assert.Contains("The attempted content is cached.", error.Message);
        Assert.Contains("overwrite: true, createDirs: true", error.Message);
        var reference = Reference(error.Message);
        Assert.NotEmpty(reference);

        var (retryRequest, _) = await fixture.SucceedWrite(
            new JsonObject
            {
                ["filePath"] = "new/dir/a.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
                ["createDirs"] = true,
            }
        );
        var retryArgs = retryRequest["args"]!.AsObject();
        Assert.Equal("payload", retryArgs["content"]!.GetValue<string>());
        Assert.True(retryArgs["overwrite"]!.GetValue<bool>());
        Assert.True(retryArgs["createDirs"]!.GetValue<bool>());
        Assert.False(retryArgs.ContainsKey("contentRef"));
    }

    [Fact]
    public async Task ContentRef_targets_another_path_and_another_authorized_target_in_the_same_session()
    {
        await using var fixture = await Fixture.Start();
        var (_, firstError) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "first.txt", ["content"] = "shared payload" },
            "File already exists: first.txt. Use overwrite=true to overwrite, or use edit tool to modify existing file."
        );
        var reference = Reference(firstError.Message);
        Assert.NotEmpty(reference);

        var (otherPath, _) = await fixture.SucceedWrite(
            new JsonObject
            {
                ["filePath"] = "second.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            }
        );
        var otherArgs = otherPath["args"]!.AsObject();
        Assert.Equal("second.txt", otherArgs["filePath"]!.GetValue<string>());
        Assert.Equal("shared payload", otherArgs["content"]!.GetValue<string>());

        var (_, secondError) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "third.txt", ["content"] = "master payload" },
            "File already exists: third.txt. Use overwrite=true to overwrite, or use edit tool to modify existing file."
        );
        var secondRef = Reference(secondError.Message);
        Assert.NotEmpty(secondRef);
        var master = fixture.Manager.IdentityWorkspace(fixture.Owner);
        var localResult = await master.ExecuteAsync(
            new JsonObject
            {
                ["name"] = "write",
                ["args"] = new JsonObject
                {
                    ["filePath"] = "copied-from-node.txt",
                    ["contentRef"] = secondRef,
                    ["overwrite"] = true,
                },
            },
            default
        );
        Assert.Equal("written", localResult["output"]!.GetValue<string>());
        Assert.Equal(
            "master payload",
            await File.ReadAllTextAsync(
                Path.Combine(
                    fixture.Manager.AgentDirectory(fixture.Owner.Agent),
                    "copied-from-node.txt"
                )
            )
        );
    }

    [Fact]
    public async Task ContentRef_is_rejected_for_a_different_session_or_agent_and_survives_the_rejection()
    {
        await using var fixture = await Fixture.Start();
        var (_, error) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "a.txt", ["content"] = "scoped" },
            "File already exists: a.txt. Use overwrite=true to overwrite, or use edit tool to modify existing file."
        );
        var reference = Reference(error.Message);
        Assert.NotEmpty(reference);

        var wrongSession = await fixture.RejectedWrite(
            new JsonObject
            {
                ["filePath"] = "a.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            },
            sessionId: fixture.Owner.Id + "-other"
        );
        Assert.Contains("not available in this session/agent", wrongSession.Message);

        var wrongAgent = await fixture.RejectedWrite(
            new JsonObject
            {
                ["filePath"] = "a.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            },
            agent: fixture.Owner.Agent + "-other"
        );
        Assert.Contains("not available in this session/agent", wrongAgent.Message);

        var (retry, _) = await fixture.SucceedWrite(
            new JsonObject
            {
                ["filePath"] = "a.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            }
        );
        Assert.Equal("scoped", retry["args"]!["content"]!.GetValue<string>());
    }

    [Fact]
    public async Task Content_too_large_to_cache_returns_uncached_retry_hint()
    {
        await using var fixture = await Fixture.Start();
        var content = new string('x', 2 * 1024 * 1024 + 1);
        var (_, error) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "large.txt", ["content"] = content },
            "File already exists: large.txt. Use overwrite=true to overwrite, or use edit tool to modify existing file."
        );
        Assert.Contains("too large to cache for contentRef retry", error.Message);
        Assert.Contains("overwrite=true.", error.Message);
        Assert.DoesNotContain("The attempted content is cached.", error.Message);
        Assert.Empty(Reference(error.Message));
    }

    [Fact]
    public async Task Invalid_contentRef_calls_are_rejected_without_dispatch()
    {
        await using var fixture = await Fixture.Start();
        var (_, error) = await fixture.FailWrite(
            new JsonObject { ["filePath"] = "a.txt", ["content"] = "cached" },
            "File already exists: a.txt. Use overwrite=true to overwrite, or use edit tool to modify existing file."
        );
        var reference = Reference(error.Message);
        Assert.NotEmpty(reference);

        var both = await fixture.RejectedWrite(
            new JsonObject
            {
                ["filePath"] = "a.txt",
                ["content"] = "new",
                ["contentRef"] = reference,
                ["overwrite"] = true,
            }
        );
        Assert.Contains("either content or contentRef", both.Message);

        var noOverwrite = await fixture.RejectedWrite(
            new JsonObject { ["filePath"] = "a.txt", ["contentRef"] = reference }
        );
        Assert.Contains("requires overwrite=true", noOverwrite.Message);

        var extra = await fixture.RejectedWrite(
            new JsonObject
            {
                ["filePath"] = "a.txt",
                ["contentRef"] = reference,
                ["overwrite"] = true,
                ["unexpected"] = true,
            }
        );
        Assert.Contains("Unsupported file tool argument", extra.Message);
    }

    [Fact]
    public async Task ToolScript_write_failure_exposes_contentRef_and_retry_writes_on_connected_node()
    {
        await using var fixture = await Fixture.Start();
        await using var mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, fixture.Data);
        var definitions = WorkspaceTools.Definitions();
        foreach (var definition in ToolScriptToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(
            definitions,
            mcp,
            _ => fixture.Manager.AgentDirectory(fixture.Owner.Agent),
            fixture.Manager.Nodes,
            fixture.Manager.NodeProviders
        );
        var tools = new SessionToolExecutor(
            fixture.Manager.IdentityWorkspace(fixture.Owner),
            fixture.Owner,
            fixture.Manager,
            registry
        );
        tools.BeginTurn();

        var first = tools.ExecuteAsync(
            new JsonObject
            {
                ["id"] = "script-1",
                ["name"] = "run_script",
                ["args"] = new JsonObject
                {
                    ["code"] =
                        "try:\n    call_tool('write', {'filePath': 'script.txt', 'content': 'script payload'})\n    return 'unexpected'\nexcept RuntimeError as e:\n    return str(e)\n",
                },
            },
            default
        );
        var request = await fixture.NextWrite();
        Assert.Equal(
            "script payload",
            request["args"]!["content"]!.GetValue<string>()
        );
        await fixture.Send(
            new JsonObject
            {
                ["type"] = "tool_call_error",
                ["callId"] = request["callId"]!.DeepClone(),
                ["error"] = new JsonObject
                {
                    ["message"] =
                        "File already exists: script.txt. Use overwrite=true to overwrite, or use edit tool to modify existing file.",
                },
            }
        );
        var scriptResult = (await first)!.AsObject();
        Assert.Equal("completed", scriptResult["status"]!.GetValue<string>());
        var message = scriptResult["result"]!.GetValue<string>();
        Assert.Contains("The attempted content is cached.", message);
        var reference = Reference(message);
        Assert.NotEmpty(reference);

        var second = tools.ExecuteAsync(
            new JsonObject
            {
                ["id"] = "script-2",
                ["name"] = "run_script",
                ["args"] = new JsonObject
                {
                    ["code"] =
                        "return call_tool('write', {'filePath': 'script.txt', 'contentRef': '"
                        + reference
                        + "', 'overwrite': True})\n",
                },
            },
            default
        );
        var retry = await fixture.NextWrite();
        var retryArgs = retry["args"]!.AsObject();
        Assert.Equal("script payload", retryArgs["content"]!.GetValue<string>());
        Assert.True(retryArgs["overwrite"]!.GetValue<bool>());
        Assert.False(retryArgs.ContainsKey("contentRef"));
        await fixture.Send(
            new JsonObject
            {
                ["type"] = "tool_call_response",
                ["callId"] = retry["callId"]!.DeepClone(),
                ["result"] = new JsonObject { ["output"] = "File written successfully" },
            }
        );
        var secondResult = (await second)!.AsObject();
        Assert.Equal("completed", secondResult["status"]!.GetValue<string>());
    }

    private sealed class NodeCoreFixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal WebApplication App = null!;
        internal NodeCoreClient Client = null!;
        internal JsonObject Credential = null!;
        internal string NodeRoot => Path.Combine(Temp.Path, "node");
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string Work => Path.Combine(Temp.Path, "work");

        internal static async Task<NodeCoreFixture> Start()
        {
            var fixture = new NodeCoreFixture();
            fixture.Manager = new(
                fixture.Data,
                fixture.Work,
                Options,
                HostModels.ForTest(Options)
            );
            await fixture.Manager.LoadAsync();
            fixture.Owner = await fixture.Manager.CreateNamedAsync(
                "main",
                "nodecore-owner",
                null,
                null
            );
            fixture.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            fixture.Credential = fixture.Manager.Nodes.Registry.Create("remote");
            Directory.CreateDirectory(Path.Combine(fixture.NodeRoot, "agents", "main"));
            var builder = WebApplication.CreateBuilder();
            builder.Logging.ClearProviders();
            builder.WebHost.UseUrls("http://127.0.0.1:0");
            fixture.App = builder.Build();
            fixture.App.UseWebSockets();
            fixture.App.Map("/node_ws", fixture.Manager.Nodes.HandleAsync);
            await fixture.App.StartAsync();
            fixture.Client = new NodeCoreClient(
                fixture.App.Urls.Single(),
                fixture.NodeRoot,
                options =>
                    options with
                    {
                        LocalTrigger = false,
                        ReconnectDelay = _ => TimeSpan.FromMilliseconds(50),
                    },
                paths: new NodePaths(
                    fixture.NodeRoot,
                    Path.Combine(fixture.NodeRoot, "agents")
                ),
                nodeId: "remote",
                authToken: fixture.Credential["authToken"]!.GetValue<string>()
            ).Start();
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while (!fixture.Manager.Nodes.Online("remote"))
                await Task.Delay(25, deadline.Token);
            return fixture;
        }

        internal Task<JsonNode?> Write(JsonObject args) =>
            Manager.Nodes.ExecuteAsync(
                "remote",
                "write",
                args,
                Owner.Id,
                Owner.Agent,
                "remote",
                null,
                false,
                default,
                Owner
            );

        internal string AgentFile(string relative) =>
            Path.Combine(NodeRoot, "agents", "main", relative);

        public async ValueTask DisposeAsync()
        {
            if (Client is not null)
                await Client.DisposeAsync();
            if (App is not null)
            {
                await App.StopAsync();
                await App.DisposeAsync();
            }
            if (Manager is not null)
                await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Real_cli_node_write_failures_cache_content_and_accept_retry_without_node_upgrade()
    {
        await using var fixture = await NodeCoreFixture.Start();
        await File.WriteAllTextAsync(fixture.AgentFile("existing.txt"), "old");
        var existing = await Assert.ThrowsAnyAsync<InvalidOperationException>(() =>
            fixture.Write(
                new JsonObject
                {
                    ["filePath"] = "existing.txt",
                    ["content"] = "new payload",
                }
            )
        );
        Assert.Contains("File already exists: existing.txt", existing.Message);
        Assert.Contains("The attempted content is cached.", existing.Message);
        var existingRef = Reference(existing.Message);
        Assert.NotEmpty(existingRef);
        await fixture.Write(
            new JsonObject
            {
                ["filePath"] = "existing.txt",
                ["contentRef"] = existingRef,
                ["overwrite"] = true,
            }
        );
        Assert.Equal("new payload", await File.ReadAllTextAsync(fixture.AgentFile("existing.txt")));

        var missingParent = await Assert.ThrowsAnyAsync<InvalidOperationException>(() =>
            fixture.Write(
                new JsonObject
                {
                    ["filePath"] = "nested/dir/new.txt",
                    ["content"] = "nested payload",
                }
            )
        );
        Assert.Contains("Parent directory does not exist:", missingParent.Message);
        Assert.Contains("overwrite: true, createDirs: true", missingParent.Message);
        var nestedRef = Reference(missingParent.Message);
        Assert.NotEmpty(nestedRef);
        await fixture.Write(
            new JsonObject
            {
                ["filePath"] = "nested/dir/new.txt",
                ["contentRef"] = nestedRef,
                ["overwrite"] = true,
                ["createDirs"] = true,
            }
        );
        Assert.Equal(
            "nested payload",
            await File.ReadAllTextAsync(fixture.AgentFile("nested/dir/new.txt"))
        );
    }
}
