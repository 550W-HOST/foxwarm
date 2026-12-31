using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// The files a pending patch lists are the files it changes once approved.
public sealed partial class ToolApprovalGateTests
{
    [Theory]
    [InlineData(
        "\n  *** Delete File: a.txt\n*** Add File: b.txt\n+added",
        "delete a.txt 0 0|add b.txt 1 0"
    )]
    [InlineData("   *** Delete File: a.txt", "delete a.txt 0 0")]
    [InlineData(
        "*** Begin Patch\n*** Delete File: u\u2028v.txt\n*** End Patch",
        "delete u\u2028v.txt 0 0"
    )]
    [InlineData(
        "*** Begin Patch\n*** Delete File: u\u2029v.txt\n*** End Patch",
        "delete u\u2029v.txt 0 0"
    )]
    [InlineData("*** Begin Patch\r\r\n*** Delete File: a.txt\r\r\n*** End Patch", null)]
    [InlineData("*** Begin Patch\n*** Delete File: a.txt\r\r\n*** End Patch", "delete a.txt 0 0")]
    [InlineData(
        "*** Begin Patch\n*** Delete File: new  name.txt\n*** End Patch",
        "delete new  name.txt 0 0"
    )]
    [InlineData(
        "*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+y\n+z\n*** Add File: b.txt\n+*** Delete File: a.txt\n*** End Patch",
        "update a.txt 2 1|add b.txt 1 0"
    )]
    [InlineData("*** Begin Patch\n*** delete file: a.txt\n*** End Patch", null)]
    public async Task A_pending_patch_lists_exactly_what_it_then_does(
        string patch,
        string? expected
    )
    {
        await using var f = await ScriptFixture.Create();
        await Policy(
            f.Manager,
            "version: 1\nrules:\n  - {id: confirm, op: env.write, action: ask}\n  - {id: confirm-edit, tool: {source: node, name: edit}, action: ask}\n"
        );
        string[] seeded = ["a.txt", "u\u2028v.txt", "u\u2029v.txt", "new  name.txt"];
        foreach (var file in seeded)
            await File.WriteAllTextAsync(Path.Combine(f.Work, file), "x");
        var before = Files();
        var call = Start(f, "patch", "edit", new() { ["apply_patch"] = patch });
        // A call refused before any approval changes nothing either.
        if (expected is null && await Task.WhenAny(call, Task.Delay(2000)) == call)
        {
            Assert.NotNull((await call).Response!["error"]);
            Assert.Equal(before, Files());
            return;
        }
        var pending = Assert.Single(await PendingAsync(f.Owner));
        var listed = pending["patch"]!.AsObject();
        if (expected is null)
            Assert.NotNull(listed["error"]);
        else
            Assert.Equal(
                expected,
                string.Join(
                    '|',
                    listed["files"]!
                        .AsArray()
                        .Select(file =>
                            $"{file!["action"]} {file["path"]} {file["added"]} {file["removed"]}"
                        )
                )
            );
        await f.Manager.DecideToolApprovalAsync(
            f.Owner,
            pending["id"]!.GetValue<string>(),
            true,
            null,
            Administrator
        );
        var response = (await call.WaitAsync(TimeSpan.FromSeconds(30))).Response!.AsObject();
        var after = Files();
        if (expected is null)
        {
            Assert.NotNull(response["error"]);
            Assert.Equal(before, after);
            return;
        }
        Assert.Null(response["error"]);
        // Every effect on disk is listed, and every listed effect happened.
        var effects = before
            .Keys.Union(after.Keys)
            .Where(file => before.GetValueOrDefault(file) != after.GetValueOrDefault(file))
            .Select(file =>
                (
                    !after.ContainsKey(file) ? "delete "
                    : before.ContainsKey(file) ? "update "
                    : "add "
                ) + file
            );
        Assert.Equal(
            listed["files"]!
                .AsArray()
                .Select(file => $"{file!["action"]} {file["path"]}")
                .Order(StringComparer.Ordinal),
            effects.Order(StringComparer.Ordinal)
        );

        SortedDictionary<string, string> Files() =>
            new(
                Directory
                    .GetFiles(f.Work, "*.txt")
                    .ToDictionary(file => Path.GetFileName(file), File.ReadAllText),
                StringComparer.Ordinal
            );
    }

    [Fact]
    public void Only_Foxwarm_patches_are_described_and_an_empty_file_says_so()
    {
        var args = new JsonObject
        {
            ["input"] = "*** Add File: a\n+",
            ["apply_patch"] = "*** Delete File: a",
        };
        Assert.Null(ApprovalPatch.Describe("mcp", "apply_patch", args));
        Assert.Null(ApprovalPatch.Describe("node", "write", args));
        Assert.True(
            ApprovalPatch.Describe("builtin", "apply_patch_memory", args)!["files"]![0]![
                "empty"
            ]!.GetValue<bool>()
        );
        Assert.Equal(
            "delete",
            ApprovalPatch.Describe("node", "edit", args)!["files"]![0]![
                "action"
            ]!.GetValue<string>()
        );
        Assert.NotNull(
            ApprovalPatch.Describe("node", "edit", new() { ["apply_patch"] = "nonsense" })!["error"]
        );
    }
}
