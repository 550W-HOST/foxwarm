using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Transfer;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal string[] TransferBusySessions() =>
        sessions
            .Values.Where(owner =>
                owner.Processing
                || owner.Entry.HasProcessor
                || owner.Compactor.Active
                || owner.Entry.WithState(state => state.Busy)
            )
            .Select(owner => owner.Id)
            .Take(100)
            .ToArray();

    internal void PreflightTransfer(TransferStore store, TransferJob job, CancellationToken token)
    {
        var agent = job.Agent;
        AgentCatalog.ValidateName(agent);
        if (!agents.Exists(agent))
            throw new TransferError(404, "not_found", "Agent not found.");
        if (
            job.Mode == "backup"
            && agents.FrozenForTransfer(agent)
            && (
                job.Attempt == 1
                || agents.MetadataSnapshot()[agent]?["transferFreeze"] is not JsonObject freeze
                || SessionWait.Text(freeze["jobId"]) != job.Id.ToString()
                || freeze["exportedAt"] != null
            )
        )
            throw new TransferError(
                409,
                "agent_frozen",
                "Unfreeze the Agent before starting a backup."
            );
        using var source = store.OpenSource(agents, agent, token);
        source.Preflight();
    }

    private async Task SettleTransferAsync(TransferStore store, string name, TimeSpan timeout, CancellationToken token)
    {
        var now = Stopwatch.StartNew();
        while (true)
        {
            token.ThrowIfCancellationRequested();
            bool admitting;
            string[] inputs;
            lock (lifecycle)
            {
                admitting = agentAdmissions.ContainsKey(name) || removingAgents.Contains(name);
                inputs = transferInputs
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
                        || !owner.Entry.SaveLane.AcceptedSaves.IsCompleted
                    )
                )
                .Select(owner => owner.Id)
                .Union(inputs)
                .Order(StringComparer.Ordinal)
                .ToArray();
            if (!admitting && busy.Length == 0)
            {
                using var source = store.OpenSource(agents, name, token);
                busy = source.Unsettled();
                if (busy.Length == 0)
                    return;
                // Queued turns cannot enter while frozen. Return the IDs immediately.
                throw new TransferError(
                    409,
                    "busy",
                    "Unfreeze the Agent and let queued work finish before retrying.",
                    busy
                );
            }
            if (now.Elapsed >= timeout)
                throw new TransferError(
                    409,
                    "busy",
                    "The Agent has unfinished work. Retry after it settles.",
                    busy
                );
            await Task.Delay(50, token);
        }
    }

    internal async Task<TransferJob> ExportPortableAsync(
        TransferJob job,
        TransferStore store,
        Action<TransferProgress> progress,
        TimeSpan wait,
        CancellationToken token
    )
    {
        var name = job.Agent;
        var lane = transferLanes.GetOrAdd(name, _ => new(1, 1));
        await lane.WaitAsync(token);
        var release = false;
        try
        {
            progress(new("preflight"));
            PreflightTransfer(store, job, token);
            token.ThrowIfCancellationRequested();
            if (!agents.FrozenForTransfer(name))
            {
                await agents.SetTransferFreezeAsync(
                    name,
                    new() { ["frozenAt"] = TransferJob.Now, ["jobId"] = job.Id.ToString() }
                );
            }
            else if (job.Mode == "migrate")
            {
                // Migration takes ownership even if it later stops at the busy check.
                var claimed = agents.MetadataSnapshot()[name]!["transferFreeze"]!
                    .DeepClone()
                    .AsObject();
                claimed["jobId"] = job.Id.ToString();
                await agents.SetTransferFreezeAsync(name, claimed);
            }
            // Preflight under this lane established ownership, including after a crash.
            release = job.Mode == "backup";
            var frozen = agents.MetadataSnapshot()[name]!.DeepClone();
            var initialPolicy = await Authorization.LoadAsync();
            progress(new("settling"));
            await SettleTransferAsync(store, name, wait, token);
            progress(new("writing"));
            using var source = store.OpenSource(agents, name, token);
            using var output = new TransferWriteStream(
                job,
                store,
                bytes => progress(new("writing", bytes, source.Records))
            );
            var count = initialPolicy.Value["rules"]!.AsArray().Count;
            var selected = await source.CaptureAsync(output, count);
            progress(new("checking", output.Length, source.Records, output.Length));
            var repeated = await store.RepeatSelectionAsync(agents, name, count, token);
            if (!selected.AsSpan().SequenceEqual(repeated))
                throw Changed();
            progress(new("verifying", output.Length, source.Records, output.Length));
            var ready = await output.SealAsync(Images.Decoder, token);
            token.ThrowIfCancellationRequested();
            if (!JsonNode.DeepEquals(frozen, agents.MetadataSnapshot()[name]))
                throw Changed();
            using (var check = store.OpenSource(agents, name, token))
                check.Preflight();
            var policy = await Authorization.LoadAsync();
            if (!JsonNode.DeepEquals(initialPolicy.Value, policy.Value))
                throw Changed();
            if (!release)
            {
                var freeze = frozen["transferFreeze"]!.DeepClone().AsObject();
                freeze.Remove("output");
                freeze["jobId"] = job.Id.ToString();
                freeze["exportedAt"] = ready.UpdatedAt;
                await agents.SetTransferFreezeAsync(name, freeze);
            }
            return ready;
        }
        finally
        {
            try
            {
                if (release && !store.Lost.IsCancellationRequested)
                    await ReleaseTransferFreezeAsync(name);
            }
            finally
            {
                lane.Release();
            }
        }
        static TransferError Changed() =>
            new(409, "source_changed", "The Agent changed during export. Retry the export.");
    }
}
