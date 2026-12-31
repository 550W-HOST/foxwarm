using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using ScriptFixture = Foxwarm.Tests.MainToolScriptTests.Fixture;

namespace Foxwarm.Tests;

// A native Session hears of Node and cwd changes made outside its own tool calls once, in the
// settings notice of its next request; its own changes reach it only in their tool results.
public sealed class PlacementNoticeTests
{
    private const string Notice = "kind=\"session-settings-changed\"";

    // Every string in a request's input, decoded.
    private static string Strings(JsonNode? node) =>
        node switch
        {
            JsonObject obj => string.Join("\n", obj.Select(pair => Strings(pair.Value))),
            JsonArray array => string.Join("\n", array.Select(Strings)),
            JsonValue value when value.TryGetValue<string>(out var text) => text,
            _ => "",
        };

    private static JsonObject Call(string id, string name, JsonObject args) =>
        new()
        {
            ["type"] = "function_call",
            ["call_id"] = id,
            ["name"] = name,
            ["arguments"] = args.ToJsonString(),
        };

    private static JsonObject Text(string text) =>
        new()
        {
            ["type"] = "message",
            ["role"] = "assistant",
            ["content"] = new JsonArray(
                new JsonObject { ["type"] = "output_text", ["text"] = text }
            ),
        };

    private static Task Respond(System.Net.Sockets.NetworkStream stream, JsonObject output) =>
        LoopbackResponsesServer.WriteResponseAsync(
            stream,
            200,
            "text/event-stream",
            Encoding.UTF8.GetBytes(
                "data: "
                    + new JsonObject
                    {
                        ["type"] = "response.completed",
                        ["response"] = new JsonObject { ["output"] = new JsonArray(output) },
                    }.ToJsonString()
                    + "\n\n"
            )
        );

    private static int Count(string text, string value)
    {
        var count = 0;
        for (var at = text.IndexOf(value); at >= 0; at = text.IndexOf(value, at + 1))
            count++;
        return count;
    }

    [Fact]
    public async Task Outside_changes_are_announced_once_and_own_changes_are_not()
    {
        var inputs = new List<string>();
        string? own = null;
        Func<int, JsonObject> reply = _ => Text("done");
        await using var peer = new ScriptedResponsesSequenceServer(
            5,
            async (index, stream, request) =>
            {
                inputs.Add(Strings(JsonNode.Parse(request.Body)!["input"]));
                await Respond(stream, reply(index));
            }
        );
        await using var f = await ScriptFixture.Create(
            suppliedOptions: new ResponsesClientOptions(peer.BaseUri, "wire", "a", "", "", 713)
        );
        var owner = f.Owner;
        async Task Turn(string text)
        {
            await owner.Entry.SaveLane.AdmitAsync(
                new QueueItem(
                    QueueItemType.User,
                    SessionBoundary.ChannelInput([new JsonObject { ["text"] = text }], "webui"),
                    OpenFields: new JsonObject { ["userInput"] = true }
                ),
                SaveKind.BestEffort
            );
            await owner
                .Registry.Runner.ProcessQueueAsync(owner.Id)
                .WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        }
        var outside = Path.Combine(f.Work, "outside");
        own = Path.Combine(f.Work, "own");
        Directory.CreateDirectory(outside);
        Directory.CreateDirectory(own);

        // The first request sets the baseline.
        await Turn("first");
        Assert.Equal(0, Count(inputs[0], Notice));

        // A cwd set in the WebUI is announced at the next request. The model then changes the
        // cwd with exec and selects a Node itself; both reach it only in their tool results.
        await owner.UpdateCwdAsync(outside);
        reply = index =>
            index switch
            {
                1 => Call(
                    "c1",
                    "exec",
                    new JsonObject
                    {
                        ["command"] = "true",
                        ["cwd"] = own,
                        ["summary"] = "Change directory",
                    }
                ),
                2 => Call(
                    "c2",
                    "ctl",
                    new JsonObject
                    {
                        ["command"] = "node select master",
                        ["summary"] = "Select master",
                    }
                ),
                _ => Text("done"),
            };
        await Turn("second");
        Assert.Equal(1, Count(inputs[1], Notice));
        Assert.Contains($"oldCwd=\"\" newCwd=\"{outside}\"", inputs[1]);
        Assert.Contains("SESSION CWD CHANGED", inputs[2]);
        Assert.Equal(1, Count(inputs[2], Notice));
        Assert.Equal(1, Count(inputs[3], Notice));
        Assert.Null(owner.Entry.Snapshot().AuthorityEnvelope["cwd"]);

        // A Node switch that keeps a cwd set elsewhere gives one row with both changes.
        await owner.UpdateCwdAsync(outside);
        await owner.Entry.SaveLane.CommitNodeAsync("other-node", clearCwd: false);
        reply = _ => Text("done");
        await Turn("third");
        Assert.Equal(2, Count(inputs[4], Notice));
        var last = inputs[4][inputs[4].LastIndexOf(Notice)..];
        Assert.Contains("oldNode=\"master\" newNode=\"other-node\"", last);
        Assert.Contains($"oldCwd=\"\" newCwd=\"{outside}\"", last);
        var baseline = owner.Entry.Snapshot().Meta["lastEffectiveRequest"]!;
        Assert.Equal("other-node", baseline["nodeId"]!.GetValue<string>());
        Assert.Equal(outside, baseline["cwd"]!.GetValue<string>());
    }

    [Fact]
    public void A_baseline_without_cwd_adopts_the_cwd_silently()
    {
        var legacy = EffectiveRequestSelection.Read(
            new JsonObject
            {
                ["modelId"] = "a/wire",
                ["nodeId"] = "master",
                ["effort"] = "high",
            }
        );
        Assert.Null(legacy!.Cwd);
        var current = new EffectiveRequestSelection("a/wire", "master", "high", null, "/x");
        Assert.Null(current.Notice(legacy, false, masterNode: true));
        Assert.NotNull(current.Notice(legacy with { Cwd = "" }, false, masterNode: true));
        Assert.Equal("/x", EffectiveRequestSelection.Read(current.ToJson())!.Cwd);
    }

    // One Session against a scripted Responses server; `Reply` answers each request by index.
    private sealed class Harness : IAsyncDisposable
    {
        internal readonly List<string> Inputs = [];
        internal Func<int, Task<JsonObject>> Reply = _ => Task.FromResult(Text("done"));
        internal ScriptedResponsesSequenceServer Peer = null!;
        internal ScriptFixture F = null!;

        internal static async Task<Harness> Create(int requests)
        {
            var h = new Harness();
            h.Peer = new ScriptedResponsesSequenceServer(
                requests,
                async (index, stream, request) =>
                {
                    h.Inputs.Add(Strings(JsonNode.Parse(request.Body)!["input"]));
                    await Respond(stream, await h.Reply(index));
                }
            );
            h.F = await ScriptFixture.Create(
                suppliedOptions: new ResponsesClientOptions(
                    h.Peer.BaseUri,
                    "wire",
                    "a",
                    "",
                    "",
                    713
                )
            );
            return h;
        }

        internal SessionOwner Owner => F.Owner;

        internal string Directory(string name)
        {
            var path = Path.Combine(F.Work, name);
            System.IO.Directory.CreateDirectory(path);
            return path;
        }

        internal async Task Turn(string text, SessionOwner? session = null)
        {
            var owner = session ?? Owner;
            await owner.Entry.SaveLane.AdmitAsync(
                new QueueItem(
                    QueueItemType.User,
                    SessionBoundary.ChannelInput([new JsonObject { ["text"] = text }], "webui"),
                    OpenFields: new JsonObject { ["userInput"] = true }
                ),
                SaveKind.BestEffort
            );
            await owner
                .Registry.Runner.ProcessQueueAsync(owner.Id)
                .WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Null(owner.Entry.LastBackgroundProcessorFailure);
        }

        public async ValueTask DisposeAsync()
        {
            await F.DisposeAsync();
            await Peer.DisposeAsync();
        }
    }

    private static JsonObject Exec(string id, string cwd) =>
        Call(
            id,
            "exec",
            new JsonObject
            {
                ["command"] = "true",
                ["cwd"] = cwd,
                ["summary"] = "Change directory",
            }
        );

    [Fact]
    public async Task An_own_cwd_change_does_not_swallow_an_outside_Node_change()
    {
        await using var h = await Harness.Create(4);
        await h.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        await h.Turn("first");
        var own = h.Directory("own");
        // The user switches Node while the model's request is out; the model then sets a cwd.
        h.Reply = async index =>
        {
            if (index != 1)
                return Text("done");
            await h.Owner.Entry.SaveLane.CommitNodeAsync("master", clearCwd: false);
            return Exec("c1", own);
        };
        await h.Turn("second");
        Assert.Contains("SESSION CWD CHANGED", h.Inputs[2]);
        var notice = h.Inputs[2][h.Inputs[2].LastIndexOf(Notice)..];
        Assert.Contains("oldNode=\"other-node\" newNode=\"master\"", notice);
        Assert.DoesNotContain("newCwd", notice);
    }

    [Fact]
    public async Task Unattended_changes_are_announced_with_the_exact_cwd()
    {
        await using var h = await Harness.Create(2);
        await h.Owner.Entry.SaveLane.CommitNodeAsync("other-node");
        await h.Turn("first");
        // A webhook handler selects a Node; no model reads its tool result.
        var outcome = await h.F.Manager.RunWebhookScriptAsync(
            h.Owner.Id,
            new JsonObject
            {
                ["code"] =
                    "return call_tool('ctl', {'command': 'node select master', 'summary': 'Select'})",
            },
            "hook",
            CancellationToken.None
        );
        Assert.True(h.F.Manager.CurrentNode(h.Owner) == "master", outcome?.ToJsonString());
        // A cwd whose name has two spaces keeps them in the notice.
        var spaced = h.Directory("two  spaces");
        await h.Owner.UpdateCwdAsync(spaced);
        await h.Turn("second");
        Assert.Equal(1, Count(h.Inputs[1], Notice));
        Assert.Contains("oldNode=\"other-node\" newNode=\"master\"", h.Inputs[1]);
        Assert.Contains($"oldCwd=\"\" newCwd=\"{spaced}\"", h.Inputs[1]);
    }

    [Fact]
    public async Task A_child_created_with_a_cwd_names_it_from_its_opening_rows()
    {
        await using var h = await Harness.Create(2);
        var fromAgent = h.Directory("from-agent");
        var fromCreate = h.Directory("from-create");
        await h.F.Manager.SetAgentDefaultPlacementAsync("main", false, null, true, fromAgent);
        var plain = await h.F.Manager.CreateUserChildAsync("main", "plain", h.Owner.Id);
        Assert.Equal(fromAgent, plain.BuildDto()["cwd"]?.GetValue<string>());

        // The chosen directory replaces the Agent's from creation: the boundary and the first
        // request name it, with no settings notice correcting an earlier one.
        var child = await h.F.Manager.CreateUserChildAsync(
            "main",
            "chosen",
            h.Owner.Id,
            initialCwd: fromCreate
        );
        Assert.Equal(fromCreate, child.BuildDto()["cwd"]?.GetValue<string>());
        await h.Turn("first", child);
        Assert.Contains("event=\"user-child-created\"", h.Inputs[0]);
        Assert.Contains($"cwd=\"{fromCreate}\"", h.Inputs[0]);
        Assert.DoesNotContain(fromAgent, h.Inputs[0]);
        Assert.Equal(0, Count(h.Inputs[0], Notice));

        // So does a child an Agent creates with its tool.
        var tools = new Foxwarm.Tools.SessionToolExecutor(
            h.F.Manager.AgentWorkspace("main"),
            h.Owner,
            h.F.Manager,
            h.F.Manager.ToolRegistry
        );
        tools.BeginTurn();
        var created = await tools.ExecuteAsync(
            new JsonObject
            {
                ["id"] = "create",
                ["name"] = "create_child_session",
                ["args"] = new JsonObject { ["suffix"] = "tool", ["cwd"] = fromCreate },
            },
            default
        );
        await h.Turn("first", h.F.Manager.Find(created!["sessionId"]!.GetValue<string>()));
        Assert.Contains($"cwd=\"{fromCreate}\"", h.Inputs[1]);
        Assert.DoesNotContain(fromAgent, h.Inputs[1]);
        Assert.Equal(0, Count(h.Inputs[1], Notice));
    }

    [Fact]
    public async Task Clear_drops_the_native_cwd_baseline()
    {
        await using var h = await Harness.Create(2);
        await h.Turn("first");
        Assert.True((await h.F.Manager.ClearAsync(h.Owner)).Cleared);
        var cwd = h.Directory("after-clear");
        await h.Owner.UpdateCwdAsync(cwd);
        await h.Turn("second");
        // The new context learns the cwd from its opening tag only.
        Assert.Equal(0, Count(h.Inputs[1], Notice));
        Assert.Contains($"cwd=\"{cwd}\"", h.Inputs[1]);
        Assert.Equal(
            cwd,
            h.Owner.Entry.Snapshot().Meta["lastEffectiveRequest"]!["cwd"]!.GetValue<string>()
        );
    }
}
