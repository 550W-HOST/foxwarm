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
            "data = call_tool('read', {'filePath': 'input.txt'})\ncall_tool('write', {'filePath': 'effect.txt', 'content': data['content']})\nprint('before')\nanswer = ask_agent('Next?')\nprint('after')\nreturn {'false': False, 'zero': 0, 'nothing': None, 'answer': answer}\n";
        await File.WriteAllTextAsync(Path.Combine(f.Work, "program.py"), script);
        var waiting = await f.Call(
            "run_script",
            new JsonObject { ["filePath"] = "program.py", ["mode"] = "background" }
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
            (_, _, _, _) => throw new InvalidOperationException("No model call."),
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
