using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests.ToolScript;

// Exercise the worker, nested calls, record reader and canonical Session history together.
[Trait("Backend", "neutral")]
public sealed class ToolScriptNumberHistoryTests
{
    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    // Turn 1 runs a script; turn 2 reads its stored run record back; turn 3 ends.
    private sealed class InspectingChat : IChatService
    {
        private int turns;

        public Task<ChatResult> ChatAsync(
            string id,
            IReadOnlyList<JsonObject> history,
            CancellationToken token
        )
        {
            var turn = Interlocked.Increment(ref turns);
            if (turn == 1)
                return Reply(
                    Call(
                        "script",
                        "run_script",
                        new JsonObject
                        {
                            ["code"] =
                                """
                                call_tool('read', {'filePath': 'input.txt'})
                                data = call_tool('lookup_id', {'id': args['id'] + 1})
                                print(data['id'])
                                return {'ratio': 0.1, 'arg': args['x'], 'large': 1e20, 'id': data['id'] - 1}
                                """,
                            ["argsJson"] = "{\"x\": 0.25, \"id\": 12345678901234567891}",
                        }
                    )
                );
            if (turn == 2)
            {
                var runId = history
                    .SelectMany(row => row["parts"]?.AsArray() ?? [])
                    .Select(part => part?["functionResponse"]?["response"]?["runId"])
                    .Select(node => SessionWait.Text(node))
                    .First(text => text is not null)!;
                return Reply(
                    Call("get", "get_toolscript_run", new JsonObject { ["runId"] = runId }),
                    Call("list", "list_toolscript_runs", new JsonObject())
                );
            }
            return Task.FromResult(
                new ChatResult(
                    new JsonObject
                    {
                        ["role"] = "model",
                        ["parts"] = new JsonArray(new JsonObject { ["text"] = "done" }),
                    }
                )
            );
        }

        private static Task<ChatResult> Reply(params JsonObject[] calls) =>
            Task.FromResult(
                new ChatResult(
                    new JsonObject
                    {
                        ["role"] = "model",
                        ["parts"] = new JsonArray(
                            calls
                                .Select(call =>
                                    (JsonNode)new JsonObject { ["functionCall"] = call }
                                )
                                .ToArray()
                        ),
                    }
                )
            );

        private static JsonObject Call(string id, string name, JsonObject args) =>
            new()
            {
                ["id"] = id,
                ["name"] = name,
                ["args"] = args,
            };
    }

    [Fact]
    public async Task Stored_run_record_with_fractions_and_large_ids_is_persisted_into_Session_history()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        await File.WriteAllTextAsync(Path.Combine(work, "input.txt"), "hello");
        await using var manager = new SessionManager(
            data,
            work,
            Options,
            HostModels.ForTest(Options)
        );
        await manager.LoadAsync();
        var owner = await manager.CreateNamedAsync("main", "numbers", null, null);
        await using var mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, data);
        var definitions = WorkspaceTools.Definitions();
        foreach (var definition in ToolScriptToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(definitions, mcp, _ => work);
        string? received = null;
        registry.Register(
            new JsonObject { ["name"] = "lookup_id", ["parameters"] = new JsonObject() },
            "builtin",
            false,
            (_, args, _) =>
            {
                received = args["id"]!.ToJsonString();
                return Task.FromResult(new JsonObject { ["id"] = ulong.MaxValue });
            }
        );
        var tools = new SessionToolExecutor(new WorkspaceTools(work), owner, manager, registry);
        var host = new LocalSessionTurnHost(
            owner.Entry,
            owner.Registry.Store,
            new InspectingChat(),
            tools
        );
        Assert.True(await host.TryClaimBusyAsync());
        await host.ChatAsync("numbers");

        // History publishes only after the Archive and authority commit succeeded.
        var responses = owner
            .History()
            .Where(row => row["role"]?.ToString() == "tool")
            .SelectMany(row => row["parts"]!.AsArray())
            .Select(part => part!["functionResponse"]!.AsObject())
            .ToDictionary(response => response["name"]!.GetValue<string>());
        var started = responses["run_script"]["response"]!;
        Assert.Equal("completed", SessionWait.Text(started["status"]));
        Assert.Equal("12345678901234567892", received);
        Assert.Equal("18446744073709551615\n", SessionWait.Text(started["stdout"]));
        Assert.Equal("18446744073709551614", started["result"]!["id"]!.ToJsonString());
        var inspected = responses["get_toolscript_run"]["response"]!;
        Assert.Equal("completed", SessionWait.Text(inspected["status"]));
        Assert.Equal(0.1, inspected["result"]!["ratio"]!.GetValue<double>());
        Assert.Equal(0.25, inspected["result"]!["arg"]!.GetValue<double>());
        Assert.Equal(1e20, inspected["result"]!["large"]!.GetValue<double>());
        var listed = Assert.Single(
            responses["list_toolscript_runs"]["response"]!["runs"]!.AsArray()
        )!;
        // The list row is a summary: results stay in the run's full record.
        Assert.Equal("completed", SessionWait.Text(listed["status"]));
        Assert.Null(listed["result"]);

        // Recorded timings are whole milliseconds, in the live result and the stored record.
        static void WholeMilliseconds(JsonNode? value)
        {
            Assert.NotNull(value);
            Assert.DoesNotContain('.', value!.ToJsonString());
            Assert.True(value.GetValue<long>() >= 0);
        }
        var subcalls = inspected["subCalls"]!.AsArray();
        Assert.Equal(2, subcalls.Count);
        foreach (var subcall in subcalls)
            WholeMilliseconds(subcall!["durationMs"]);
        WholeMilliseconds(inspected["lastHostCall"]!["durationMs"]);
        foreach (var response in responses.Values)
            WholeMilliseconds(response["executionTiming"]!["durationMs"]);
        WholeMilliseconds(
            responses["run_script"]["__meta"]!["toolScriptSubCalls"]![0]!["durationMs"]
        );

        // The persisted authority carries the same numbers as ECMAScript JSON.
        var authority = (await manager.Storage.Authority.ReadRawAsync(owner.Id))!.Document!;
        var persisted = authority["history"]!
            .AsArray()
            .Where(row => row?["role"]?.ToString() == "tool")
            .SelectMany(row => row!["parts"]!.AsArray())
            .Select(part => part?["functionResponse"])
            .Single(response => response?["name"]?.ToString() == "get_toolscript_run");
        Assert.Equal("0.1", persisted!["response"]!["result"]!["ratio"]!.ToJsonString());
        Assert.Equal("0.25", persisted["response"]!["result"]!["arg"]!.ToJsonString());
        Assert.Equal("18446744073709551614", persisted["response"]!["result"]!["id"]!.ToJsonString());
    }
}
