using System.Text.Json.Nodes;
using Foxwarm.Nodes;

namespace Foxwarm.Tools;

internal sealed partial class LocalExecManager
{
    private ProviderExecBackend ProviderBackend(ExecRecord record) =>
        (
            ResolveProviderBackend
            ?? throw new InvalidOperationException("Execution provider is unavailable.")
        )(record.ProviderId!, record.NodeId, record.Destination);

    private async Task<ExecRecord> StartProviderAsync(
        string session,
        string agent,
        string id,
        string command,
        string? cwd,
        ProviderExecBackend backend,
        IReadOnlyDictionary<string, string>? environment,
        Action beforeLaunch,
        CancellationToken hardCancellation
    )
    {
        var receipt = await backend.StartAsync(
            command,
            cwd,
            environment,
            beforeLaunch,
            hardCancellation
        );
        return new ExecRecord(
            session,
            id,
            command,
            receipt.Cwd,
            agent,
            backend.NodeId,
            receipt.OutputPath,
            receipt.StartedAt,
            false,
            receipt.Pid,
            ProviderId: backend.ProviderId,
            Reference: receipt.Reference,
            Destination: backend.Destination
        );
    }

    private Task<JsonObject?> ProviderStatusAsync(ExecRecord record)
    {
        lock (record.Observation)
        {
            if (record.Observation.Poll is not { IsCompleted: false })
                record.Observation.Poll = PollProviderAsync(record);
            return record.Observation.Poll;
        }
    }

    private async Task<JsonObject?> PollProviderAsync(ExecRecord record)
    {
        await Task.Yield();
        try
        {
            var observation = await ProviderBackend(record).PollAsync(record.Reference!);
            if (observation.Cwd is not null)
                record.Observation.Cwd = observation.Cwd;
            return observation.Status;
        }
        catch (Exception error)
            when (error
                    is IOException
                        or InvalidOperationException
                        or System.Text.Json.JsonException
            )
        {
            // An unavailable observation is neither an exit nor permission to replay the command.
            return null;
        }
    }

    // Provider log reads for a completion's output tail are bounded so a slow target cannot
    // hold back delivery; an unavailable read is reported as unavailable output.
    private static readonly TimeSpan CompletionOutputBudget = TimeSpan.FromSeconds(5);

    private async Task<string> CompletionMessageAsync(ExecRecord record, JsonObject status)
    {
        if (record.ProviderId is null)
            return await ExecOutput.Completion(record.ToJson(), status);
        using var budget = new CancellationTokenSource(CompletionOutputBudget);
        ExecOutput.Files files;
        try
        {
            files = ProviderOutput(record, record.Cwd, budget.Token);
        }
        catch (InvalidOperationException)
        {
            files = new(
                _ => throw new IOException("Execution provider is unavailable."),
                (_, _, _) => throw new IOException("Execution provider is unavailable.")
            );
        }
        return await ExecOutput.Completion(record.ToJson(), status, files);
    }

    // One result's view of the log: the display capture and the programmatic content state its
    // size once and reuse a read of the same range, so both describe the same snapshot. Each
    // Provider request is an adapter process. A failed request is not remembered.
    private ExecOutput.Files ProviderOutput(ExecRecord record, string? cwd, CancellationToken token)
    {
        var files = ProviderBackend(record).Files(cwd);
        var sizes = new Dictionary<string, long>(StringComparer.Ordinal);
        (string Path, long Offset, int Count, byte[] Bytes)? read = null;
        return new(
            async path =>
            {
                token.ThrowIfCancellationRequested();
                if (sizes.TryGetValue(path, out var known))
                    return known;
                var size = (await files.StatAsync(path, token).WaitAsync(token)).Size;
                sizes[path] = size;
                return size;
            },
            async (path, offset, count) =>
            {
                token.ThrowIfCancellationRequested();
                if (
                    read is { } last
                    && last.Path == path
                    && last.Offset == offset
                    && last.Count == count
                )
                    return last.Bytes;
                var bytes = await files.ReadAsync(path, offset, count, token).WaitAsync(token);
                read = (path, offset, count, bytes);
                return bytes;
            }
        );
    }
}
