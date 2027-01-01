using System.Text.Json.Nodes;
using Foxwarm.Proposals;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

// Whole reviews of real turns: which file a note about a project file means.
[Trait("Backend", "neutral")]
public sealed class ReviewPlacementTests : IDisposable
{
    private readonly string temp = Directory.CreateTempSubdirectory("foxwarm-review-").FullName;

    public void Dispose() => Directory.Delete(temp, true);

    private string Folder(string name)
    {
        var path = Path.Combine(temp, name);
        Directory.CreateDirectory(Path.Combine(path, "docs"));
        File.WriteAllText(Path.Combine(path, "docs", "site.md"), "original\n");
        return path;
    }

    // One turn with these calls, then a review that proposes a note for each file. The model gives
    // up the refused ones when its answer comes back.
    private static async Task<(string Repair, ProposalTarget[] Filed)> Review(
        string? cwd,
        Func<ExternalChannelFixture, (string Name, JsonObject Args)[]> calls,
        Func<ExternalChannelFixture, string[]> files,
        Func<ExternalChannelFixture, string> kept,
        Func<ExternalChannelFixture, Task>? during = null
    )
    {
        ExternalChannelFixture f = null!;
        var repair = "";
        // Two more than expected: a wrongly refused file is asked for again.
        await using var server = new ScriptedResponsesSequenceServer(
            6,
            async (index, stream, request) =>
            {
                JsonNode? Answer(params string[] paths) =>
                    ExternalChannelFixture.Output(
                        "```json\n"
                            + new JsonObject
                            {
                                ["proposals"] = new JsonArray(
                                    paths
                                        .Select(path =>
                                            (JsonNode?)
                                                new JsonObject
                                                {
                                                    ["kind"] = "note",
                                                    ["target"] = new JsonObject
                                                    {
                                                        ["agent"] = "main",
                                                        ["file"] = path,
                                                    },
                                                    ["rule"] = "Correct " + path,
                                                    ["reason"] = "It is old.",
                                                    ["basis"] = "repeated",
                                                    ["evidence"] = new JsonArray("msg#1", "msg#4"),
                                                }
                                        )
                                        .ToArray()
                                ),
                            }.ToJsonString()
                            + "\n```"
                    );
                if (index == 2 && during is not null)
                    await during(f);
                if (index == 3)
                    repair = JsonNode
                        .Parse(request.Body)!["input"]!
                        .AsArray()[^1]!
                        .ToJsonString();
                var output = index switch
                {
                    0 => new JsonArray(
                        calls(f)
                            .Select(
                                (call, order) =>
                                    (JsonNode?)
                                        new JsonObject
                                        {
                                            ["type"] = "function_call",
                                            ["call_id"] = "c" + order,
                                            ["name"] = call.Name,
                                            ["arguments"] = call.Args.ToJsonString(),
                                        }
                            )
                            .ToArray()
                    ),
                    1 => new JsonArray(ExternalChannelFixture.Output("Done.")),
                    2 => new JsonArray(Answer(files(f))),
                    _ => new JsonArray(Answer(kept(f))),
                };
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    ExternalChannelFixture.Complete(output)
                );
            }
        );
        f = await ExternalChannelFixture.CreateAsync(
            new JsonObject { ["alpha"] = ExternalChannelFixture.Channel() },
            server.BaseUri
        );
        await using var disposal = f;
        if (cwd is not null)
            await f.Owner.UpdateCwdAsync(cwd);
        await f.Owner.Registry.Ingress.EnqueueAsync(f.Owner.Id, QueueItem.UserText("Go."));
        await f.Owner.StartProcessing().WaitAsync(TimeSpan.FromSeconds(40));
        Assert.Equal(4, f.Owner.Archive.EffectiveLastMessageSeq());
        var service = f.Manager.Proposals;
        var summary = await service.RunReviewAsync(
            f.Owner,
            service.ResolveRange(f.Owner, null)!,
            default
        );
        Assert.Contains("1 new proposal", summary);
        return (
            repair,
            service
                .Store.List(["main"], [ProposalStatuses.Open])
                .Select(proposal => proposal.Draft.Target)
                .ToArray()
        );
    }

    [Fact(Timeout = 60_000)]
    public async Task A_long_command_of_a_script_changes_files_where_it_ran()
    {
        var (site, alt) = (Folder("site"), Folder("alt"));
        var command = "echo " + new string('v', 100) + " && echo changed > docs/site.md";
        var changed = Path.Combine(alt, "docs", "site.md");
        var (repair, filed) = await Review(
            site,
            _ =>
                [
                    (
                        "run_script",
                        new()
                        {
                            ["summary"] = "Write.",
                            ["code"] =
                                $"call_tool('exec', {{'summary': 'w', 'cwd': '{alt}', 'command': '{command}'}})\ncall_tool('exec', {{'summary': 'p', 'command': 'pwd'}})",
                        }
                    ),
                ],
            _ => [changed, "docs/site.md"],
            _ => "docs/site.md"
        );
        Assert.Equal("changed\n", await File.ReadAllTextAsync(changed));
        Assert.Equal("original\n", await File.ReadAllTextAsync(Path.Combine(site, "docs", "site.md")));
        Assert.Contains($"{changed} was edited", repair);
        Assert.DoesNotContain("docs/site.md was edited", repair.Replace(changed, ""));
        var target = Assert.Single(filed);
        Assert.Equal(("docs/site.md", site), (target.File, target.Root));
    }

    [Fact(Timeout = 60_000)]
    public async Task A_Session_without_a_directory_names_files_of_the_default_one()
    {
        var folder = "";
        var (repair, filed) = await Review(
            null,
            f =>
            {
                folder = f.Manager.AgentDirectory("main");
                File.WriteAllText(Path.Combine(folder, "other.md"), "other\n");
                return
                [
                    (
                        "write",
                        new() { ["filePath"] = Path.Combine(folder, "guide.md"), ["content"] = "guide\n" }
                    ),
                ];
            },
            _ => ["guide.md", "other.md"],
            _ => "other.md"
        );
        Assert.Contains("guide.md was edited", repair);
        Assert.DoesNotContain("other.md was", repair);
        var target = Assert.Single(filed);
        Assert.Equal(("other.md", folder), (target.File, target.Root));
    }

    [Fact(Timeout = 60_000)]
    public async Task A_review_keeps_its_directory_when_the_Session_moves()
    {
        var (site, alt) = (Folder("site"), Folder("alt"));
        await File.WriteAllTextAsync(Path.Combine(alt, "only-in-alt.md"), "alt\n");
        await File.WriteAllTextAsync(Path.Combine(site, "only-in-site.md"), "site\n");
        var (repair, filed) = await Review(
            site,
            _ => [("exec", new() { ["summary"] = "Look.", ["command"] = "pwd" })],
            _ => ["only-in-alt.md", "only-in-site.md"],
            _ => "only-in-site.md",
            f => f.Owner.UpdateCwdAsync(alt)
        );
        Assert.Contains("only-in-alt.md was not found", repair);
        Assert.DoesNotContain("only-in-site.md was", repair);
        var target = Assert.Single(filed);
        Assert.Equal(("only-in-site.md", site), (target.File, target.Root));
    }
}
