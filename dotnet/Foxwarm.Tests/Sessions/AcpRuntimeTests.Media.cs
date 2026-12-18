using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    // An agy home with offloaded media and text of context `c`, another context's and lookalikes.
    private static string MediaHome(string root)
    {
        var home = Path.Combine(root, "home");
        new AntigravityProfile().PrepareHome(home);
        string Steps(string context) =>
            Path.Combine(home, "agy", "brain", context, ".system_generated", "steps");
        foreach (var context in new[] { "c", "other" })
        {
            Directory.CreateDirectory(Path.Combine(Steps(context), "2"));
            File.WriteAllBytes(Path.Combine(Steps(context), "2", "media_0.png"), [1, 2, 3]);
            File.WriteAllText(Path.Combine(Steps(context), "2", "output.txt"), "full text");
        }
        File.WriteAllBytes(Path.Combine(Steps("c"), "2", "other.png"), [1]);
        File.WriteAllText(Path.Combine(Steps("c"), "2", "output.txt.bak"), "copy");
        File.WriteAllText(Path.Combine(Steps("c"), "2", "output2.txt"), "copy");
        Directory.CreateDirectory(Path.Combine(Steps("c"), "5", "output.txt"));
        File.WriteAllBytes(Path.Combine(root, "outside.png"), [1]);
        Directory.CreateDirectory(Path.Combine(Steps("c"), "3"));
        File.CreateSymbolicLink(
            Path.Combine(Steps("c"), "3", "media_0.png"),
            Path.Combine(root, "outside.png")
        );
        Directory.CreateSymbolicLink(Path.Combine(Steps("c"), "4"), Path.Combine(Steps("c"), "2"));
        return home;
    }

    private static string ReadFileHook(string path, string conversation = "\"c\"") =>
        "{\"conversationId\":"
        + conversation
        + ",\"toolCall\":{\"args\":{\"Path\":"
        + JsonValue.Create(path).ToJsonString()
        + "},\"id\":\"a\",\"name\":\"read_file\"}}";

    [Fact]
    public async Task Guard_hook_and_policy_admit_read_file_only_for_this_contexts_offloaded_files()
    {
        using var temp = new TempDirectory();
        var home = MediaHome(temp.Path);
        var profile = new AntigravityProfile();
        var steps = home + "/agy/brain/c/.system_generated/steps";
        var allowed = steps + "/2/media_0.png";
        async Task Expect(string decision, string path)
        {
            Assert.Equal(decision, await GuardAsync(home, ReadFileHook(path)));
            var call = new JsonObject
            {
                ["name"] = "read_file",
                ["args"] = new JsonObject { ["Path"] = path },
            };
            Assert.Equal(decision == "allow", profile.PermitsNativeTool(call, home, "c"));
        }
        await Expect("allow", allowed);
        // Offloaded text follows the same rule as offloaded images.
        await Expect("allow", steps + "/2/output.txt");
        foreach (
            var denied in new[]
            {
                home + "/agy/brain/other/.system_generated/steps/2/output.txt",
                steps + "/2/output.txt.bak",
                steps + "/2/output2.txt",
                steps + "/2/Output.txt",
                steps + "/5/output.txt",
                steps + "/4/output.txt",
                steps + "/2/../2/output.txt",
                home + "/agy/brain/other/.system_generated/steps/2/media_0.png",
                steps + "/2/other.png",
                steps + "/3/media_0.png",
                steps + "/4/media_0.png",
                steps + "/2/../2/media_0.png",
                steps + "/./2/media_0.png",
                steps + "//2/media_0.png",
                steps + "/2/media_9.png",
                temp.Path + "/outside.png",
                "media_0.png",
            }
        )
            await Expect("deny", denied);

        // The name, path and context must be identified exactly once and without escapes.
        Assert.Equal("deny", await GuardAsync(home, ReadFileHook(allowed, "\"other\"")));
        Assert.Equal("deny", await GuardAsync(home, ReadFileHook(allowed, "null")));
        Assert.Equal(
            "deny",
            await GuardAsync(
                home,
                ReadFileHook(allowed)
                    .Replace(
                        "{\"conversationId\":\"c\",",
                        "{\"conversationId\":\"c\",\"conversationId\":\"c\","
                    )
            )
        );
        Assert.Equal(
            "deny",
            await GuardAsync(
                home,
                ReadFileHook(allowed).Replace("\"args\":{", "\"args\":{\"Path\":\"x\",")
            )
        );
        Assert.Equal(
            "deny",
            await GuardAsync(home, ReadFileHook(allowed).Replace("/agy/", "\\/agy\\/"))
        );
        Assert.Equal(
            "deny",
            await GuardAsync(
                home,
                "{\"conversationId\":\"c\",\"toolCall\":{\"args\":{\"x\":{\"Path\":"
                    + JsonValue.Create(allowed).ToJsonString()
                    + "}},\"name\":\"read_file\"}}"
            )
        );
        Assert.Equal(
            "deny",
            await GuardAsync(
                home,
                ReadFileHook(allowed).Replace("\"name\":\"read_file\"", "\"name\":\"run_command\"")
            )
        );
        // The policy requires the same path in both of agy's input fields, and the agy profile.
        Assert.False(
            profile.PermitsNativeTool(
                new JsonObject
                {
                    ["name"] = "read_file",
                    ["args"] = new JsonObject { ["Path"] = allowed },
                    ["rawInput"] = new JsonObject { ["Path"] = temp.Path + "/outside.png" },
                },
                home,
                "c"
            )
        );
        Assert.False(
            new ClaudeProfile().PermitsNativeTool(
                new JsonObject
                {
                    ["name"] = "read_file",
                    ["args"] = new JsonObject { ["Path"] = allowed },
                },
                home,
                "c"
            )
        );
    }

    [Fact]
    public async Task Guard_hook_decides_large_inputs_in_time_and_requires_single_fields()
    {
        using var temp = new TempDirectory();
        var home = MediaHome(temp.Path);
        var allowed = home + "/agy/brain/c/.system_generated/steps/2/media_0.png";
        async Task<string> Timed(string input)
        {
            var clock = System.Diagnostics.Stopwatch.StartNew();
            var decision = await GuardAsync(home, input);
            // agy allows a call whose hook outlasts its 10-second timeout.
            Assert.True(clock.Elapsed < TimeSpan.FromSeconds(5), clock.Elapsed.ToString());
            return decision;
        }
        // A padded path that would normalize to another file is refused, not timed out.
        Assert.Equal(
            "deny",
            await Timed(ReadFileHook("/etc" + new string('/', 1 << 20) + "/passwd"))
        );
        // Large context elsewhere in the input still lets the scanner identify the call.
        var large = ReadFileHook(allowed)
            .Replace(
                "{\"conversationId\"",
                "{\"lastUserInput\":\"" + new string('x', 8 << 20) + "\",\"conversationId\""
            );
        Assert.Equal("allow", await Timed(large));
        var oversized = ReadFileHook(allowed)
            .Replace(
                "{\"conversationId\"",
                "{\"lastUserInput\":\"" + new string('x', 17 << 20) + "\",\"conversationId\""
            );
        Assert.Equal("deny", await Timed(oversized));
        Assert.Equal(
            "deny",
            await GuardAsync(
                home,
                ReadFileHook(allowed)
                    .Replace(
                        "\"name\":\"read_file\"",
                        "\"name\":\"read_file\",\"name\":\"read_file\""
                    )
            )
        );
        Assert.Equal(
            "deny",
            await GuardAsync(
                home,
                ReadFileHook(allowed)
                    .Replace(
                        "\"name\":\"read_file\"",
                        "\"name\":\"mcp_foxwarm_read\",\"name\":\"read_file\""
                    )
            )
        );
    }

    [Fact]
    public async Task Admitted_read_file_of_offloaded_media_and_text_completes_the_turn()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        var home = Path.Combine(f.Main.Data, "state", "acp-runtime", "peer", "home");
        var steps = Path.Combine(home, "agy", "brain", "s", ".system_generated", "steps", "7");
        string? allowed = null;
        string? text = null;
        string? refused = null;
        await f.RunAsync(
            "look at the screenshot",
            async peer =>
            {
                await peer.OpenAsync("s");
                var prompt = await peer.NextAsync("session/prompt");
                Directory.CreateDirectory(steps);
                var media = Path.Combine(steps, "media_0.png");
                await File.WriteAllBytesAsync(media, [1, 2, 3]);
                var args = new JsonObject { ["Path"] = media };
                await peer.ToolCallAsync("s", "r1", "read_file", "pending", args: args);
                allowed = await peer.PermissionAsync("s", "r1", "read_file", args);
                await peer.ToolCallAsync("s", "r1", "read_file", "completed", true, args);
                var output = Path.Combine(steps, "output.txt");
                await File.WriteAllTextAsync(output, "full text");
                var textArgs = new JsonObject { ["Path"] = output };
                await peer.ToolCallAsync("s", "t1", "read_file", "pending", args: textArgs);
                text = await peer.PermissionAsync("s", "t1", "read_file", textArgs);
                await peer.ToolCallAsync("s", "t1", "read_file", "completed", true, textArgs);
                var outside = new JsonObject
                {
                    ["Path"] = Path.Combine(home, "config", "hooks.json"),
                };
                refused = await peer.PermissionAsync("s", "r2", "read_file", outside);
                await peer.ToolCallAsync("s", "r2", "read_file", "failed", args: outside);
                await peer.ChunkAsync("s", "I see it.");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.Equal("allow", allowed);
        Assert.Equal("allow", text);
        Assert.Equal("deny", refused);
        Assert.Equal("complete", f.Checkpoint["status"]!.GetValue<string>());
        // Only the refused call is recorded; the admitted read belongs to the agent's context.
        Assert.Equal(
            ["r2"],
            f.Owner.Entry.Snapshot()
                .History.Materialize()
                .Where(row =>
                    SessionWait.Text(row["__meta"]?["runtimeObservation"]) == "native_tool"
                )
                .Select(row => row["__meta"]!["detail"]!["id"]!.GetValue<string>())
        );

        // The same read completed on another path stops the turn as before.
        await f.RunAsync(
            "again",
            async peer =>
            {
                await peer.OpenAsync();
                await peer.NextAsync("session/prompt");
                var args = new JsonObject { ["Path"] = Path.Combine(home, "config", "hooks.json") };
                await peer.ToolCallAsync("s", "r3", "read_file", "completed", args: args);
                await peer.NextAsync("session/cancel");
            }
        );
        Assert.Contains("ran its own tool read_file", f.Failure);
    }
}
