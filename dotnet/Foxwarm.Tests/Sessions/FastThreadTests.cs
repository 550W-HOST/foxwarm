using System.Collections.Concurrent;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class FastThreadTests
{
    private static JsonObject Call(string id, string name, JsonObject args) => new()
    {
        ["type"] = "function_call",
        ["call_id"] = id,
        ["name"] = name,
        ["arguments"] = args.ToJsonString(),
    };

    private static JsonObject Fast(string id, string command, JsonObject? observation = null)
    {
        var args = new JsonObject { ["command"] = "fast " + command };
        if (observation is not null)
            args["values"] = new JsonObject { ["obs"] = observation };
        return Call(id, "ctl", args);
    }

    private static JsonObject Write(string id, string path) => Call(id, "write",
        new JsonObject { ["filePath"] = path, ["content"] = id });

    private static JsonObject Final() => new()
    {
        ["type"] = "message",
        ["role"] = "assistant",
        ["content"] = new JsonArray(new JsonObject { ["type"] = "output_text", ["text"] = "Done" }),
    };

    private static Task Answer(NetworkStream stream, params JsonObject[] output)
    {
        var response = new JsonObject
        {
            ["type"] = "response.completed",
            ["response"] = new JsonObject
            {
                ["output"] = new JsonArray(output),
                ["usage"] = new JsonObject { ["input_tokens"] = 100, ["output_tokens"] = 10 },
            },
        };
        return LoopbackResponsesServer.WriteResponseAsync(stream, 200, "text/event-stream",
            Encoding.UTF8.GetBytes("data: " + response.ToJsonString() + "\n\n"));
    }

    [Theory]
    [InlineData("off", null, false, "busy", true)]
    [InlineData("off", null, true, "busy", false)]
    [InlineData("always", null, false, "always", false)]
    [InlineData("always", "off", false, "off", false)]
    [InlineData("off", "always", false, "always", false)]
    public async Task Fast_start_only_warns_when_it_enables_prewarm_on_an_inline_route(
        string model, string? setting, bool background, string effective, bool warning)
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (fast)
                await release.Task;
            else if (step == 1)
                await Answer(stream, Fast("start", "start --task check"));
            else
            {
                Assert.Equal(effective, (string?)r.Owner.BuildDto()["effectiveCompactPrewarm"]);
                var result = r.Rows.Single(row => (string?)row["parts"]?[0]?["functionResponse"]?["tool_use_id"] == "start")
                    ["parts"]![0]!["functionResponse"]!["response"]!.AsObject();
                Assert.Equal(warning, result.ContainsKey("warning"));
                await Answer(stream, Final());
            }
        });
        try
        {
            var config = run.F.Manager.Models.Resolve("a").Configuration;
            config["compactPrewarm"] = model;
            config["asyncCompact"] = background;
            if (setting is not null)
                await run.Owner.UpdateSettingsAsync(new JsonObject { ["compactPrewarm"] = setting }, false);
            await run.Process();
            Assert.Equal(setting ?? model, (string?)run.Owner.BuildDto()["effectiveCompactPrewarm"]);
            Assert.Equal(setting, run.Owner.Metadata().CompactPrewarm);
        }
        finally
        {
            release.TrySetResult();
        }
    }

    private sealed class Run : IAsyncDisposable
    {
        internal ScriptFixture F = null!;
        private ConcurrentResponsesServer peer = null!;
        internal SessionOwner Owner => F.Owner;
        internal readonly List<JsonObject> Slow = [];
        internal readonly List<JsonObject> Quick = [];
        private readonly ConcurrentQueue<Exception> failures = new();
        internal IReadOnlyList<JsonObject> Rows => Owner.Entry.Snapshot().History.Materialize();
        internal string PathOf(string name) => Path.Combine(F.Work, name);
        internal bool HasCall(string id) => Rows.Any(row => row["parts"]!.AsArray().Any(part =>
            part?["functionResponse"]?["tool_use_id"]?.ToString() == id));

        internal static async Task<Run> Create(
            Func<Run, bool, int, NetworkStream, Task> reply,
            Func<Uri, HostModels>? catalog = null
        )
        {
            var run = new Run();
            run.peer = new ConcurrentResponsesServer(async (request, stream) =>
            {
                if (await AutomaticTitleRequests.AnswerAsync(stream, request))
                    return;
                var body = JsonNode.Parse(request.Body)!.AsObject();
                var fast = body["input"]!.AsArray()[^1]?["role"]?.ToString() == "developer";
                var list = fast ? run.Quick : run.Slow;
                list.Add(body);
                try
                {
                    await reply(run, fast, list.Count, stream);
                }
                catch (Exception error)
                {
                    run.failures.Enqueue(error);
                    await Answer(stream, Final());
                }
            });
            var options = new ResponsesClientOptions(run.peer.BaseUri, "wire", "a", "", "", 1024);
            var models = catalog?.Invoke(run.peer.BaseUri) ?? HostModels.ForTest(options);
            if (catalog is null)
                models.Resolve("a").Configuration["perMessageEffort"] = true;
            run.F = await ScriptFixture.Create(suppliedOptions: options, models: models);
            return run;
        }

        internal async Task Input(string text) => await new MessageRouter(new SessionRuntime(F.Manager))
            .HandleMessageAsync(new(Owner.Id, "webui"), new(text, null));

        internal async Task Process()
        {
            await Input("work");
            await Owner.Registry.Runner.ProcessQueueAsync(Owner.Id).WaitAsync(TimeSpan.FromSeconds(35));
            if (failures.TryDequeue(out var error))
                throw error;
            Assert.Null(Owner.Entry.LastBackgroundProcessorFailure);
            Assert.Null(Owner.Entry.Snapshot().AuthorityEnvelope[SessionSaveLane.PendingTools]);
        }

        internal async Task Until(Func<bool> ready)
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            while (!ready())
            {
                if (timeout.IsCancellationRequested)
                    throw new TimeoutException(new JsonArray(Rows.Select(r => r.DeepClone()).ToArray()).ToJsonString());
                await Task.Delay(15);
            }
        }

        public async ValueTask DisposeAsync()
        {
            await peer.DisposeAsync();
            await F.DisposeAsync();
        }
    }

    [Fact]
    public async Task A_fast_cd_is_local_to_its_instance_across_batches_and_updates()
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            switch (fast, step)
            {
                case (false, 1):
                    await Answer(stream, Fast("start", "start --task check"));
                    break;
                case (true, 1):
                    await Answer(stream, Call("cd", "exec", new JsonObject
                    {
                        ["command"] = "cd sub", ["summary"] = "Use the nested folder",
                    }));
                    break;
                case (true, 2):
                    await Answer(stream, Write("nested", "local"));
                    break;
                case (false, 2):
                    await r.Until(() => r.HasCall("nested"));
                    await Answer(stream, Write("outer", "ordinary"), Fast("update", "update --task again"));
                    break;
                default:
                    if (!fast)
                    {
                        await r.Until(() => r.HasCall("again"));
                        await Answer(stream, Final());
                    }
                    else if (r.HasCall("update"))
                        await Answer(stream, Call("again", "exec", new JsonObject
                        {
                            ["command"] = "node -e \"require('fs').writeFileSync('after','ok')\"",
                            ["summary"] = "Write from the retained working directory",
                        }), Fast("done", "stop"));
                    else
                        await r.Until(() => r.HasCall("again"));
                    break;
            }
        });
        Directory.CreateDirectory(run.PathOf("base/sub"));
        await run.Owner.UpdateCwdAsync(run.PathOf("base"));
        await run.Process();
        Assert.True(File.Exists(run.PathOf("base/sub/local")));
        Assert.True(File.Exists(run.PathOf("base/sub/after")));
        Assert.True(File.Exists(run.PathOf("base/ordinary")));
        Assert.Equal(run.PathOf("base"), run.Owner.Entry.Snapshot().AuthorityEnvelope["cwd"]!.ToString());
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Ending_the_turn_settles_the_inflight_fast_batch_before_the_terminal_call(bool nested)
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (!fast && step == 1)
                await Answer(stream, Fast("start", "start --task check"));
            else if (fast && step == 1)
                await Answer(stream, Call("busy", "exec", new JsonObject
                {
                    ["cwd"] = r.F.Work,
                    ["command"] = "node -e \"require('fs').writeFileSync('started','1');setTimeout(()=>{},1500)\"",
                    ["summary"] = "Start a bounded command",
                }));
            else if (!fast && step == 2)
            {
                await r.Until(() => File.Exists(r.PathOf("started")));
                var end = new JsonObject
                {
                    ["action"] = "list", ["currentSessionTurnAction"] = "end_turn",
                };
                await Answer(stream, nested
                    ? Call("end", "run_script", new JsonObject
                    {
                        ["code"] = "return call_tool('task', args)", ["args"] = end,
                        ["summary"] = "Finish the turn",
                    })
                    : Call("end", "task", end));
            }
            else
                await Answer(stream, Final());
        });
        await run.Process();
        Assert.Equal(2, run.Slow.Count);
        Assert.True(run.HasCall("busy"));
        Assert.Equal("end", run.Rows[^1]["parts"]![0]!["functionResponse"]!["tool_use_id"]!.ToString());
        if (!nested)
            Assert.False(SessionContinuation.IsIncomplete(run.Rows));
    }

    [Fact]
    public async Task A_different_leaf_owns_its_declarations_and_dispatch_but_not_the_ordinary_selection()
    {
        static HostModels Catalog(Uri uri)
        {
            JsonObject Provider(string model, string type = "openai-responses") => new()
            {
                ["providerType"] = type,
                ["baseUrl"] = uri.ToString(),
                ["apiKey"] = "test-key",
                ["models"] = new JsonArray(model),
            };
            var quick = Provider("quick");
            quick["imageGeneration"] = new JsonObject { ["enabled"] = true, ["mode"] = "separate" };
            return HostModels.Parse(new JsonObject
            {
                ["providers"] = new JsonObject
                {
                    ["a"] = Provider("ordinary"), ["b"] = quick, ["c"] = Provider("other", "openai-completions"),
                },
            }, new JsonObject());
        }
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (!fast && step == 1)
                await Answer(stream, Fast("unsupported", "start --task check --model c/other"));
            else if (!fast && step == 2)
                await Answer(stream, Fast("start", "start --task check --model b/quick"));
            else if (fast && step == 1)
                await Answer(stream, Call("image", "generate_image", new JsonObject { ["prompt"] = "" }), Fast("done", "stop"));
            else
            {
                await r.Until(() => r.HasCall("image"));
                await Answer(stream, Final());
            }
        }, Catalog);
        await run.Process();
        Assert.Contains("Responses over HTTP", run.Slow[1].ToJsonString());
        var fast = Assert.Single(run.Quick);
        Assert.Equal("quick", fast["model"]!.ToString());
        Assert.Contains(fast["tools"]!.AsArray(), tool => tool?["name"]?.ToString() == "generate_image");
        Assert.All(run.Slow, body =>
        {
            Assert.Equal("ordinary", body["model"]!.ToString());
            Assert.DoesNotContain(body["tools"]!.AsArray(), tool => tool?["name"]?.ToString() == "generate_image");
        });
        var image = run.Rows.Single(row => row["parts"]?[0]?["functionResponse"]?["tool_use_id"]?.ToString() == "image");
        Assert.Contains("nonempty prompt", image.ToJsonString());
    }

    private static HostModels EffortCatalog(Uri uri, params string[] ordinaryEfforts)
    {
        JsonObject Provider(string model, params string[] efforts) => new()
        {
            ["providerType"] = "openai-responses",
            ["baseUrl"] = uri.ToString(),
            ["apiKey"] = "test-key",
            ["models"] = new JsonArray(model),
            ["effort"] = new JsonObject
            {
                ["allowed"] = new JsonArray(efforts.Select(e => (JsonNode?)JsonValue.Create(e)).ToArray()),
                ["default"] = efforts[^1],
            },
        };
        return HostModels.Parse(new JsonObject
        {
            ["providers"] = new JsonObject
            {
                ["a"] = Provider("ordinary", ordinaryEfforts),
                ["b"] = Provider("quick", "medium", "high"),
                ["c"] = Provider("spare", "none", "low"),
                ["route"] = new JsonObject
                {
                    ["providerType"] = "failover",
                    ["targets"] = new JsonArray("b/quick", "c/spare"),
                    ["failureThreshold"] = 1,
                },
            },
            ["retryIntervalsMs"] = new JsonArray(1),
        }, new JsonObject());
    }

    [Theory]
    [InlineData("low", "low", "medium", "high")]
    [InlineData("none", "none", "low", "high")]
    public async Task A_fast_start_without_effort_uses_the_lowest_the_model_supports(
        string expected, params string[] allowed)
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (!fast && step == 1)
                await Answer(stream, Fast("start", "start --task check"));
            else if (fast)
                await Answer(stream, Fast("done", "stop"));
            else
            {
                await r.Until(() => r.HasCall("done"));
                await Answer(stream, Final());
            }
        }, uri => EffortCatalog(uri, allowed));
        await run.Process();
        Assert.Equal(expected, run.Quick[0]["reasoning"]!["effort"]!.ToString());
    }

    [Theory]
    [InlineData("local/wire", " --model route")]
    [InlineData("route", "")]
    public async Task Routed_fast_and_ordinary_requests_share_the_same_leaf_prefix(string ordinary, string option)
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (!fast && step == 1)
                await Answer(stream, Fast("start", "start --task check" + option));
            else if (fast)
            {
                await r.Until(() => r.Slow.Count == 2);
                await Answer(stream, Fast("done", "stop"));
            }
            else
            {
                await r.Until(() => r.HasCall("done"));
                await Answer(stream, Final());
            }
        }, uri => HostModels.Parse(new JsonObject
        {
            ["default"] = ordinary,
            ["providers"] = new JsonObject
            {
                ["local"] = new JsonObject
                {
                    ["providerType"] = "openai-responses",
                    ["baseUrl"] = uri.ToString(),
                    ["apiKey"] = "test-key",
                    ["models"] = new JsonArray("wire", "spare"),
                    ["perMessageEffort"] = true,
                    ["effort"] = JsonNode.Parse("""{"allowed":["low","high"],"default":"high"}"""),
                },
                ["route"] = new JsonObject
                {
                    ["providerType"] = "failover",
                    ["targets"] = new JsonArray("local/wire", "local/spare"),
                },
            },
        }, new JsonObject()));
        await run.Process();
        var quick = Assert.Single(run.Quick).DeepClone().AsObject();
        var input = quick["input"]!.AsArray();
        Assert.Equal("developer", input[^1]!["role"]!.ToString());
        Assert.Equal("low", input[^2]!["reasoning"]!["effort"]!.ToString());
        input.RemoveAt(input.Count - 1);
        input.RemoveAt(input.Count - 1);
        Assert.Equal("high", run.Slow[1]["reasoning"]!["effort"]!.ToString());
        Assert.Equal(run.Slow[1].ToJsonString(), quick.ToJsonString());
    }

    [Fact]
    public async Task Each_route_target_uses_its_own_lowest_effort_and_an_explicit_one_is_checked()
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (!fast && step == 1)
                await Answer(stream, Fast("leaf", "start --task check --model b/quick --effort none"));
            else if (!fast && step == 2)
                await Answer(stream, Fast("union", "start --task check --model route --effort xhigh"));
            else if (!fast && step == 3)
                await Answer(stream, Fast("start", "start --task check --model route"));
            else if (fast && step == 1)
                await LoopbackResponsesServer.WriteResponseAsync(stream, 500, "application/json",
                    Encoding.UTF8.GetBytes("{}"));
            else if (fast)
                await Answer(stream, Fast("done", "stop"));
            else
            {
                await r.Until(() => r.HasCall("done"));
                await Answer(stream, Final());
            }
        }, uri => EffortCatalog(uri, "low", "high"));
        await run.Process();
        Assert.Contains("Model b/quick does not support effort none. Supported: medium, high.", run.Slow[1].ToJsonString());
        Assert.Contains("Model route does not support effort xhigh. Supported: none, low, medium, high.", run.Slow[2].ToJsonString());
        Assert.Equal(["quick:medium", "spare:none"],
            run.Quick.Select(body => $"{body["model"]}:{body["reasoning"]!["effort"]}"));
    }

    [Theory]
    [InlineData("stop")]
    [InlineData("final")]
    [InlineData("command")]
    public async Task A_partial_fast_response_never_dispatches_and_does_not_hold_the_turn_open(string ending)
    {
        var partial = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (fast)
            {
                var item = new JsonObject
                {
                    ["type"] = "response.output_item.done", ["output_index"] = 0,
                    ["item"] = Write("incomplete", r.PathOf("partial")),
                };
                await stream.WriteAsync(Encoding.UTF8.GetBytes(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: "
                    + item.ToJsonString() + "\n\n"));
                partial.TrySetResult();
                await release.Task;
            }
            else if (step == 1)
                await Answer(stream, Fast("start", "start --task check"));
            else
            {
                await partial.Task.WaitAsync(TimeSpan.FromSeconds(10));
                if (ending == "stop")
                    await release.Task;
                else if (ending == "command" && step == 2)
                    await Answer(stream, Fast("stop", "stop"));
                else
                    await Answer(stream, Final());
            }
        });
        try
        {
            var process = run.Process();
            await partial.Task.WaitAsync(TimeSpan.FromSeconds(10));
            if (ending == "stop")
                Assert.True((await run.Owner.Registry.Control.StopAsync(run.Owner.Id)).AbortedInFlight);
            await process.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.Single(run.Quick);
            Assert.False(File.Exists(run.PathOf("partial")));
            Assert.False(run.HasCall("incomplete"));
            Assert.Equal(ending == "command", run.HasCall("stop"));
        }
        finally
        {
            release.TrySetResult();
        }
    }

    [Fact]
    public async Task Automatic_observation_uses_the_normal_authorization_policy()
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (!fast && step == 1)
                await Answer(stream, Fast("start", "start --task check --observe @obs", new JsonObject
                {
                    ["name"] = "read", ["args"] = new JsonObject { ["filePath"] = r.PathOf("private") },
                }));
            else if (fast && step == 1)
                await Answer(stream, Write("allowed", r.PathOf("public")));
            else if (fast && step == 2)
                await Answer(stream, Fast("done", "stop"));
            else
            {
                await r.Until(() => r.HasCall("done"));
                await Answer(stream, Final());
            }
        });
        await File.WriteAllTextAsync(run.PathOf("private"), "blocked value");
        await File.WriteAllTextAsync(Path.Combine(run.F.Data, "state", "tool-authorization.yaml"),
            "version: 1\nrules: [{id: deny-read, action: deny, match: {tool: {source: node, name: read}}}]\n");
        run.F.Manager.Authorization.Invalidate();
        await run.Process();
        Assert.True(File.Exists(run.PathOf("public")));
        var observation = run.Rows.Single(row =>
            row["parts"]?[0]?["functionResponse"]?["automaticObservation"]?.GetValue<bool>() == true);
        Assert.NotNull(observation["parts"]![0]!["functionResponse"]!["response"]!["error"]);
        Assert.DoesNotContain("blocked value", run.Quick[1].ToJsonString());
    }

    [Fact]
    public async Task Correction_pauses_inflight_dispatch_until_an_ordinary_update()
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            switch (fast, step)
            {
                case (false, 1):
                    await Answer(stream, Fast("start", "start --task first --observe @obs",
                        new JsonObject { ["name"] = "write", ["args"] = new JsonObject
                            { ["filePath"] = r.PathOf("observed"), ["content"] = "stale" } }));
                    break;
                case (true, 1):
                    await r.Input("correction");
                    await Answer(stream, Write("stale", r.PathOf("wrong")));
                    break;
                case (false, 2):
                    await r.Until(() => r.HasCall("stale"));
                    await Answer(stream, Call("read", "read", new JsonObject { ["filePath"] = r.F.Work }));
                    break;
                case (false, 3):
                    await Answer(stream, Fast("update", "update --task corrected --no-observe"));
                    break;
                case (true, 2):
                    await Answer(stream, Write("applied", r.PathOf("right")));
                    break;
                case (true, 3):
                    await Answer(stream, Fast("done", "stop"));
                    break;
                default:
                    await r.Until(() => r.HasCall("done"));
                    await Answer(stream, Final());
                    break;
            }
        });
        await run.Process();
        Assert.False(File.Exists(run.PathOf("wrong")));
        Assert.False(File.Exists(run.PathOf("observed")));
        Assert.True(File.Exists(run.PathOf("right")));
        Assert.Equal(3, run.Quick.Count);
        Assert.Contains("correction", run.Slow[2].ToJsonString());
        Assert.Contains("corrected", run.Quick[1].ToJsonString());
        Assert.Null(run.Owner.WaitSnapshot());
    }

    [Fact]
    public async Task Restrictions_apply_to_resolved_script_calls_and_explicitly_listed_controls()
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            if (!fast && step == 1)
                await Answer(stream, Fast("start", "start --task check --tools run_script,wait,fast_thread,send_to_session"));
            else if (fast && step == 1)
                await Answer(stream,
                    Call("script", "run_script", new JsonObject
                    {
                        ["summary"] = "Check nested permissions",
                        ["code"] = "return call_tool('write', {'filePath': args['path'], 'content': 'wrong'})",
                        ["args"] = new JsonObject { ["path"] = r.PathOf("blocked") },
                    }),
                    Call("wait", "wait", new JsonObject { ["waitForInput"] = true }),
                    Fast("change", "update --task other"),
                    Call("handoff", "send_to_session", new JsonObject
                    {
                        ["sessionId"] = "other", ["message"] = "hello", ["currentSessionTurnAction"] = "wait",
                    }),
                    Fast("done", "stop"));
            else
            {
                await r.Until(() => r.HasCall("script"));
                await Answer(stream, Final());
            }
        });
        await run.Process();
        Assert.Single(run.Quick);
        Assert.False(File.Exists(run.PathOf("blocked")));
        var parts = run.Rows.Single(row => row["parts"]?[0]?["functionResponse"]?["tool_use_id"]?.ToString() == "script")["parts"]!.AsArray();
        Assert.Equal(5, parts.Count);
        foreach (var (item, name) in parts.Zip(new[] { "write", "wait", "fast_thread", "send_to_session" }))
            Assert.Contains("run " + name, item!["functionResponse"]!["response"]!.ToString());
        Assert.Null(parts[^1]!["functionResponse"]!["response"]!["error"]);
        Assert.Null(run.Owner.WaitSnapshot());
    }

    [Fact]
    public async Task Fast_batches_and_observation_commit_while_an_ordinary_exec_is_blocked()
    {
        await using var run = await Run.Create(async (r, fast, step, stream) =>
        {
            switch (fast, step)
            {
                case (false, 1):
                    await Answer(stream, Fast("start", "start --task check --tools write,read --observe @obs",
                        new JsonObject { ["name"] = "read", ["args"] = new JsonObject { ["filePath"] = r.PathOf("answer") } }));
                    break;
                case (false, 2):
                    await Answer(stream, Call("slow", "exec", new JsonObject
                    {
                        ["cwd"] = r.F.Work,
                        ["command"] = "node -e \"const fs=require('fs'); fs.writeFileSync('ready','1'); const i=setInterval(()=>{if(fs.existsSync('release')){clearInterval(i); console.log('released')}},30); setTimeout(()=>process.exit(1),14000).unref()\"",
                        ["timeout"] = 20,
                        ["summary"] = "Wait for the fast thread",
                    }));
                    break;
                case (true, 1):
                    await r.Until(() => File.Exists(r.PathOf("ready")));
                    await Answer(stream, Write("fast1", r.PathOf("answer")));
                    break;
                case (true, 2):
                    await Answer(stream, Call("fast2", "read", new JsonObject { ["filePath"] = r.PathOf("answer") }));
                    break;
                case (true, 3):
                    await Answer(stream, Fast("done", "stop --reason checked"));
                    await r.Until(() => r.HasCall("done"));
                    await File.WriteAllTextAsync(r.PathOf("release"), "go");
                    break;
                default:
                    await Answer(stream, Final());
                    break;
            }
        });
        await run.Process();
        Assert.Equal(3, run.Quick.Count);
        Assert.Equal(3, run.Slow.Count);
        Assert.Equal("fast1", await File.ReadAllTextAsync(run.PathOf("answer")));
        Assert.Contains("released", run.Slow[^1].ToJsonString());
        Assert.Contains("checked", run.Slow[^1].ToJsonString());
        var rows = run.Rows;
        var responses = rows.Select(row => row["parts"]?[0]?["functionResponse"]).OfType<JsonObject>().ToArray();
        Assert.Equal(2, responses.Count(item => item["automaticObservation"]?.GetValue<bool>() == true));
        Assert.Equal("slow", responses[^1]["tool_use_id"]!.ToString());
        foreach (var request in run.Quick)
        {
            Assert.DoesNotContain("\"call_id\":\"slow\"", request.ToJsonString());
            Assert.Equal("none", request["input"]!.AsArray()[^2]!["reasoning"]!["effort"]!.ToString());
        }
        var observed = run.Quick[1]["input"]!.AsArray().First(item =>
            item?["call_id"]?.ToString()?.StartsWith("observe_") == true && item["output"] is not null);
        var text = string.Join("\n", observed!["output"]!.AsArray().Select(part => part?["text"]?.ToString()));
        Assert.Contains("observation=\"automatic\"", text);
        Assert.Contains("thread=\"fast\"", text);
        var prefix = run.Slow[1].DeepClone().AsObject();
        var quick = run.Quick[0].DeepClone().AsObject();
        var input = quick["input"]!.AsArray();
        input.RemoveAt(input.Count - 1);
        input.RemoveAt(input.Count - 1);
        Assert.Equal(prefix.ToJsonString(), quick.ToJsonString());
        foreach (var request in run.Slow)
            Assert.StartsWith(request["input"]!.ToJsonString()[..^1], run.Slow[^1]["input"]!.ToJsonString());
        Assert.Equal(600, SessionWait.Number(run.Owner.Entry.Snapshot().AuthorityEnvelope["stats"]!["totalInputTokens"]));
        Assert.Equal(3, (await run.F.Manager.Journal.ListAsync(run.Owner.Id, "fast-thread", null, null, 10)).Count);
        Assert.Equal(3, (await run.F.Manager.Journal.ListAsync(run.Owner.Id, "normal-turn", null, null, 10)).Count);
    }
}
