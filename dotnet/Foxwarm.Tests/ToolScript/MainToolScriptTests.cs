using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tests.Hosted;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed partial class MainToolScriptTests
{

    [Fact]
    public async Task Real_native_run_normal_read_write_then_pause_fresh_host_continue_without_rereading_source()
    {
        await using var f = await Fixture.Create();
        await File.WriteAllTextAsync(Path.Combine(f.Work, "input.txt"), "hello 🦊\n");
        var script =
            "data = call_tool('read', {'filePath': 'input.txt'})\ncall_tool('write', {'filePath': 'effect.txt', 'content': data['content']})\nprint('before')\nsaved = args['id'] - 1\nanswer = ask_agent('Next?')\nprint('after')\nreturn {'false': False, 'zero': 0, 'nothing': None, 'answer': answer, 'id': saved}\n";
        await File.WriteAllTextAsync(Path.Combine(f.Work, "program.py"), script);
        var waiting = await f.Call(
            "run_script",
            new JsonObject
            {
                ["filePath"] = "program.py",
                ["mode"] = "background",
                ["args"] = JsonNode.Parse("{\"id\":-123456789012345678901234567890}"),
            }
        );
        Assert.Null(waiting["error"]);
        Assert.Equal("waiting", waiting["status"]!.GetValue<string>());
        Assert.Equal("before\n", waiting["stdout"]!.GetValue<string>());
        Assert.Equal("hello 🦊\n", await File.ReadAllTextAsync(Path.Combine(f.Work, "effect.txt")));
        var id = waiting["runId"]!.GetValue<string>();
        var continuation = waiting["continuationId"]!.GetValue<string>();
        await File.WriteAllTextAsync(
            Path.Combine(f.Work, "program.py"),
            "raise RuntimeError('must not reread')"
        );
        await f.Manager.ToolScript.DisposeAsync();
        await using var restarted = new MainToolScript(f.OpenRunStore());
        var context = new ToolScriptContext(
            f.Owner,
            f.Owner.Id,
            (_, _, _) => throw new InvalidOperationException("No repeated tool effects."),
            (_, _, _) => throw new InvalidOperationException("No model call."),
            (_, _, _) => throw new InvalidOperationException("No source reread.")
        );
        var completed = await restarted.ExecuteAsync(
            "continue_script",
            new JsonObject
            {
                ["runId"] = id,
                ["continuationId"] = continuation,
                ["input"] = "yes",
            },
            context,
            default
        );
        Assert.Equal("completed", completed["status"]!.GetValue<string>());
        Assert.Equal("after\n", completed["stdout"]!.GetValue<string>());
        var result = completed["result"]!.AsObject();
        Assert.False(result["false"]!.GetValue<bool>());
        Assert.Equal(0, result["zero"]!.GetValue<long>());
        Assert.True(result.ContainsKey("nothing"));
        Assert.Null(result["nothing"]);
        Assert.Equal("yes", result["answer"]!.GetValue<string>());
        Assert.Equal("-123456789012345678901234567891", result["id"]!.ToJsonString());
        var inspected = await restarted.ExecuteAsync(
            "get_toolscript_run",
            new JsonObject { ["runId"] = id },
            context,
            default
        );
        Assert.Equal("before\nafter\n", inspected["stdout"]!.GetValue<string>());
        Assert.Equal(2, inspected["executedTools"]!.AsArray().Count);
    }

    [Fact]
    public async Task Script_floats_keep_double_precision_and_nonfinite_values_become_null()
    {
        await using var f = await Fixture.Create();
        var calls = new List<JsonObject>();
        f.Registry.Register(
            new JsonObject { ["name"] = "number_fixture", ["parameters"] = new JsonObject() },
            "builtin",
            false,
            (_, args, _) =>
            {
                calls.Add(args);
                return Task.FromResult(JsonNode.Parse("{\"x\":0.1}")!.AsObject());
            }
        );
        var run = await f.Call("run_script", new JsonObject
        {
            ["args"] = JsonNode.Parse("{\"x\":0.1}"),
            ["code"] = """
                try:
                    call_tool('number_fixture', {'id': 10 ** 400})
                except RuntimeError as error:
                    print(str(error))
                values = [float('nan'), float('inf'), -float('inf')]
                reply = call_tool('number_fixture', {'values': values})
                return [args['x'] == 0.1, reply['x'] == 0.1, values]
                """,
        });
        Assert.Equal("completed", run["status"]!.GetValue<string>());
        Assert.Contains("Use a string", run["stdout"]!.GetValue<string>());
        Assert.Equal("[null,null,null]", Assert.Single(calls)["values"]!.ToJsonString());
        Assert.Equal("[true,true,[null,null,null]]", run["result"]!.ToJsonString());
    }

    [Fact]
    public async Task A_script_integer_past_the_Archive_range_reports_the_limit()
    {
        await using var f = await Fixture.Create();
        var run = await f.Call("run_script", new JsonObject { ["code"] = "return 10 ** 400" });
        Assert.Contains("Use a string", run["error"]!.ToString());
        Assert.Null(run["result"]);
    }

    [Fact]
    public async Task Legacy_main_args_and_real_native_OS_denial_do_not_create_host_files()
    {
        await using var f = await Fixture.Create();
        var result = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] = "def main(args):\n    return args['value']\n",
                ["argsJson"] = "{\"value\":0}",
            }
        );
        Assert.Equal("completed", result["status"]!.GetValue<string>());
        Assert.Equal(0, result["result"]!.GetValue<long>());
        var denied = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "from pathlib import Path\ntry:\n    Path('forbidden').write_text('x')\nexcept PermissionError:\n    return 'denied'\n",
            }
        );
        Assert.Equal("completed", denied["status"]!.GetValue<string>());
        Assert.Equal("denied", denied["result"]!.GetValue<string>());
        Assert.False(File.Exists(Path.Combine(f.Work, "forbidden")));
    }
}
