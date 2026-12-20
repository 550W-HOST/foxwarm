using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

// The task tool's currentSessionTurnAction ends the caller's turn the way send_to_session's does.
public sealed class TaskTurnActionTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    // The first request answers with the given calls; any later request ends with text.
    private sealed class ScriptedChat(params JsonObject[] calls) : IChatService
    {
        private int requests;
        public int Requests => Volatile.Read(ref requests);

        public Task<ChatResult> ChatAsync(
            string id,
            IReadOnlyList<JsonObject> history,
            CancellationToken token
        )
        {
            var parts =
                Interlocked.Increment(ref requests) == 1
                    ? new JsonArray(
                        calls
                            .Select(call =>
                                (JsonNode)new JsonObject { ["functionCall"] = call.DeepClone() }
                            )
                            .ToArray()
                    )
                    : new JsonArray(new JsonObject { ["text"] = "done" });
            return Task.FromResult(
                new ChatResult(new JsonObject { ["role"] = "model", ["parts"] = parts })
            );
        }
    }

    private sealed class Fixture : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        private SessionManager manager = null!;
        private Foxwarm.McpClient mcp = null!;
        private string work = null!;
        public SessionOwner Owner { get; private set; } = null!;
        public string TaskId { get; private set; } = null!;

        public static async Task<Fixture> CreateAsync()
        {
            var fixture = new Fixture();
            var data = Path.Combine(fixture.temp.Path, "data");
            fixture.work = Path.Combine(fixture.temp.Path, "work");
            Directory.CreateDirectory(fixture.work);
            fixture.manager = new SessionManager(
                data,
                fixture.work,
                Options,
                HostModels.ForTest(Options)
            );
            await fixture.manager.LoadAsync();
            fixture.Owner = await fixture.manager.CreateNamedAsync("main", "worker", null, null);
            fixture.mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, data);
            var created = await fixture.manager.Tasks.ExecuteForToolAsync(
                fixture.Owner,
                new JsonObject
                {
                    ["action"] = "create",
                    ["title"] = "Assigned work",
                    ["ownerSessionId"] = fixture.Owner.Id,
                }
            );
            fixture.TaskId = SessionWait.Text(created["task"]!["id"])!;
            return fixture;
        }

        public async Task<ScriptedChat> RunTurnAsync(params JsonObject[] calls)
        {
            var definitions = WorkspaceTools.Definitions();
            foreach (var definition in ToolScriptToolDefinitions.Definitions())
                definitions.Add(definition?.DeepClone());
            foreach (var definition in AgentToolDefinitions.Definitions())
                if (SessionWait.Text(definition["name"]) == "task")
                    definitions.Add(definition.DeepClone());
            var registry = SessionToolExecutor.CreateRegistry(definitions, mcp, _ => work);
            var tools = new SessionToolExecutor(new WorkspaceTools(work), Owner, manager, registry);
            var chat = new ScriptedChat(calls);
            var host = new LocalSessionTurnHost(Owner.Entry, Owner.Registry.Store, chat, tools);
            Assert.True(await host.TryClaimBusyAsync());
            await host.ChatAsync("go");
            return chat;
        }

        public async Task<string?> StatusAsync() =>
            SessionWait.Text(
                (
                    await manager.Tasks.ExecuteForToolAsync(
                        Owner,
                        new JsonObject { ["action"] = "get", ["taskId"] = TaskId }
                    )
                )["task"]?["status"]
            );

        public JsonObject[] ToolResponses() =>
            Owner
                .History()
                .Where(row => SessionWait.Text(row["role"]) == "tool")
                .SelectMany(row => row["parts"]!.AsArray())
                .Select(part => part!["functionResponse"]!["response"]!.AsObject())
                .ToArray();

        public async ValueTask DisposeAsync()
        {
            await mcp.DisposeAsync();
            await manager.DisposeAsync();
            temp.Dispose();
        }
    }

    private static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["id"] = id,
            ["name"] = name,
            ["args"] = args,
        };

    private static JsonObject Complete(string taskId, string? turnAction)
    {
        var args = new JsonObject
        {
            ["action"] = "complete",
            ["taskId"] = taskId,
            ["result"] = "Delivered.",
        };
        if (turnAction is not null)
            args["currentSessionTurnAction"] = turnAction;
        return Call("complete", "task", args);
    }

    [Fact]
    public async Task End_turn_with_complete_ends_the_turn_without_another_model_request()
    {
        await using var f = await Fixture.CreateAsync();
        var chat = await f.RunTurnAsync(Complete(f.TaskId, "end_turn"));

        Assert.Equal(1, chat.Requests);
        Assert.Equal("completed", await f.StatusAsync());
        var history = f.Owner.History();
        Assert.Equal("tool", SessionWait.Text(history[^1]["role"]));
        // A turn ended deliberately is not offered for Continue.
        Assert.False(SessionContinuation.IsIncomplete(history));
        Assert.Null(f.Owner.WaitSnapshot());
    }

    [Theory]
    [InlineData(null)]
    [InlineData("continue")]
    public async Task Default_and_continue_keep_the_turn_running(string? turnAction)
    {
        await using var f = await Fixture.CreateAsync();
        var chat = await f.RunTurnAsync(Complete(f.TaskId, turnAction));

        Assert.Equal(2, chat.Requests);
        Assert.Equal("completed", await f.StatusAsync());
        Assert.Equal("model", SessionWait.Text(f.Owner.History()[^1]["role"]));
    }

    [Fact]
    public async Task A_sibling_error_keeps_the_Session_running_and_the_completion_committed()
    {
        await using var f = await Fixture.CreateAsync();
        var chat = await f.RunTurnAsync(
            Complete(f.TaskId, "end_turn"),
            Call("missing", "read", new JsonObject { ["filePath"] = "missing.txt" })
        );

        Assert.Equal(2, chat.Requests);
        Assert.Equal("completed", await f.StatusAsync());
        Assert.Contains(f.ToolResponses(), response => response["error"] is not null);
    }

    [Theory]
    [InlineData("list")]
    [InlineData("get")]
    [InlineData("update")]
    public async Task End_turn_works_with_other_actions(string action)
    {
        await using var f = await Fixture.CreateAsync();
        var args = new JsonObject
        {
            ["action"] = action,
            ["currentSessionTurnAction"] = "end_turn",
        };
        if (action != "list")
            args["taskId"] = f.TaskId;
        if (action == "update")
            args["note"] = "Halfway.";
        var chat = await f.RunTurnAsync(Call("task", "task", args));

        Assert.Equal(1, chat.Requests);
        Assert.DoesNotContain(f.ToolResponses(), response => response["error"] is not null);
        Assert.Equal("active", await f.StatusAsync());
    }

    [Fact]
    public async Task Wait_is_rejected_and_the_turn_continues()
    {
        await using var f = await Fixture.CreateAsync();
        var chat = await f.RunTurnAsync(Complete(f.TaskId, "wait"));

        Assert.Equal(2, chat.Requests);
        Assert.Contains(f.ToolResponses(), response => response["error"] is not null);
        // The rejected call didn't reach the Task store.
        Assert.Equal("active", await f.StatusAsync());
    }

    [Fact]
    public async Task A_nested_call_in_an_attended_script_ends_the_callers_turn()
    {
        await using var f = await Fixture.CreateAsync();
        var chat = await f.RunTurnAsync(
            Call(
                "script",
                "run_script",
                new JsonObject
                {
                    ["code"] =
                        "call_tool('task', {'action': 'complete', 'taskId': args['taskId'], 'result': 'Delivered.', 'currentSessionTurnAction': 'end_turn'})\nreturn 'ok'\n",
                    ["args"] = new JsonObject { ["taskId"] = f.TaskId },
                }
            )
        );

        Assert.Equal(1, chat.Requests);
        Assert.Equal("completed", await f.StatusAsync());
    }

    // One model batch and its tool row, as committed history.
    private static List<JsonObject> Batch(params (JsonObject Call, JsonObject Response)[] pairs) =>
        [
            new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(new JsonObject { ["text"] = "go" }),
            },
            new JsonObject
            {
                ["role"] = "model",
                ["parts"] = new JsonArray(
                    pairs
                        .Select(pair =>
                            (JsonNode)new JsonObject { ["functionCall"] = pair.Call.DeepClone() }
                        )
                        .ToArray()
                ),
            },
            new JsonObject
            {
                ["role"] = "tool",
                ["parts"] = new JsonArray(
                    pairs
                        .Select(pair =>
                            (JsonNode)
                                new JsonObject
                                {
                                    ["functionResponse"] = new JsonObject
                                    {
                                        ["tool_use_id"] = pair.Call["id"]!.DeepClone(),
                                        ["name"] = pair.Call["name"]!.DeepClone(),
                                        ["response"] = pair.Response.DeepClone(),
                                    },
                                }
                        )
                        .ToArray()
                ),
            },
        ];

    [Fact]
    public void A_canceled_terminal_call_leaves_the_turn_continuable()
    {
        var report = Call(
            "report",
            "send_to_session",
            new JsonObject
            {
                ["sessionId"] = "parent",
                ["message"] = "done",
                ["currentSessionTurnAction"] = "end_turn",
            }
        );
        var complete = Complete("task_1", "end_turn");
        var canceled = new JsonObject { ["canceled"] = true };
        foreach (var call in new[] { complete, report })
        {
            Assert.False(SessionContinuation.IsIncomplete(Batch((call, new JsonObject()))));
            Assert.True(SessionContinuation.IsIncomplete(Batch((call, canceled))));
        }
        // A canceled candidate beside a terminal call that ran still ends the turn.
        Assert.False(
            SessionContinuation.IsIncomplete(
                Batch((complete, canceled), (report, new JsonObject()))
            )
        );
    }

    [Fact]
    public async Task External_runtime_prompts_omit_the_task_end_turn_instruction()
    {
        using var temp = new TempDirectory();
        var work = Path.Combine(temp.Path, "work");
        var agents = new AgentCatalog(temp.Path, work);
        var memory = new AgentMemory(
            agents,
            new Skills(agents, Path.Combine(temp.Path, "skills")),
            frameworkTemplatePath: FrameworkPrompt.TemplatePath(AppContext.BaseDirectory)
        );
        var native = await memory.BuildAsync("main", "s", "a/m");
        var external = await memory.BuildAsync(
            "main",
            "s",
            "a/m",
            externalRuntime: ExternalRuntimeState.ClaudeCode
        );

        // Apart from the native snapshot's model header, the bundled prompt differs between
        // runtimes only by lines that offer end_turn and by template lines guarded for the
        // native runtime, such as the image budget explanation.
        var template = await File.ReadAllTextAsync(
            FrameworkPrompt.TemplatePath(AppContext.BaseDirectory)
        );
        var nativeOnlyTemplateLines = new HashSet<string>(StringComparer.Ordinal);
        var nativeBlocks = new Stack<bool>();
        foreach (var rawLine in template.Split('\n'))
        {
            var line = rawLine.TrimEnd('\r');
            if (line.TrimStart().StartsWith("<foxwarm-if ", StringComparison.Ordinal))
            {
                nativeBlocks.Push(
                    nativeBlocks.Any(block => block)
                        || line.Contains("runtime=\"foxwarm\"", StringComparison.Ordinal)
                );
                continue;
            }
            if (line.TrimStart().StartsWith("</foxwarm-if>", StringComparison.Ordinal))
            {
                nativeBlocks.Pop();
                continue;
            }
            if (nativeBlocks.Any(block => block))
                nativeOnlyTemplateLines.Add(line);
        }

        var externalLines = external.Split('\n').ToHashSet(StringComparer.Ordinal);
        var nativeOnly = native
            .Split('\n')
            .Where(line =>
                !externalLines.Contains(line)
                && !line.StartsWith("<foxwarm-current-model", StringComparison.Ordinal)
            )
            .ToArray();
        Assert.NotEmpty(nativeOnly);
        Assert.All(
            nativeOnly,
            line =>
                Assert.True(
                    line.Contains("end_turn", StringComparison.Ordinal)
                        || nativeOnlyTemplateLines.Contains(line),
                    $"Unexpected native-only prompt line: {line}"
                )
        );
        Assert.DoesNotContain("<foxwarm-if", external);
        Assert.DoesNotContain("<foxwarm-if", native);
    }

    [Fact]
    public void Task_completion_guidance_offers_end_turn_only_where_the_runtime_accepts_it()
    {
        Assert.Contains("end_turn", SessionBoundary.TaskCompletionGuidance(false));
        Assert.DoesNotContain("end_turn", SessionBoundary.TaskCompletionGuidance(true));
        Assert.DoesNotContain(
            "end_turn",
            SessionBoundary.Completion("parent", "task_1", externalRuntime: true)
        );
    }

    [Fact]
    public void External_runtimes_declare_only_continue()
    {
        var task = AgentToolDefinitions
            .Definitions()
            .Single(definition => SessionWait.Text(definition["name"]) == "task");
        var projected = Foxwarm.Sessions.ExternalRuntimeToolSupport.Project(task);
        var values = projected["parameters"]!["properties"]!["currentSessionTurnAction"]![
            "enum"
        ]!.AsArray();
        Assert.Equal(["continue"], values.Select(value => SessionWait.Text(value)));
    }
}
