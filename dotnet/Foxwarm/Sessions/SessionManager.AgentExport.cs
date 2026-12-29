using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Tools;
using Foxwarm.Transfer;

namespace Foxwarm.Sessions;

internal sealed class AgentFrozenException(string agent)
    : InvalidOperationException($"Agent '{agent}' is frozen for transfer.");

internal sealed partial class SessionManager
{
    private readonly ConcurrentDictionary<string, SemaphoreSlim> transferLanes = new(
        StringComparer.Ordinal
    );
    private readonly Dictionary<SessionOwner, int> transferInputs = [];

    private void RequireTransferAdmission(string name)
    {
        if (agents.FrozenForTransfer(name))
            throw new AgentFrozenException(name);
    }

    private IDisposable BeginTransferInput(SessionOwner owner)
    {
        lock (lifecycle)
        {
            RequireTransferAdmission(owner.Agent);
            transferInputs[owner] = transferInputs.GetValueOrDefault(owner) + 1;
            return new InputLease(this, owner);
        }
    }

    private sealed class InputLease(SessionManager manager, SessionOwner owner) : IDisposable
    {
        public void Dispose()
        {
            lock (manager.lifecycle)
            {
                if (--manager.transferInputs[owner] == 0)
                    manager.transferInputs.Remove(owner);
            }
        }
    }

    private string[] ExportSecretNames(string agent) =>
        secrets?.Store.List().Where(s => s.Owner == agent).Select(s => s.Name).ToArray() ?? [];

    private AuthorizationPath[] ExportPaths(JsonObject args)
    {
        var name = RequiredString(args, "agentName");
        var output = RequiredString(args, "out");
        if (!Path.IsPathFullyQualified(output))
            throw new InvalidDataException("The output must be an absolute Main server path.");
        AuthorizationPath Fact(string key, string path) =>
            new(key, path, AuthorizationPaths.CanonicalPotential(path), "master", true);
        return
        [
            Fact("sourcePath", Path.Combine(root, "state")),
            Fact("sourcePath", InstanceKeys.DefaultPath(root)),
            Fact("sourcePath", agents.SourceDirectory(name)),
            Fact("out", output),
            Fact("out", output + ".report.json"),
        ];
    }

    internal async Task<JsonObject> ExportAgentAsync(
        string name,
        string destination,
        bool journal,
        TimeSpan wait,
        CancellationToken token,
        SessionOwner? caller = null,
        JsonObject? arguments = null
    )
    {
        AgentCatalog.ValidateName(name);
        if (wait < TimeSpan.Zero)
            throw new InvalidDataException("wait must be nonnegative.");
        if (name == "main" && agents.HasSharedMainFolder)
            throw new InvalidDataException(
                "Cannot export the main Agent in this retained layout because its folder is shared."
            );
        if (!agents.Exists(name))
            throw new InvalidDataException($"Agent '{name}' does not exist.");
        var source = AuthorizationPaths.CanonicalPotential(root);
        var folder = AgentExportFiles.ResolveParent(agents.SourceDirectory(name));
        var output = AgentExportFiles.Destination(destination, source, folder);
        var lane = transferLanes.GetOrAdd(name, _ => new(1, 1));
        await lane.WaitAsync(token);
        try
        {
            if (!agents.FrozenForTransfer(name))
                await agents.SetTransferFreezeAsync(
                    name,
                    new() { ["frozenAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                );
            var clock = Stopwatch.StartNew();
            while (true)
            {
                bool admitting;
                string[] active;
                lock (lifecycle)
                {
                    admitting = agentAdmissions.ContainsKey(name) || removingAgents.Contains(name);
                    active = transferInputs
                        .Keys.Where(owner => owner.Agent == name)
                        .Select(owner => owner.Id)
                        .ToArray();
                }
                var busy = sessions
                    .Values.Where(owner =>
                        owner.Agent == name
                        && (
                            owner.Processing
                            || owner.Entry.HasProcessor
                            || owner.Compactor.Standalone
                        )
                    )
                    .Select(owner => owner.Id)
                    .Union(active)
                    .Order()
                    .ToArray();
                if (!admitting && busy.Length == 0)
                    break;
                var left = wait - clock.Elapsed;
                if (left <= TimeSpan.Zero)
                    throw new InvalidOperationException(
                        busy.Length == 0
                            ? $"Agent '{name}' has work in progress. Retry after it finishes."
                            : "Busy Sessions: " + string.Join(", ", busy)
                    );
                await Task.Delay(
                    left < TimeSpan.FromMilliseconds(50) ? left : TimeSpan.FromMilliseconds(50),
                    token
                );
            }
            var run = new AgentExport(source, folder, name, output, journal, token);
            void RequireCreatorPolicy()
            {
                var restrictedAncestors = agents
                    .NamedRuleLayers(name)
                    .Where(layer =>
                        layer.Agent != name
                        && layer.Policy.Value["rules"] is JsonArray { Count: > 0 }
                    )
                    .Select(layer => layer.Agent)
                    .ToArray();
                if (restrictedAncestors.Length > 0)
                    throw new InvalidOperationException(
                        "Export would lose restrictions from ancestor Agents: "
                            + string.Join(", ", restrictedAncestors)
                            + "."
                    );
            }
            RequireCreatorPolicy();
            var metadata = agents.MetadataSnapshot()[name]?.AsObject() ?? new();
            var global = await Authorization.LoadAsync();
            var names = ExportSecretNames(name);
            async Task AuthorizeSelection()
            {
                if (caller is null)
                    return;
                if (ExportPaths(arguments!).First(fact => fact.Arg == "out").Resolved != output)
                    throw new IOException("The output path changed during export.");
                await AuthorizeToolAsync(
                    caller,
                    new("export_agent", "builtin", "export_agent", arguments!),
                    null,
                    token,
                    secrets: names
                );
            }
            await AuthorizeSelection();
            var prior = metadata["transferFreeze"]!.AsObject();
            var recording = false;
            try
            {
                using var pause = (ToolScript.Store as ToolScript.ToolScriptRunStore)?.PauseDeletion();
                await run.WriteAsync(
                    metadata,
                    global,
                    secrets?.Store,
                    names,
                    async time =>
                    {
                        await AuthorizeSelection();
                        RequireCreatorPolicy();
                        if (!JsonNode.DeepEquals(agents.MetadataSnapshot()[name], metadata))
                            throw new IOException(
                                "The Agent's metadata changed during export. Retry the export."
                            );
                        var freeze = prior.DeepClone().AsObject();
                        freeze["exportedAt"] = time;
                        freeze["output"] = output;
                        recording = true;
                        await agents.SetTransferFreezeAsync(name, freeze);
                    }
                );
            }
            catch
            {
                if (recording)
                    await agents.SetTransferFreezeAsync(name, prior);
                throw;
            }
            return new() { ["output"] = output, ["report"] = output + ".report.json" };
        }
        finally
        {
            lane.Release();
        }
    }

    internal async Task UnfreezeAgentAsync(string name, CancellationToken token, bool wait = true)
    {
        AgentCatalog.ValidateName(name);
        var lane = transferLanes.GetOrAdd(name, _ => new(1, 1));
        if (!await lane.WaitAsync(wait ? Timeout.Infinite : 0, token))
            throw new TransferError(409, "busy", "An export is in progress for this Agent.");
        try
        {
            await ReleaseTransferFreezeAsync(name);
        }
        finally
        {
            lane.Release();
        }
    }

    private async Task ReleaseTransferFreezeAsync(string name)
    {
        await agents.SetTransferFreezeAsync(name, null);
        foreach (
            var owner in sessions.Values.Where(o =>
                o.Agent == name && o.Registry.HasRunnableWork(o.Entry)
            )
        )
            owner.Registry.Trigger(owner.Id);
    }
}
