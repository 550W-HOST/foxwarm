using System.Net.WebSockets;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Tests;

public sealed partial class NodeAuthorizationTreeTests
{
    private static JsonObject Obj(string json) => JsonNode.Parse(json)!.AsObject();

    private static void Success(JsonNode? result) =>
        Assert.True(result is not null && result["error"] is null, result?.ToJsonString());

    private static void Denied(JsonNode? result) => Assert.NotNull(result?["error"]);

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string Work => Path.Combine(Temp.Path, "work");
        internal string Target => Path.Combine(Temp.Path, "provider");
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal ToolRegistry Registry = null!;

        internal static async Task<Fixture> Create(
            bool provider = false,
            JsonObject? limits = null,
            string? providerParent = "parent"
        )
        {
            var f = new Fixture();
            Directory.CreateDirectory(Path.Combine(f.Data, "state"));
            Directory.CreateDirectory(f.Work);
            if (provider)
            {
                var native = new ApprovedNodeRegistry(f.Data);
                native.Create("parent");
            }
            var app = new JsonObject { ["vector"] = false };
            if (limits is not null)
                app["nodeTree"] = limits.DeepClone();
            if (provider)
            {
                var config = ExecutableNodeProviderTests.Configuration(f.Target, "lifecycle");
                if (providerParent is not null)
                    config["parentNode"] = providerParent;
                app["nodeProviders"] = new JsonObject { ["fixture"] = config };
            }
            await File.WriteAllTextAsync(
                Path.Combine(f.Data, "state", "config.yaml"),
                app.ToJsonString()
            );
            await File.WriteAllTextAsync(
                Path.Combine(f.Data, "state", "models.yaml"),
                "default: local/wire\nproviders:\n  local:\n    providerType: openai-responses\n    baseUrl: http://127.0.0.1:1\n    models: [wire]\n"
            );
            var configuration = new ModelConfiguration(
                HostPaths.ForDataRoot(f.Data, f.Temp.Path, environment: _ => null)
            );
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "a",
                "",
                "",
                713
            );
            f.Manager = new(f.Data, f.Work, options, new HostModels(configuration));
            await f.Manager.LoadAsync();
            f.Owner = await f.Manager.CreateNamedAsync("main", "tree", null, null);
            f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
            var definitions = WorkspaceTools.Definitions();
            foreach (
                var item in NodeToolDefinitions
                    .All()
                    .Concat(AgentToolDefinitions.Definitions())
                    .Concat(UnifiedToolDefinitions.All())
                    .Concat(ToolScriptToolDefinitions.Definitions())
                    .Concat(FileDeliveryDefinitions.Definitions())
            )
                definitions.Add(item!.DeepClone());
            f.Registry = SessionToolExecutor.CreateRegistry(
                definitions,
                f.Manager.OutboundMcp,
                owner => f.Manager.IdentityWorkspace(owner).ToolDirectory,
                f.Manager.Nodes,
                f.Manager.NodeProviders
            );
            return f;
        }

        internal async Task<JsonNode?> Call(
            string name,
            JsonObject args,
            SessionOwner? owner = null
        )
        {
            owner ??= Owner;
            var executor = new SessionToolExecutor(
                new WorkspaceTools(Manager.IdentityWorkspace(owner).ToolDirectory),
                owner,
                Manager,
                Registry
            );
            executor.BeginTurn();
            return await executor.ExecuteAsync(
                new JsonObject { ["name"] = name, ["args"] = args.DeepClone() },
                default
            );
        }

        internal async Task<SessionOwner> Child()
        {
            Success(await Call("create_agent", Obj("""{"agentName":"delegated"}""")));
            var child = await Manager.RequiredAsync("delegated/main");
            child.Registry.TriggerOverride = _ => Task.CompletedTask;
            return child;
        }

        internal Task Policy(string yaml) =>
            Manager.Authorization.InstallAsync(Encoding.UTF8.GetBytes(yaml), default);

        internal JsonObject Credential(string id, string? parent = null) =>
            new()
            {
                ["nodeId"] = id,
                ["filePath"] = Path.Combine(Work, id + ".token"),
                ["parentNode"] = parent,
            };

        internal async Task<JsonObject[]> Effects() =>
            File.Exists(Path.Combine(Target, "effects.jsonl"))
                ? (await File.ReadAllLinesAsync(Path.Combine(Target, "effects.jsonl")))
                    .Select(line => Obj(line))
                    .ToArray()
                : [];

        public async ValueTask DisposeAsync()
        {
            await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }
}
