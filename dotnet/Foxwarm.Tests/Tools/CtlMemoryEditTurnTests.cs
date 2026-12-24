using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Xunit.Abstractions;

namespace Foxwarm.Tests;

// A model's `ctl memory edit` through a Session turn, against a real memory file.
public sealed class CtlMemoryEditTurnTests(ITestOutputHelper log)
{
    private sealed class Chat(string command) : IChatService
    {
        internal string Response = "";
        private bool called;

        public Task<ChatResult> ChatAsync(
            string id,
            IReadOnlyList<JsonObject> history,
            CancellationToken token
        )
        {
            JsonObject part;
            if (called)
            {
                Response = history[^1]
                    .ToJsonString(
                        new()
                        {
                            Encoder = System
                                .Text
                                .Encodings
                                .Web
                                .JavaScriptEncoder
                                .UnsafeRelaxedJsonEscaping,
                        }
                    );
                part = new JsonObject { ["text"] = "done" };
            }
            else
                part = new JsonObject
                {
                    ["functionCall"] = ActivityIndexTests.Call(
                        "edit",
                        "ctl",
                        new JsonObject { ["command"] = command }
                    ),
                };
            called = true;
            return Task.FromResult(
                new ChatResult(
                    new JsonObject { ["role"] = "model", ["parts"] = new JsonArray(part) }
                )
            );
        }
    }

    private static ResponsesClientOptions Options =>
        new(new Uri("http://127.0.0.1:1"), "wire", "a", "", "", 713);

    [Fact]
    public async Task Shell_escapes_match_and_a_miss_shows_the_closest_passage()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        var work = Path.Combine(temp.Path, "work");
        Directory.CreateDirectory(work);
        Directory.CreateDirectory(Path.Combine(data, "state"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "tool-authorization.yaml"),
            "version: 1\ndefaultAction: allow\nrules: []\n"
        );
        var options = Options;
        await using var manager = new SessionManager(
            data,
            work,
            options,
            HostModels.ForTest(options)
        );
        await manager.LoadAsync();
        await using var mcp = new Foxwarm.McpClient(Foxwarm.Net.EgressPolicy.Unguarded, data);
        var definitions = LocalExecManager.Definitions();
        foreach (var definition in MainLocalToolDefinitions.Definitions())
            definitions.Add(definition?.DeepClone());
        var registry = SessionToolExecutor.CreateRegistry(definitions, mcp, _ => work);
        await manager.CreateAgentAsync("mindustry", createMainSession: false);
        var owner = await manager.CreateNamedAsync("main", "ctl-edit", null, null);
        owner.Registry.TriggerOverride = _ => Task.CompletedTask;
        var file = Path.Combine(manager.MemoryDirectory("mindustry"), "MEMORY.md");
        await File.WriteAllTextAsync(
            file,
            "The profile has `export MINDUCTOR_MOUNT_GAME_PORT=1` set.\n"
        );

        async Task<string> Run(string command)
        {
            var chat = new Chat(command);
            var host = new LocalSessionTurnHost(
                owner.Entry,
                owner.Registry.Store,
                chat,
                new SessionToolExecutor(new WorkspaceTools(work), owner, manager, registry)
            );
            Assert.True(await host.TryClaimBusyAsync());
            await host.ChatAsync("turn");
            await host.ReleaseBusyAsync();
            log.WriteLine(command + "\n" + chat.Response);
            return chat.Response;
        }

        var miss = await Run(
            """ctl memory edit MEMORY.md --agent mindustry --old-text "has \`export MINDUCTOR_MOUNT_GAME_PORT=2\`" --new-text x"""
        );
        Assert.Contains("Closest passage in the file, line 1", miss);
        var done = await Run(
            """ctl memory edit MEMORY.md --agent mindustry --old-text "has \`export MINDUCTOR_MOUNT_GAME_PORT=1\`" --new-text "needs \`export MINDUCTOR_MOUNT_GAME_PORT=1\` (currently commented out)" """
        );
        Assert.Contains("Memory file edited", done);
        Assert.Equal(
            "The profile needs `export MINDUCTOR_MOUNT_GAME_PORT=1` (currently commented out) set.\n",
            await File.ReadAllTextAsync(file)
        );
    }
}
