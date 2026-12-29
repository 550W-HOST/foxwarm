using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class ToolCallConfirmationTests
{
    private static JsonObject Call(string name, string raw)
    {
        var item = new JsonObject
        {
            ["type"] = "function_call",
            ["call_id"] = name,
            ["name"] = name,
            ["arguments"] = raw,
        };
        var result = ResponsesCanonicalConverter.ConvertAssistant(
            new JsonObject { ["output"] = new JsonArray(item) }, "test", 0, 0
        );
        var call = result!["parts"]![0]!["functionCall"]!.AsObject();
        Assert.Null(call["argsParseError"]);
        return (JsonObject)call.DeepClone();
    }

    [Theory]
    [InlineData("read", "{}", false)]
    [InlineData("wait", "{}", false)]
    [InlineData("write", "{}", true)]
    [InlineData("edit", "{\"__confirm\":false}", true)]
    [InlineData("exec", "{\"__confirm\":\"true\"}", true)]
    [InlineData("run_script", "{\"args\":{\"__confirm\":true}}", true)]
    [InlineData("continue_script", "{}", true)]
    [InlineData("send_to_session", "{}", true)]
    [InlineData("task", "{\"action\":\"list\"}", false)]
    [InlineData("task", "{\"action\":\"create\"}", true)]
    [InlineData("ctl", "{\"command\":\"session status\"}", false)]
    [InlineData("ctl", "{\"command\":\"session review\"}", true)]
    [InlineData("ctl", "{\"command\":\"session rename word\"}", true)]
    [InlineData("ctl", "{\"command\":\"skill load example\"}", false)]
    [InlineData("ctl", "{\"command\":\"skill copy example dest\"}", true)]
    [InlineData("ctl", "{\"command\":\"tool call mcp:example/update --args @args\",\"values\":{\"args\":{}}}", true)]
    [InlineData("ctl", "{\"command\":\"tool search read\"}", false)]
    public void Only_effectful_actions_need_confirmation(string name, string raw, bool required)
    {
        var call = Call(name, raw);
        Assert.Null(ToolCallControls.Plan([call])[0].Preset);
        Assert.Equal(required, ToolCallControls.Plan([call], true)[0].Preset?["error"] is not null);
    }

    [Fact]
    public void Disabled_control_is_removed_and_malformed_compact_input_keeps_its_repair_path()
    {
        var call = Call("write", """{"content":"x","__confirm":true}""");
        Assert.Null(ToolCallControls.Plan([call])[0].Call["args"]!["__confirm"]);
        Assert.NotNull(call["args"]!["__confirm"]);
        var malformed = new JsonObject
        {
            ["name"] = "submit_compact_plan", ["args"] = new JsonObject(),
            ["argsParseError"] = "bad input", ["rawArgsText"] = "{",
        };
        var planned = ToolCallControls.Plan([malformed], true)[0];
        Assert.Null(planned.Preset);
        Assert.Equal("{", CompactPlanInput.Content(planned.Call));
    }

    [Fact]
    public void Wire_order_wins_over_materialized_order_and_cancellation_wins_over_confirmation()
    {
        var call = Call("write", """{ "__confirm":true, "content":"x" }""");
        call["args"] = JsonNode.Parse("""{"content":"x","__confirm":true}""");
        Assert.NotNull(ToolCallControls.Plan([call], true)[0].Preset);
        call["rawArgsText"] = """{ "content":"x", "__confirm": true } """;
        var planned = ToolCallControls.Plan([call], true)[0];
        Assert.Null(planned.Preset);
        Assert.Null(planned.Call["args"]!["__confirm"]);
        Assert.Null(planned.Call["rawArgsText"]);
        Assert.NotNull(call["args"]!["__confirm"]);
        call.Remove("rawArgsText");
        Assert.Null(ToolCallControls.Plan([call], true)[0].Preset);
        call["args"]!["overwrite"] = true;
        Assert.NotNull(ToolCallControls.Plan([call], true)[0].Preset);
        var cancel = Call("edit", """{"__cancelAllToolsThisTurn":true}""");
        Assert.All(ToolCallControls.Plan([call, cancel], true), p => Assert.True(p.Preset!["canceled"]!.GetValue<bool>()));
    }

    private sealed class WriteChat : IChatService
    {
        private bool done;

        public Task<ChatResult> ChatAsync(string id, IReadOnlyList<JsonObject> history, CancellationToken token)
        {
            var parts = new JsonArray();
            if (!done)
            {
                parts.Add(new JsonObject { ["functionCall"] = Call("write", $$"""{"filePath":"blocked","content":"{{new string('x', 1500)}}"}""") });
                parts.Add(new JsonObject { ["functionCall"] = Call("run_script", """{"code":"return call_tool('write', {'filePath':'nested','content':'ok'})","__confirm":true}""") });
                done = true;
            }
            else
                parts.Add(new JsonObject { ["text"] = "done" });
            return Task.FromResult(new ChatResult(new JsonObject { ["role"] = "model", ["parts"] = parts }));
        }
    }

    [Fact]
    public async Task Startup_setting_projects_stable_schemas_and_gates_direct_but_not_nested_writes()
    {
        using var temp = new TempDirectory();
        var state = Directory.CreateDirectory(Path.Combine(temp.Path, "state"));
        var path = Path.Combine(state.FullName, "config.yaml");
        var paths = HostPaths.ForDataRoot(temp.Path, resourceRoot: Environment.GetEnvironmentVariable("FOXWARM_REPO_ROOT"), environment: _ => null);
        File.WriteAllText(path, "toolCallConfirmation: wrong\n");
        Assert.Throws<InvalidDataException>(() => new ModelConfiguration(paths));
        File.WriteAllText(path, "toolCallConfirmation: true\n");
        var config = new ModelConfiguration(paths);
        await using var f = await ScriptFixture.Create(models: config.Models);
        var before = f.Manager.ModelDefinitions(f.Owner);
        File.WriteAllText(path, "toolCallConfirmation: false\n");
        Assert.Equal(before.ToJsonString(), f.Manager.ModelDefinitions(f.Owner).ToJsonString());
        JsonNode Schema(string name) => before.Single(t => t!["name"]!.ToString() == name)!["parameters"]!;
        Assert.Null(Schema("read")["properties"]!["__confirm"]);
        Assert.Equal("__confirm", Schema("write")["properties"]!.AsObject().Last().Key);
        Assert.Contains("__confirm", Schema("write")["required"]!.AsArray().Select(x => x!.ToString()));
        Assert.DoesNotContain("__confirm", Schema("ctl")["required"]!.AsArray().Select(x => x!.ToString()));
        // Compare the disabled request to the original default-injection projection.
        var legacy = new JsonArray();
        foreach (var entry in f.Registry.Entries.Where(entry => entry.DefaultInject))
        {
            var definition = entry.Definition.DeepClone().AsObject();
            definition.Remove("defaultInject");
            legacy.Add(definition);
        }
        static string Request(JsonArray tools) =>
            ResponsesRequestSerializer.BuildRequest([], "test", "test", "system", 100, tools).ToJsonString();
        Assert.Equal(Request(legacy), Request(f.Registry.ModelDefinitions(false)));
        Directory.CreateDirectory(f.Work);
        var host = new LocalSessionTurnHost(f.Owner.Entry, f.Owner.Registry.Store, new WriteChat(), f.Tools);
        Assert.True(await host.TryClaimBusyAsync());
        await host.ChatAsync("write");
        Assert.False(File.Exists(Path.Combine(f.Work, "blocked")));
        var rejected = f.Owner.History().First(row => row["role"]?.ToString() == "tool")["parts"]![0]!["functionResponse"]!["response"]!;
        Assert.NotNull(rejected["retry"]);
        Assert.Equal("ok", File.ReadAllText(Path.Combine(f.Work, "nested")));
    }
}