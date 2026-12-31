using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Foxwarm.Transfer;

namespace Foxwarm.Tests;

public sealed class AgentExportTests
{
    [Fact]
    public async Task Freeze_raises_the_source_marker_and_export_keeps_only_the_selected_metadata_floor()
    {
        using var temp = new TempDirectory();
        var source = Path.Combine(temp.Path, "source");
        var output = Path.Combine(temp.Path, "export");
        await using var host = await Host(source);
        var manager = host.Sessions;
        var catalog = manager.AgentMetadata;
        await catalog.CreateAsync("writer", rules: new JsonObject { ["script"] = "return []" });
        RunnableSkillTests.WriteSkill(Path.Combine(catalog.AgentRoot, "@skills"), "guide", "", entry: null);

        Assert.Equal(3, AgentCatalog.RequiredReaderLevel(catalog.MetadataSnapshot()));
        Assert.Equal(3, catalog.MinimumReaderVersion());
        await manager.ExportAgentAsync("writer", output, false, TimeSpan.Zero, default);
        Assert.False(Directory.Exists(Path.Combine(output, "agents", "@skills")));
        Assert.Equal(4, AgentCatalog.RequiredReaderLevel(catalog.MetadataSnapshot()));
        Assert.Equal(4, catalog.MinimumReaderVersion());
        Assert.Equal(3, (int?)JsonNode.Parse(File.ReadAllText(Path.Combine(output, "state", AgentCatalog.InstallationFileName)))?["minimumReaderVersion"]);

        await manager.UnfreezeAgentAsync("writer", default);
        Assert.Equal(3, AgentCatalog.RequiredReaderLevel(catalog.MetadataSnapshot()));
        Assert.Equal(4, catalog.MinimumReaderVersion());
    }

    [Fact]
    public async Task Display_name_and_description_round_trip_through_ctl_and_export()
    {
        using var temp = new TempDirectory();
        var source = Path.Combine(temp.Path, "source");
        var output = Path.Combine(temp.Path, "export");
        Directory.CreateDirectory(Path.Combine(source, "state"));
        await Models(source, new Uri("http://127.0.0.1:9/"));
        await using (var host = await Host(source))
        {
            var manager = host.Sessions;
            var admin = await manager.CreateNamedAsync("main", "operator", null, null);
            var tools = new SessionToolExecutor(
                new WorkspaceTools(manager.AgentDirectory("main")),
                admin,
                manager,
                manager.ToolRegistry
            );
            tools.BeginTurn();
            async Task<JsonNode?> Ctl(string command, JsonObject? values = null) =>
                await tools.ExecuteAsync(
                    new JsonObject
                    {
                        ["name"] = "ctl",
                        ["args"] = new JsonObject
                        {
                            ["command"] = command,
                            ["values"] = values ?? new JsonObject(),
                        },
                    },
                    default
                );

            var created = await Ctl(
                "agent create writer --display-name @name --description @description --no-create-main-session --temporary",
                new() { ["name"] = " Writer ", ["description"] = "Drafts posts.\nKeeps notes." }
            );
            Assert.Null(created.FailureMessage());
            Assert.Equal("Writer", manager.AgentDisplayName("writer"));
            Assert.Equal("Drafts posts.\nKeeps notes.", manager.AgentDescription("writer"));

            var updated = await Ctl(
                "agent update writer --display-name @name",
                new() { ["name"] = "Blog writer" }
            );
            Assert.Null(updated.FailureMessage());
            Assert.Equal("Blog writer", manager.AgentDisplayName("writer"));
            Assert.Equal("Drafts posts.\nKeeps notes.", manager.AgentDescription("writer"));

            var rejected = await Ctl(
                "agent update writer --display-name @name",
                new() { ["name"] = "Two\nlines" }
            );
            Assert.NotNull(rejected.FailureMessage());
            Assert.Equal("Blog writer", manager.AgentDisplayName("writer"));

            var list = manager.ListAgents(admin);
            var row = list["agents"]!.AsArray().Single(item => (string?)item!["id"] == "writer")!;
            Assert.Equal("Blog writer", (string?)row["displayName"]);
            Assert.Equal("Drafts posts.\nKeeps notes.", (string?)row["description"]);
            var main = list["agents"]!.AsArray().Single(item => (string?)item!["id"] == "main")!;
            Assert.False(main.AsObject().ContainsKey("displayName"));

            await manager.SetAgentDescriptionAsync("main", true, "Home", false, null);
            var cleared = await Ctl("agent update main --display-name @empty", new() { ["empty"] = "" });
            Assert.Null(cleared.FailureMessage());
            Assert.Null(manager.AgentDisplayName("main"));

            await manager.ExportAgentAsync("writer", output, false, TimeSpan.Zero, default);
        }
        await Models(output, new Uri("http://127.0.0.1:9/"));
        await using var target = await Host(output);
        Assert.True(target.Sessions.AgentCatalog.Temporary("writer"));
        Assert.Equal("Blog writer", target.Sessions.AgentDisplayName("writer"));
        Assert.Equal("Drafts posts.\nKeeps notes.", target.Sessions.AgentDescription("writer"));
    }

    private static async Task<MainHost> Host(string root)
    {
        var configuration = new ModelConfiguration(
            HostPaths.ForDataRoot(root, environment: _ => null)
        );
        var settings = (await HttpServerSettings.CaptureAsync(configuration, root)) with
        {
            BindAddress = "127.0.0.1",
            Port = 0,
        };
        var host = await MainHost.CreateAsync([], configuration, settings);
        await host.StartAsync();
        return host;
    }

    private static Task Models(string root, Uri url) =>
        File.WriteAllTextAsync(
            Path.Combine(root, "state", "models.yaml"),
            new JsonObject
            {
                ["default"] = "fixture/wire",
                ["providers"] = new JsonObject
                {
                    ["fixture"] = new JsonObject
                    {
                        ["providerType"] = "openai-responses",
                        ["baseUrl"] = url.ToString(),
                        ["models"] = new JsonArray("wire"),
                    },
                },
            }.ToJsonString()
        );

    [Fact]
    public async Task WebUI_reports_a_transfer_freeze_as_a_conflict_until_unfreeze()
    {
        using var temp = new TempDirectory();
        var root = Path.Combine(temp.Path, "source");
        await using var host = await Host(root);
        var manager = host.Sessions;
        await manager.CreateAgentAsync("writer", true);
        await manager.ExportAgentAsync(
            "writer",
            Path.Combine(temp.Path, "copy"),
            false,
            TimeSpan.FromSeconds(5),
            default
        );
        using var client = new HttpClient { BaseAddress = new Uri(host.App.Urls.Single()) };
        client.DefaultRequestHeaders.Authorization = new(
            "Bearer",
            File.ReadAllText(Path.Combine(root, "state", "token")).Trim()
        );
        const string sessions = "api/sessions";
        var path = sessions + "/" + Uri.EscapeDataString("writer/main");
        async Task Conflict(string route, object body)
        {
            using var response = await client.PostAsJsonAsync(route, body);
            Assert.Equal(HttpStatusCode.Conflict, response.StatusCode);
            var result = await response.Content.ReadFromJsonAsync<JsonObject>();
            Assert.Equal("agent_frozen", (string?)result!["code"]);
            Assert.False(string.IsNullOrWhiteSpace((string?)result["error"]));
        }
        var create = new { agentId = "writer", sessionId = "new-session" };
        await Conflict(sessions, create);
        await Conflict(path + "/children", new { suffix = "child" });
        await Conflict(path + "/fork", new { suffix = "fork" });
        await Conflict(path + "/message", new { text = "unavailable" });
        await Conflict(path + "/message", new { text = "/fork" });
        await manager.UnfreezeAgentAsync("writer", default);
        using var resumed = await client.PostAsJsonAsync(sessions, create);
        Assert.Equal(HttpStatusCode.OK, resumed.StatusCode);
    }

    [Fact]
    public async Task Direct_export_rejects_a_linked_Agent_root()
    {
        if (OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var source = Path.Combine(temp.Path, "source");
        var output = Path.Combine(temp.Path, "output");
        await using var host = await Host(source);
        var agent = host.Sessions.AgentDirectory("main");
        var target = Path.Combine(temp.Path, "outside");
        Directory.CreateDirectory(agent);
        Directory.Move(agent, target);
        Directory.CreateSymbolicLink(agent, target);

        var error = await Assert.ThrowsAsync<IOException>(() =>
            host.Sessions.ExportAgentAsync("main", output, false, TimeSpan.Zero, default)
        );
        Assert.Contains("Agent directory changed", error.Message);
        Assert.False(Path.Exists(output));
        Assert.False(Path.Exists(output + ".report.json"));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task One_agent_export_boots_and_the_source_remains_frozen_across_restart(
        bool linkedParent
    )
    {
        if (linkedParent && OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var source = Path.Combine(temp.Path, "source");
        var dataRoot = source;
        if (linkedParent)
        {
            dataRoot = Path.Combine(temp.Path, "data");
            Directory.CreateSymbolicLink(dataRoot, "source");
        }
        var output = Path.Combine(temp.Path, "output");
        Directory.CreateDirectory(Path.Combine(source, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(source, "state", "config.yaml"),
            "vector: false\nsessionAutoTitle: false\n"
        );
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            async (index, stream, _) =>
            {
                if (index == 0)
                    await release.Task.WaitAsync(TimeSpan.FromSeconds(30));
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(
                        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"done\",\"output\":[{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Transfer fixture reply.\"}]}]}}\n\n"
                    )
                );
            }
        );
        await Models(source, peer.BaseUri);
        string child;
        await using (var original = await Host(dataRoot))
        {
            var manager = original.Sessions;
            await manager.CreateAgentAsync(
                "writer",
                initialMemory: "Selected memory.",
                inherit: "main"
            );
            var owner = await manager.RequiredAsync("writer/main");
            child = (await manager.ForkAsync(owner, "outline", childMode: true)).Id;
            manager.AttachChannel("telegram:12345", owner);
            manager.Secrets!.Store.Create("writer-key", "synthetic-owner-value", null, "writer");
            manager.Secrets.Store.Create("other-key", "synthetic-other-value", null, "main");
            var state = Path.Combine(source, "state");
            using (var tasks = new TaskStore(source, id => id, _ => []))
                tasks.Execute(
                    new()
                    {
                        ["action"] = "create",
                        ["title"] = "Cross-Agent assignment",
                        ["ownerSessionId"] = "main",
                    },
                    owner.Id
                );
            await manager.ExecuteTimerCommandAsync(
                owner,
                "create_timer",
                new() { ["at"] = "2099-01-01T00:00:00Z", ["message"] = "Later" }
            );
            var tools = new SessionToolExecutor(
                new WorkspaceTools(manager.AgentDirectory(owner.Agent)),
                owner,
                manager,
                manager.ToolRegistry
            );
            var script = await tools.ExecuteAsync(
                new JsonObject
                {
                    ["name"] = "run_script",
                    ["args"] = new JsonObject { ["code"] = "return 17" },
                },
                default
            );
            Assert.Null(script?["error"]);
            // Removing the first input from active history leaves its blob reachable only in Archive.
            var childOwner = await manager.RequiredAsync(child);
            var blobs = new List<string>();
            foreach (var label in new[] { "archive-only", "active" })
            {
                var image = await manager.Images.PutAsync(
                    Encoding.UTF8.GetBytes(
                        $"<svg xmlns='http://www.w3.org/2000/svg'><title>{label}</title></svg>"
                    ),
                    "image/svg+xml",
                    label
                );
                blobs.Add((string)image["blobId"]!);
                var row = new JsonObject
                {
                    ["role"] = "user",
                    ["parts"] = new JsonArray(new JsonObject { ["inlineDataRef"] = image }),
                };
                await childOwner.Entry.SaveLane.CommitCanonicalAppendAsync(s =>
                    LocalSessionTurnHost.PrepareCanonicalAppend(
                        s,
                        [row],
                        [],
                        true,
                        false,
                        () => 12345
                    )
                );
                if (label == "archive-only")
                    await childOwner.Entry.SaveLane.DeleteMessagesAsync(-1);
            }
            await owner.Registry.Ingress.EnqueueAsync(
                owner.Id,
                QueueItem.UserText("Before transfer")
            );
            await peer.RequestAt(0).WaitAsync(TimeSpan.FromSeconds(30));
            var busy = await Assert.ThrowsAsync<InvalidOperationException>(() =>
                manager.ExportAgentAsync("writer", output, false, TimeSpan.Zero, default)
            );
            Assert.Contains(owner.Id, busy.Message);
            Assert.False(Directory.Exists(output));
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Refused"))
            );
            var admin = await manager.CreateNamedAsync("main", "operator", null, null);
            var adminTools = new SessionToolExecutor(
                new WorkspaceTools(manager.AgentDirectory("main")),
                admin,
                manager,
                manager.ToolRegistry
            );
            adminTools.BeginTurn();
            var waiting = adminTools.ExecuteAsync(
                new JsonObject
                {
                    ["name"] = "ctl",
                    ["args"] = new JsonObject
                    {
                        ["command"] = "agent export writer --out @out --journal --wait 30",
                        ["values"] = new JsonObject { ["out"] = output },
                    },
                },
                default
            );
            release.SetResult();
            var result = await waiting;
            Assert.Null(result.FailureMessage());
            Assert.True(File.Exists(output + ".report.json"), result?.ToJsonString());
            Assert.DoesNotContain(
                "other-key",
                File.ReadAllText(Path.Combine(output, "state", "secrets.json"))
            );
            Assert.False(File.Exists(Path.Combine(output, "state", "models.yaml")));
            var exportedConfig = new ModelConfiguration(HostPaths.ForDataRoot(output, environment: _ => null));
            Assert.False(exportedConfig.AppConfiguration.ContainsKey("vector"));
            Assert.Equal(
                ["writer"],
                Directory.GetDirectories(Path.Combine(output, "agents")).Select(Path.GetFileName)
            );
            Assert.Equal(
                await File.ReadAllBytesAsync(Path.Combine(state, "sessions", child + ".json")),
                await File.ReadAllBytesAsync(
                    Path.Combine(output, "state", "sessions", child + ".json")
                )
            );
            Assert.Equal(
                "Selected memory.",
                File.ReadAllText(Path.Combine(output, "agents", "writer", "memory", "MEMORY.md"))
            );
            foreach (var id in blobs)
                Assert.True(File.Exists(Path.Combine(output, "state", "image-blobs", id[..2], id)));
            var report = JsonNode.Parse(File.ReadAllText(output + ".report.json"))!;
            Assert.Equal(1, (long)report["counts"]!["tasks"]!);
            Assert.Equal(1, (int)report["counts"]!["toolScriptRuns"]!);
            Assert.Equal(1, (int)report["counts"]!["channelBindings"]!);
            Assert.Equal(1, (int)report["counts"]!["timers"]!);
            Assert.Contains(
                report["danglingReferences"]!.AsArray(),
                r => (string?)r?["field"] == "ownerSessionId" && (string?)r?["value"] == "main"
            );
            Assert.False(Directory.Exists(Path.Combine(output, "agents", "main")));
        }
        await using (var reopened = await Host(source))
        {
            var manager = reopened.Sessions;
            var owner = await manager.RequiredAsync("writer/main");
            Assert.Contains(
                "Before transfer",
                owner
                    .Entry.Snapshot()
                    .History.Materialize()
                    .First(row => row.ToJsonString().Contains("Before transfer"))
                    .ToJsonString()
            );
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                owner.Registry.Ingress.EnqueueTimerAsync(owner.Id, QueueItem.UserText("Timer"))
            );
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                owner.Registry.Ingress.EnqueueWebhookAsync(
                    owner.Id,
                    QueueItem.UserText("Webhook"),
                    "unique",
                    () => { }
                )
            );
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                manager.ForkAsync(owner, "blocked")
            );
            var sender = await manager.RequiredAsync(child);
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                manager.SendAsync(sender, owner.Id, "Refused send")
            );
            var runtime = new SessionRuntime(manager);
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                manager.SendTaskNotificationAsync(
                    null,
                    owner.Id,
                    "Task updated",
                    true,
                    "task-example",
                    "assigned",
                    "owner"
                )
            );
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                runtime.SubmitAndRunAsync(owner.Id, QueueItem.UserText("WebUI"))
            );
            await Assert.ThrowsAsync<AgentFrozenException>(() =>
                runtime.SubmitChannelAsync(owner, QueueItem.UserText("Channel"))
            );
            await Assert.ThrowsAsync<AgentFrozenException>(() => runtime.ContinueAsync(owner.Id));
            var corrupt = Path.Combine(temp.Path, "corrupt");
            var awaitedPolicy = await manager.Authorization.LoadAsync();
            var export = new AgentExport(
                source,
                manager.AgentDirectory("writer"),
                "writer",
                corrupt,
                false,
                default
            )
            {
                BeforeVerification = staging =>
                    File.AppendAllText(
                        Path.Combine(staging, "state", "sessions", child + ".json"),
                        "altered"
                    ),
            };
            await Assert.ThrowsAsync<IOException>(() =>
                export.WriteAsync(
                    manager.AgentMetadataSnapshot["writer"]!.AsObject(),
                    awaitedPolicy,
                    manager.Secrets!.Store,
                    ["writer-key"],
                    _ => Task.CompletedTask
                )
            );
            Assert.False(Path.Exists(corrupt));
            Assert.False(Path.Exists(corrupt + ".report.json"));
            await manager.UnfreezeAgentAsync("writer", default);
            await owner.Registry.Ingress.EnqueueAsync(
                owner.Id,
                QueueItem.UserText("Passive input accepted"),
                QueueDelivery.NoWake
            );
        }
        await Models(output, peer.BaseUri);
        await using var target = await Host(output);
        var continued = await target.Sessions.RequiredAsync("writer/main");
        Assert.Equal("synthetic-owner-value", target.Sessions.Secrets!.Store.Resolve("writer-key"));
        Assert.NotEqual(
            InstanceKeys.Read(InstanceKeys.DefaultPath(source)).KeyId,
            InstanceKeys.Read(InstanceKeys.DefaultPath(output)).KeyId
        );
        await continued.Registry.Ingress.EnqueueAsync(
            continued.Id,
            QueueItem.UserText("After transfer")
        );
        await peer.RequestAt(1).WaitAsync(TimeSpan.FromSeconds(30));
        await continued.DrainForegroundAsync();
        Assert.Contains(
            "Transfer fixture reply.",
            continued.Entry.Snapshot().History.Materialize().Last().ToJsonString()
        );
    }
}
