using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests.ToolScript;

/// <summary>A script in JavaScript is refused as Python; the error then says which language to use.</summary>
[Trait("Backend", "neutral")]
public sealed class ToolScriptJavaScriptHintTests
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
        // The same file content in a script that parses.
        var ran = await f.Call("run_script", new() { ["code"] = "text = '''\nconst a = 1\n'''\nreturn len(text)" });
        Assert.Equal("completed", SessionWait.Text(ran["status"]));
    }
}
