using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{

    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal string Data => Path.Combine(Temp.Path, "main");
        internal string Work => Path.Combine(Temp.Path, "work");
        internal string Target => Path.Combine(Temp.Path, "target");
        internal string OtherTarget => Path.Combine(Temp.Path, "other-target");
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal SessionToolExecutor Tools = null!;
        internal ToolRegistry Registry = null!;
        internal ModelConfiguration Configuration = null!;
        private Foxwarm.McpClient mcp = null!;
        internal string Provider = "fixture";
        internal string Local = "target";
        internal string Node => Provider + "/" + Local;

        internal static async Task<Fixture> Create(string mode = "normal", bool maximumId = false)
        {
            var f = new Fixture();
            Directory.CreateDirectory(Path.Combine(f.Data, "state"));
            Directory.CreateDirectory(f.Target);
            if (maximumId)
            {
                f.Provider = new string('p', 64);
                f.Local = new string('n', 128);
                await File.WriteAllTextAsync(Path.Combine(f.Target, "node-id"), f.Local);
            }
            var app = new JsonObject
            {
                ["vector"] = false,
                ["nodeProviders"] = new JsonObject
                {
                    [f.Provider] = ExecutableNodeProviderTests.Configuration(f.Target, mode),
                    ["other"] = ExecutableNodeProviderTests.Configuration(f.OtherTarget),
                },
            };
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
            f.Configuration = configuration;
            var models = new HostModels(configuration);
            var options = new ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "wire",
                "a",
                "",
                "",
                713
            );
            f.Manager = new(f.Data, f.Work, options, models);
            await f.Manager.LoadAsync();
            f.Owner = await f.Manager.CreateNamedAsync("main", "provider", null, null);
            f.mcp = new(Foxwarm.Net.EgressPolicy.Unguarded, f.Data);
            var definitions = WorkspaceTools.Definitions();
            definitions.Add(ArtifactToolDefinition.Definition());
            foreach (
                var item in FileDeliveryDefinitions
                    .Definitions()
                    .Concat(NodeToolDefinitions.All())
                    .Concat(LocalExecManager.Definitions())
                    .Concat(ToolScriptToolDefinitions.Definitions())
                    .Concat(UnifiedToolDefinitions.All())
            )
                definitions.Add(item?.DeepClone());
            f.Registry = SessionToolExecutor.CreateRegistry(
                definitions,
                f.mcp,
                _ => f.Work,
                f.Manager.Nodes,
                f.Manager.NodeProviders
            );
            f.Tools = new(new WorkspaceTools(f.Work), f.Owner, f.Manager, f.Registry);
            f.Tools.BeginTurn();
            return f;
        }

        internal async Task<JsonObject> Call(
            string name,
            JsonObject args,
            CancellationToken token = default
        ) =>
            (
                await Tools.ExecuteAsync(
                    new JsonObject
                    {
                        ["id"] = Guid.NewGuid().ToString("N"),
                        ["name"] = name,
                        ["args"] = args.DeepClone(),
                    },
                    token
                )
            )!.AsObject();

        internal string FilePath(string relative) => Path.Combine(Target, "fs", "root", relative);

        internal async Task Seed(string relative, byte[] bytes)
        {
            var path = FilePath(relative);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await File.WriteAllBytesAsync(path, bytes);
        }

        internal async Task<JsonObject[]> Requests() =>
            (await File.ReadAllLinesAsync(Path.Combine(Target, "calls.jsonl")))
                .Select(line => JsonNode.Parse(line)!.AsObject())
                .ToArray();

        public async ValueTask DisposeAsync()
        {
            if (mcp is not null)
                await mcp.DisposeAsync();
            if (Manager is not null)
                await Manager.DisposeAsync();
            Temp.Dispose();
        }
    }

    private static void Success(JsonObject value) => Assert.Null(value["error"]);
}
