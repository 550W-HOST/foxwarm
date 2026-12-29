using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class SecretHostTests
{
    private const string ProviderKey = "sk-synthetic-provider-key-0001";
    private const string FileValue = "synthetic-file-token-value-0002";

    private static string Event(JsonObject response) =>
        "data: "
        + new JsonObject { ["type"] = "response.completed", ["response"] = response }.ToJsonString()
        + "\n\n";

    private static JsonObject Reply(JsonObject output) =>
        new() { ["id"] = "synthetic-reply", ["output"] = new JsonArray(output) };

    private static async Task Until(Func<bool> condition)
    {
        var deadline = DateTime.UtcNow + TimeSpan.FromSeconds(30);
        while (!condition())
        {
            Assert.True(DateTime.UtcNow < deadline, "Timed out waiting for the turn.");
            await Task.Delay(20);
        }
    }

    private static async Task<SessionManager> CreateManager(
        string root,
        Uri uri,
        JsonObject provider
    )
    {
        var data = Path.Combine(root, "data");
        var work = Path.Combine(root, "work");
        Directory.CreateDirectory(Path.Combine(data, "state"));
        Directory.CreateDirectory(Path.Combine(work, "memory"));
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "config.yaml"),
            new JsonObject { ["vector"] = false }.ToJsonString()
        );
        provider["providerType"] = "openai-responses";
        provider["baseUrl"] = uri.ToString();
        provider["models"] = new JsonArray("wire");
        provider["contextLimit"] = 200000;
        await File.WriteAllTextAsync(
            Path.Combine(data, "state", "models.yaml"),
            new JsonObject
            {
                ["default"] = "synthetic/wire",
                ["providers"] = new JsonObject { ["synthetic"] = provider },
            }.ToJsonString()
        );
        var models = new HostModels(
            new ModelConfiguration(HostPaths.ForDataRoot(data, root, environment: _ => null))
        );
        var options = new ResponsesClientOptions(
            uri,
            "wire",
            "synthetic/wire",
            "",
            "Base instructions.",
            1000
        );
        var manager = new SessionManager(data, work, options, models, Path.Combine(root, "skills"));
        await manager.LoadMainHostAsync();
        return manager;
    }

    [Fact]
    public async Task Provider_references_resolve_and_known_values_never_reach_history_or_requests()
    {
        using var temp = new TempDirectory();
        var data = Path.Combine(temp.Path, "data");
        // Setup stores values before Main uses them; a separate owner shares the key file.
        var seed = new InstanceSecrets(data);
        seed.Store.Set("provider-key", ProviderKey);
        seed.Store.Set("file-token", FileValue);
        string? filePath = null;
        var requests = new List<CapturedHttpRequest>();
        await using var peer = new ScriptedResponsesSequenceServer(
            2,
            async (index, stream, captured) =>
            {
                lock (requests)
                    requests.Add(captured);
                var output =
                    index == 0
                        ? new JsonObject
                        {
                            ["type"] = "function_call",
                            ["call_id"] = "read-credentials",
                            ["name"] = "read",
                            ["arguments"] = new JsonObject
                            {
                                ["filePath"] = filePath,
                            }.ToJsonString(),
                        }
                        : new JsonObject
                        {
                            ["type"] = "message",
                            ["role"] = "assistant",
                            ["content"] = new JsonArray(
                                new JsonObject { ["type"] = "output_text", ["text"] = "Done." }
                            ),
                        };
                await LoopbackResponsesServer.WriteResponseAsync(
                    stream,
                    200,
                    "text/event-stream",
                    Encoding.UTF8.GetBytes(Event(Reply(output)))
                );
            }
        );
        await using var manager = await CreateManager(
            temp.Path,
            peer.BaseUri,
            new JsonObject { ["apiKey"] = "${secret:provider-key}" }
        );
        var owner = await manager.CreateNamedAsync("main", "secrets", null, null);
        filePath = Path.Combine(manager.AgentDirectory("main"), "credentials.txt");
        await File.WriteAllTextAsync(filePath, "token=" + FileValue);

        await owner.Registry.Ingress.EnqueueAsync(
            owner.Id,
            QueueItem.UserText("My provider key is " + ProviderKey)
        );
        _ = owner.StartProcessing();
        await Until(() =>
            owner
                .Entry.Snapshot()
                .History.Materialize()
                .Any(row => row.ToJsonString().Contains("Done.", StringComparison.Ordinal))
        );

        Assert.Equal(2, requests.Count);
        Assert.All(
            requests,
            request => Assert.Equal("Bearer " + ProviderKey, request.Headers["Authorization"])
        );
        Assert.All(
            requests,
            request =>
            {
                Assert.DoesNotContain(ProviderKey, request.Body);
                Assert.DoesNotContain(FileValue, request.Body);
                // Tool descriptions may show the reference syntax; these references never appear.
                Assert.DoesNotContain("${secret:provider-key}", request.Body);
                Assert.DoesNotContain("${secret:file-token}", request.Body);
            }
        );
        Assert.Contains("[[FW_SECRET:provider-key]]", requests[0].Body);
        Assert.Contains("[[FW_SECRET:file-token]]", requests[1].Body);

        var history = new JsonArray(
            owner
                .Entry.Snapshot()
                .History.Materialize()
                .Select(row => (JsonNode)row.DeepClone())
                .ToArray()
        ).ToJsonString();
        Assert.Contains("[[FW_SECRET:provider-key]]", history);
        Assert.Contains("[[FW_SECRET:file-token]]", history);
        Assert.DoesNotContain(ProviderKey, history);
        Assert.DoesNotContain(FileValue, history);

        var secrets = manager.Secrets!;
        Assert.Contains(
            secrets.Exposures.List(),
            item => item is { Label: "provider-key", LastSessionId: not null }
        );
        Assert.Contains(secrets.Exposures.List(), item => item.Label == "file-token");
    }

    [Fact]
    public async Task Moving_a_literal_keeps_its_line_breaks_and_an_entered_value_is_normalized()
    {
        const string literal = "synthetic first line\r\nsynthetic second line\n";
        using var temp = new TempDirectory();
        await using var manager = await CreateManager(
            temp.Path,
            new Uri("http://127.0.0.1:9/"),
            new JsonObject { ["apiKey"] = literal }
        );
        var owner = await manager.CreateNamedAsync("main", "move", null, null);
        var file = Path.Combine(manager.AgentDirectory("main"), "key.txt");
        await File.WriteAllTextAsync(file, literal);
        Task<JsonObject> Add(JsonObject args) =>
            manager.AddSecretAsync(
                owner,
                new WorkspaceTools(manager.AgentDirectory("main")),
                "master",
                null,
                args,
                (_, _) => Task.CompletedTask,
                CancellationToken.None
            );

        var moved = await Add(
            new JsonObject
            {
                ["name"] = "moved-key",
                ["fromConfig"] = new JsonArray(
                    new JsonObject
                    {
                        ["target"] = "models",
                        ["path"] = new JsonArray("providers", "synthetic", "apiKey"),
                    }
                ),
            }
        );
        await Add(new JsonObject { ["name"] = "given-key", ["value"] = literal });
        await Add(new JsonObject { ["name"] = "file-key", ["filePath"] = file });

        Assert.Single(moved["moved"]!.AsArray());
        var secrets = manager.Secrets!;
        const string entered = "synthetic first line\nsynthetic second line";
        Assert.Equal(literal, secrets.Lookup("moved-key"));
        Assert.Equal(entered, secrets.Lookup("given-key"));
        Assert.Equal(entered, secrets.Lookup("file-key"));
    }

    [Fact]
    public async Task A_missing_provider_secret_fails_the_turn_without_contacting_the_provider()
    {
        using var temp = new TempDirectory();
        await using var peer = new ScriptedResponsesSequenceServer(
            1,
            (_, _, _) => throw new InvalidOperationException("The provider must not be contacted.")
        );
        await using var manager = await CreateManager(
            temp.Path,
            peer.BaseUri,
            new JsonObject { ["apiKey"] = "${secret:absent-key}" }
        );
        var owner = await manager.CreateNamedAsync("main", "missing", null, null);
        var failed = new TaskCompletionSource<string>(
            TaskCreationOptions.RunContinuationsAsynchronously
        );
        owner.Registry.OnTurnFailure = (error, _) =>
        {
            failed.TrySetResult(error.Message);
            return Task.CompletedTask;
        };
        await owner.Registry.Ingress.EnqueueAsync(owner.Id, QueueItem.UserText("Hello."));
        _ = owner.StartProcessing();
        var failure = await failed.Task.WaitAsync(TimeSpan.FromSeconds(30));
        Assert.Equal(0, peer.RequestCount);
        Assert.Contains("absent-key", failure);
    }
}
