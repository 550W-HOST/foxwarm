using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class AcpRuntimeTests
{
    private static JsonObject Options(string current = "a", string? level = null) =>
        new()
        {
            ["sessionId"] = "current",
            ["configOptions"] = new JsonArray(
                new JsonObject
                {
                    ["id"] = "family",
                    ["name"] = "Model",
                    ["type"] = "select",
                    ["category"] = "model",
                    ["currentValue"] = current,
                    ["options"] = new JsonArray(
                        new JsonObject
                        {
                            ["group"] = "may",
                            ["name"] = "May",
                            ["options"] = new JsonArray(
                                new JsonObject { ["name"] = "First", ["value"] = "a" },
                                new JsonObject
                                {
                                    ["name"] = "Second",
                                    ["value"] = "b",
                                    ["_meta"] = "private",
                                }
                            ),
                        }
                    ),
                },
                new JsonObject
                {
                    ["id"] = "effort",
                    ["name"] = "Effort",
                    ["type"] = "select",
                    ["category"] = "thought_level",
                    ["currentValue"] = level ?? "default",
                    ["options"] = new JsonArray(
                        new JsonObject { ["name"] = "Default", ["value"] = "default" },
                        new JsonObject
                        {
                            ["name"] = "Other",
                            ["value"] = current == "a" ? "light" : "deep",
                        }
                    ),
                },
                new JsonObject
                {
                    ["id"] = "mode",
                    ["name"] = "Mode",
                    ["category"] = "mode",
                    ["type"] = "select",
                    ["currentValue"] = "default",
                    ["options"] = new JsonArray(
                        new JsonObject { ["name"] = "Plan", ["value"] = "plan" }
                    ),
                }
            ),
        };

    private static async Task OpenOptionsAsync(
        AcpPeerConnection peer,
        bool resume = true,
        JsonObject? options = null
    )
    {
        await peer.RespondAsync(
            await peer.NextAsync("initialize"),
            AcpPeerConnection.Initialized()
        );
        var request = await peer.NextAsync(resume ? "session/resume" : "session/new");
        Assert.Null(request["params"]!["configOptions"]);
        await (await peer.ConnectAsync(request)).ListToolsAsync();
        await peer.RespondAsync(request, options ?? Options());
    }

    private static async Task<JsonObject> ReceiveSelectionAsync(
        AcpPeerConnection peer,
        string id,
        string value
    )
    {
        var set = await peer.NextAsync("session/set_config_option");
        var parameters = set["params"]!.AsObject();
        Assert.Equal("current", SessionWait.Text(parameters["sessionId"]));
        Assert.Equal(id, SessionWait.Text(parameters["configId"]));
        Assert.Equal(value, SessionWait.Text(parameters["value"]));
        return set;
    }

    private static Task SelectAsync(AcpRuntimeFixture f, string field, string? value) =>
        f.Owner.Entry.SaveLane.CommitSettingsAsync(
            new JsonObject { ["acpSelection"] = new JsonObject { [field] = value } },
            f.Main.Manager.Models
        );

    [Fact]
    public async Task Model_changes_replace_effort_choices_and_follow_the_next_process_even_after_clear()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await Assert.ThrowsAsync<InvalidDataException>(() => SelectAsync(f, "model", "a"));
        await f.RunAsync(
            "discover",
            async peer =>
            {
                await OpenOptionsAsync(peer, false);
                var prompt = await peer.NextAsync("session/prompt");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        var options = f.Owner.BuildDto()["externalRuntime"]!["configOptions"]!;
        Assert.Null(f.Checkpoint["configOptions"]); // Closed version-2 checkpoint schema.
        Assert.Equal("May", SessionWait.Text(options["model"]!["options"]![1]!["group"]));
        Assert.DoesNotContain("private", options.ToJsonString());
        Assert.DoesNotContain("plan", options.ToJsonString());
        Assert.Null(
            f.Main.Manager.CatalogPresentations([f.Owner.Id], false)[0]["externalRuntime"]![
                "configOptions"
            ]
        );
        await Assert.ThrowsAsync<InvalidDataException>(() => SelectAsync(f, "mode", "plan"));
        await Assert.ThrowsAsync<InvalidDataException>(() => SelectAsync(f, "model", "hidden"));
        await SelectAsync(f, "thoughtLevel", "light");
        await SelectAsync(f, "model", "a");
        var pinned = f.Owner.BuildDto()["externalRuntime"]!;
        Assert.Null(pinned["pendingModel"]);
        Assert.Equal("light", SessionWait.Text(pinned["selection"]!["thoughtLevel"]));
        await SelectAsync(f, "model", "b");
        var pending = f.Owner.BuildDto()["externalRuntime"]!;
        Assert.True(pending["pendingModel"]!.GetValue<bool>());
        Assert.Equal("a", SessionWait.Text(pending["model"]));
        Assert.Null(pending["selection"]!["thoughtLevel"]);
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            SelectAsync(f, "thoughtLevel", "light")
        );
        await f.RunAsync(
            "switch",
            async peer =>
            {
                await OpenOptionsAsync(peer);
                await peer.RespondAsync(
                    await ReceiveSelectionAsync(peer, "family", "b"),
                    Options("b")
                );
                var prompt = await peer.NextAsync("session/prompt");
                // A selection saved during the prompt survives the driver's subsequent checkpoint.
                await SelectAsync(f, "thoughtLevel", "deep");
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Null(f.Failure);
        Assert.True(
            f.Owner.BuildDto()["externalRuntime"]!["pendingThoughtLevel"]!.GetValue<bool>()
        );
        async Task Apply(AcpPeerConnection peer, bool resume)
        {
            await OpenOptionsAsync(peer, resume);
            await peer.RespondAsync(await ReceiveSelectionAsync(peer, "family", "b"), Options("b"));
            await peer.RespondAsync(
                await ReceiveSelectionAsync(peer, "effort", "deep"),
                Options("b", "deep")
            );
            var prompt = await peer.NextAsync("session/prompt");
            await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
        }
        await f.RunAsync("resume", peer => Apply(peer, true));
        Assert.Null(f.Failure);
        Assert.Null(f.Owner.BuildDto()["externalRuntime"]!["pendingThoughtLevel"]);
        Assert.Null(f.Checkpoint["appliedSelection"]);
        // A version-2 Main predating the controls preserves unknown envelope fields on
        // Clear, but replaces the checkpoint and rotates the cache key.
        var olderClear = SessionAuthorityCodec.PrepareState(
            f.Owner.Entry.Snapshot(),
            f.Owner.Id,
            "main",
            null
        );
        olderClear["externalRuntime"] = ExternalRuntimeState.NewCheckpoint("peer");
        olderClear["promptCacheKey"] = "rotated";
        ExternalRuntimeState.ValidateAuthority(olderClear);
        Assert.Null(olderClear["acpControls"]);
        Assert.Equal("b", SessionWait.Text(olderClear["acpSelection"]!["model"]));
        Assert.True((await f.Main.Manager.ClearAsync(f.Owner)).Cleared);
        Assert.Null(f.Owner.BuildDto()["externalRuntime"]!["configOptions"]);
        await f.RunAsync("fresh", peer => Apply(peer, false));
        Assert.Null(f.Failure);
        Assert.Equal("deep", SessionWait.Text(f.Checkpoint["thoughtLevel"]));
        // Nothing to set when the resumed process already reports the requested values.
        await f.RunAsync(
            "retained",
            async peer =>
            {
                await OpenOptionsAsync(peer, options: Options("b", "deep"));
                await peer.RespondAsync(
                    await peer.NextAsync("session/prompt"),
                    AcpPeerConnection.EndTurn()
                );
            }
        );
        Assert.Null(f.Failure);

        Assert.True((await f.Main.Manager.ClearAsync(f.Owner)).Cleared);
        await f.RunAsync(
            "retired after clear",
            async peer =>
            {
                var options = Options();
                options["configOptions"]![0]!["options"]![0]!["options"]!.AsArray().RemoveAt(1);
                await OpenOptionsAsync(peer, false, options);
                Assert.True(await peer.ClosedAsync());
            }
        );
        Assert.Contains("Continue", f.Failure);
        Assert.Equal("new", SessionWait.Text(f.Checkpoint["status"]));
        Assert.Null(f.Checkpoint["sessionId"]);
        Assert.True(f.Owner.BuildDto()["externalRuntime"]!["canContinue"]!.GetValue<bool>());
        await SelectAsync(f, "model", "a");
        await f.RunAsync(
            null,
            async peer =>
            {
                await OpenOptionsAsync(peer, false);
                var prompt = await peer.NextAsync("session/prompt");
                Assert.Contains("retired after clear", prompt.ToJsonString());
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Equal("complete", SessionWait.Text(f.Checkpoint["status"]));
    }

    [Fact]
    public async Task A_rejected_or_stale_selection_preserves_the_frontier_and_can_be_cleared()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.RunAsync(
            "first",
            async peer =>
            {
                await OpenOptionsAsync(peer, false);
                await peer.RespondAsync(
                    await peer.NextAsync("session/prompt"),
                    AcpPeerConnection.EndTurn()
                );
            }
        );
        await SelectAsync(f, "model", "b");
        var frontier = SessionWait.Number(f.Checkpoint["submittedThroughSeq"]);
        foreach (var failure in new[] { "rejected", "ignored", "missing" })
        {
            var failures = f.Owner.Entry.BackgroundProcessorFailureCount;
            await f.RunAsync(
                failure == "rejected" ? "kept input" : null,
                async peer =>
                {
                    await OpenOptionsAsync(
                        peer,
                        options: failure == "missing" ? new JsonObject() : Options()
                    );
                    if (failure != "missing")
                    {
                        var set = await ReceiveSelectionAsync(peer, "family", "b");
                        if (failure == "rejected")
                            await peer.ErrorAsync(set, -32602, "unavailable");
                        else
                            await peer.RespondAsync(set, Options());
                    }
                    Assert.True(await peer.ClosedAsync());
                }
            );
            Assert.Equal(failures + 1, f.Owner.Entry.BackgroundProcessorFailureCount);
            Assert.Contains("Continue", f.Failure);
            Assert.Equal(frontier, SessionWait.Number(f.Checkpoint["submittedThroughSeq"]));
            Assert.True(f.Owner.BuildDto()["externalRuntime"]!["canContinue"]!.GetValue<bool>());
        }
        Assert.Empty(f.Owner.BuildDto()["externalRuntime"]!["configOptions"]!.AsObject());
        Assert.True(f.Owner.BuildDto()["externalRuntime"]!["pendingModel"]!.GetValue<bool>());
        await SelectAsync(f, "model", null);
        await f.RunAsync(
            null,
            async peer =>
            {
                await OpenOptionsAsync(peer, options: new JsonObject());
                var prompt = await peer.NextAsync("session/prompt");
                Assert.Contains("kept input", prompt.ToJsonString());
                await peer.RespondAsync(prompt, AcpPeerConnection.EndTurn());
            }
        );
        Assert.Equal("complete", SessionWait.Text(f.Checkpoint["status"]));
        Assert.True(SessionWait.Number(f.Checkpoint["submittedThroughSeq"]) > frontier);
        Assert.False(f.Owner.BuildDto()["externalRuntime"]!["canContinue"]!.GetValue<bool>());
        Assert.Empty(f.Owner.BuildDto()["externalRuntime"]!["configOptions"]!.AsObject());
    }

    [Fact]
    public async Task Live_context_and_cost_survive_interruption_and_turn_counts_are_replaced_as_a_unit()
    {
        await using var f = await AcpRuntimeFixture.CreateAsync();
        await f.RunAsync(
            "first",
            async peer =>
            {
                await OpenOptionsAsync(peer, false);
                var prompt = await peer.NextAsync("session/prompt");
                var update = Options("b");
                update["sessionUpdate"] = "config_option_update";
                await peer.UpdateAsync("current", update);
                foreach (var amount in new[] { 5, 8 })
                    await peer.UpdateAsync(
                        "current",
                        new JsonObject
                        {
                            ["sessionUpdate"] = "usage_update",
                            ["used"] = 300,
                            ["size"] = 800,
                            ["cost"] = new JsonObject
                            {
                                ["amount"] = amount,
                                ["currency"] = "credits",
                                ["_meta"] = "ignored",
                            },
                        }
                    );
                // A reply to a later request fences processing of both preceding notifications.
                await peer.RequestAsync("ping", new JsonObject());
                var live = f.Owner.BuildDto();
                Assert.Equal(800, SessionWait.Number(live["contextLimit"]));
                Assert.Equal(
                    "b",
                    SessionWait.Text(
                        live["externalRuntime"]!["configOptions"]!["model"]!["currentValue"]
                    )
                );
                Assert.Null(live["tokenUsage"]!["cost"]);
                Assert.Equal(8, SessionWait.Number(f.Checkpoint["lastResult"]!["cost"]!["amount"]));
                await peer.ErrorAsync(prompt, -32603, "interrupted");
            }
        );
        Assert.Equal("interrupted", SessionWait.Text(f.Checkpoint["status"]));
        Assert.Equal(300, SessionWait.Number(f.Checkpoint["lastResult"]!["contextUsed"]));
        foreach (var reported in new[] { true, false })
        {
            await f.RunAsync(
                "next",
                async peer =>
                {
                    await OpenOptionsAsync(peer);
                    var prompt = await peer.NextAsync("session/prompt");
                    await peer.UpdateAsync(
                        "current",
                        new JsonObject
                        {
                            ["sessionUpdate"] = "usage_update",
                            ["used"] = 0,
                            ["size"] = 900,
                        }
                    );
                    var result = AcpPeerConnection.EndTurn(reported);
                    if (reported)
                    {
                        result["usage"]!["cachedReadTokens"] = 0;
                        result["usage"]!["thoughtTokens"] = 3;
                        result["usage"]!["_meta"] = "ignored";
                    }
                    await peer.RespondAsync(prompt, result);
                }
            );
            var last = f.Checkpoint["lastResult"]!;
            Assert.Equal("credits", SessionWait.Text(last["cost"]!["currency"]));
            Assert.Equal(0, SessionWait.Number(last["contextUsed"]));
            Assert.DoesNotContain("ignored", last.ToJsonString());
            if (reported)
            {
                Assert.Equal(0, SessionWait.Number(last["usage"]!["cachedReadTokens"]));
                Assert.Equal(3, SessionWait.Number(last["usage"]!["thoughtTokens"]));
            }
            else
                Assert.Null(last["usage"]);
        }
    }
}
