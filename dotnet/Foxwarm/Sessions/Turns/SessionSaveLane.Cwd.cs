using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

public sealed partial class SessionSaveLane
{
    internal Task<(bool Changed, string? Previous, string? Current)> CommitCwdAsync(
        string? value,
        bool preserveWhitespace = false,
        Func<bool>? condition = null
    )
    {
        var normalized =
            value is null ? ""
            : preserveWhitespace ? value
            : SessionGoal.Trim(value);
        return CommitPlacementAsync(
            "cwd",
            normalized.Length == 0 ? null : normalized,
            clearCwd: false,
            skipUnchanged: true,
            condition
        );
    }

    private async Task<(bool Changed, string? Previous, string? Current)> CommitPlacementAsync(
        string key,
        string? next,
        bool clearCwd,
        bool skipUnchanged,
        Func<bool>? condition = null
    )
    {
        void Apply(JsonObject envelope)
        {
            if (next is null)
                envelope.Remove(key);
            else
                envelope[key] = next;
            if (clearCwd)
                envelope.Remove("cwd");
        }

        (bool Changed, string? Previous, string? Current) result = default;
        await EnqueueOperationAsync(async () =>
        {
            using var admission = entry.AdmitMutation();
            if (condition?.Invoke() == false)
                return;
            var operation = entry.WithState(state =>
            {
                var snapshot = state.Snapshot();
                var envelope = (JsonObject)snapshot.AuthorityEnvelope.DeepClone();
                result = (
                    !JsonNode.DeepEquals(
                        envelope[key],
                        next is null ? null : JsonValue.Create(next)
                    ),
                    SessionWait.Text(envelope[key]),
                    next
                );
                Apply(envelope);
                return snapshot with { AuthorityEnvelope = envelope };
            });
            if (skipUnchanged && !result.Changed)
                return;
            operation = await PrepareGoalOnlyAsync(operation).ConfigureAwait(false);
            void Publish()
            {
                entry.WithState(state => Apply(state.AuthorityEnvelope));
                PublishGoalOnly(operation);
                entry.InvokeCommitted(entry.Snapshot());
            }
            try
            {
                await store.CommitAsync(operation, SaveKind.Strict);
            }
            catch (AuthorityCommittedException)
            {
                Publish();
                throw;
            }
            Publish();
        });
        return result;
    }
}
