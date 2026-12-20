using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using Foxwarm.Tests.Hosted;
using Foxwarm.Tools;
using Foxwarm.ToolScript;

namespace Foxwarm.Tests;

public sealed partial class MainToolScriptTests
{
    internal sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal string Data { get; private set; } = null!;
        internal string Work => Path.Combine(Temp.Path, "work");
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal SessionToolExecutor Tools = null!;
        internal ToolRegistry Registry = null!;
        internal Foxwarm.McpClient Mcp => mcp;
        private Foxwarm.McpClient mcp = null!;

        internal static async Task<Fixture> Create(
            string? skillsRoot = null,
            ResponsesClientOptions? suppliedOptions = null, Foxwarm.Limits.TenantLimits? limits = null,
            Foxwarm.Limits.ReplicaLimits? replica = null,
            bool linkedDataRoot = false,
            HostModels? models = null,
            Foxwarm.Telemetry.FoxwarmTraces? traces = null
        )
        {
            var f = new Fixture();
            Console.WriteLine("Owned ToolScript fixture=" + f.Temp.Path);
            try
            {
                f.Data = Path.Combine(f.Temp.Path, "data");
                if (linkedDataRoot)
                {
                    var backing = Directory.CreateDirectory(Path.Combine(f.Temp.Path, "backing"));
                    var link = Path.Combine(f.Temp.Path, "linked");
                    Directory.CreateSymbolicLink(link, backing.FullName);
                    f.Data = Path.Combine(link, "data");
                }
                var options =
                    suppliedOptions
                    ?? new ResponsesClientOptions(
                        new Uri("http://127.0.0.1:1"),
                        "wire",
                        "a",
                        "",
                        "",
                        713
                    );
                // Cases write state/tool-authorization.yaml; with every Session store hosted,
                // nothing else creates the state directory.
                Directory.CreateDirectory(Path.Combine(f.Data, "state"));
                f.Manager = new(f.Data, f.Work, options, models ?? HostModels.ForTest(options), skillsRoot,
                    traces: traces, capabilities: RuntimeCapabilities.File with { Limits = limits }) { ReplicaLimits = replica };
                await f.Manager.LoadMainHostAsync();
                f.Owner = await f.Manager.CreateNamedAsync("main", "script", null, null);
                f.Owner.Registry.TriggerOverride = _ => Task.CompletedTask;
                f.mcp = new(Foxwarm.Net.EgressPolicy.Unguarded, f.Data);
                var definitions = WorkspaceTools.Definitions();
                definitions.Add(ArchiveRecallTool.Definition());
                foreach (var item in FileDeliveryDefinitions.Definitions())
                    definitions.Add(item?.DeepClone());
                foreach (var item in KnowledgeToolDefinitions.Definitions())
                    definitions.Add(item?.DeepClone());
                foreach (var item in ObservationToolDefinitions.Definitions())
                    definitions.Add(item?.DeepClone());
                foreach (var item in ToolScriptToolDefinitions.Definitions())
                    definitions.Add(item?.DeepClone());
                foreach (var item in UnifiedToolDefinitions.All())
                    definitions.Add(item?.DeepClone());
                foreach (var item in LocalExecManager.Definitions())
                    definitions.Add(item?.DeepClone());
                var registry = f.Registry = SessionToolExecutor.CreateRegistry(
                    definitions,
                    f.mcp,
                    _ => f.Work
                );
                f.Tools = new(new WorkspaceTools(f.Work), f.Owner, f.Manager, registry);
                f.Tools.BeginTurn();
                return f;
            }
            catch
            {
                await f.DisposeAsync();
                throw;
            }
        }

        internal IToolScriptRunStore OpenRunStore() =>
            HostedTestBackend.Active
                ? HostedTestBackend.Create(Data).ToolScriptRuns
                : new ToolScriptRunStore(Data);

        internal async Task<JsonObject> Call(string name, JsonObject args) =>
            (
                await Tools.ExecuteAsync(
                    new JsonObject
                    {
                        ["id"] = "outer-script",
                        ["name"] = name,
                        ["args"] = args.DeepClone(),
                    },
                    default
                )
            )!.AsObject();

        public async ValueTask DisposeAsync()
        {
            if (Manager is not null)
            {
                await Manager.ShutdownAsync();
                await Manager.DisposeAsync();
            }
            if (mcp is not null)
                await mcp.DisposeAsync();
            Temp.Dispose();
        }
    }
}
