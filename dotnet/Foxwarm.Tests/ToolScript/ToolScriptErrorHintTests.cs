using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests.ToolScript;

/// <summary>Failures whose text doesn't show the cause end with what to write instead.</summary>
[Trait("Backend", "neutral")]
public sealed class ToolScriptErrorHintTests
{
    private const string Hint =
        " This looks like JavaScript. run_script takes Python: result = call_tool(\"exec\", {\"command\": \"...\"}), then return result.";

    [Theory]
    [InlineData("const r = call_tool(\"read\", {\"filePath\": \"a.txt\"});\nreturn r;", true)]
    [InlineData("  let r = await tools.exec({command: \"ls\"})\nreturn r", true)]
    [InlineData("// don't stop\nvar [a, b] = call_tool('x', {})", true)]
    [InlineData("x = 1\nreturn await tools.exec({command: 'ls'})", true)]
    [InlineData("const { output } = await call_tool('exec', {command: `ls`})", true)]
    [InlineData("call_tool('write', {'filePath': 'a.js', 'content': '''\nconst a = 1\nawait tools.exec(a)\n'''})\nx = = 1", false)]
    [InlineData("code = \"\"\"\nlet a = \\\"\"\"\nvar b = 2\n\"\"\"\nx = = 1", false)]
    [InlineData("a = 'const x = 1; await call_tool(y)'\n# const b\nx = = 1", false)]
    [InlineData("constant = 1\nletter = 2\nvariable = = 3", false)]
    public void Only_JavaScript_outside_strings_and_comments_counts(string code, bool expected) =>
        Assert.Equal(expected, MainToolScript.LooksLikeJavaScript(code));

    [Fact]
    public async Task The_failed_run_ends_with_the_hint_and_other_errors_do_not()
    {
        await using var f = await MainToolScriptTests.Fixture.Create();
        async Task<string> Error(string code) =>
            SessionWait.Text((await f.Call("run_script", new() { ["code"] = code }))["error"])!;
        Assert.Equal(
            "SyntaxError: Simple statements must be separated by newlines or semicolons." + Hint,
            await Error("const r = call_tool(\"read\", {\"filePath\": \"a.txt\"})\nreturn r")
        );
        Assert.EndsWith(Hint, await Error("let r = await tools.exec({command: \"ls\"})\nreturn r?.output"));
        var plain = await Error("text = '''\nconst a = 1\nawait tools.exec(a)\n'''\nx = = 1");
        Assert.StartsWith("SyntaxError: ", plain);
        Assert.DoesNotContain("JavaScript", plain);
        Assert.DoesNotContain("JavaScript", await Error("raise ValueError('const a = 1')"));
        // next() on a generator expression, which is a list here; what the hint says to write works.
        const string next = " In ToolScript a generator expression is a list. Use next(iter([...]), default).";
        Assert.Equal("TypeError: 'list' object is not an iterator." + next, await Error("items = [1, 2]\nreturn next((x for x in items if x > 1), None)"));
        // Also after a host call, in a later turn of the run.
        Assert.EndsWith(next, await Error("call_tool('exec', {'command': 'true'})\nreturn next(x for x in [1])"));
        Assert.DoesNotContain("ToolScript", await Error("return next((1, 2))"));
        var instead = await f.Call("run_script", new() { ["code"] = "items = [1, 2]\nreturn [next(iter([x for x in items if x > 1]), None), next(iter([x for x in items if x > 2]), None)]" });
        Assert.Equal("[2,null]", instead["result"]!.ToJsonString());
        // The same file content in a script that parses.
        var ran = await f.Call("run_script", new() { ["code"] = "text = '''\nconst a = 1\n'''\nreturn len(text)" });
        Assert.Equal("completed", SessionWait.Text(ran["status"]));
    }
}
