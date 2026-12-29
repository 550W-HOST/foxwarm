using System.Globalization;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed class WebSendConflict(string code) : Exception(code)
{
    internal string Code { get; } = code;
}

// The timestamp is part of the logical ID, so later attempts cannot extend its lifetime.
internal sealed record WebSend(string Scope, string Sender, string Id, int Attempt)
{
    internal const string Instance = "webSendInstance";
    internal const string Receipts = "webSendReceipts";
    private const long Lifetime = 7 * 24 * 60 * 60 * 1000L;
    internal string Key => $"{Id}:{Sender}";

    internal static bool ValidId(string? id) => id is { Length: 46 } && id[13] == '-'
        && long.TryParse(id.AsSpan(0, 13), NumberStyles.None, CultureInfo.InvariantCulture, out _)
        && id.AsSpan(14).IndexOfAnyExcept("0123456789abcdef") < 0;

    private static long Started(string key) => long.Parse(key.AsSpan(0, 13), CultureInfo.InvariantCulture);

    // Zero is terminal acceptance. A positive value closes every attempt through that number.
    internal int? Read(JsonObject meta)
    {
        if (SessionWait.Text(meta[Instance]) is not { } instance || Scope != $"{instance}:{Sender}")
            throw new WebSendConflict("send_scope_changed");
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (Started(Id) <= now - Lifetime || Started(Id) > now + 300_000)
            throw new WebSendConflict("send_expired");
        return (int?)SessionWait.Number(meta[Receipts]?[Key]);
    }

    internal void Stage(JsonObject meta, int value)
    {
        var rows = (meta[Receipts] ??= new JsonObject()).AsObject();
        var cutoff = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() - Lifetime;
        foreach (var key in rows.Select(row => row.Key).Where(key => Started(key) <= cutoff).ToArray())
            rows.Remove(key);
        rows[Key] = value;
    }
}

public sealed partial class SessionSaveLane
{
    private readonly HashSet<string> unsyncedWebSends = new(StringComparer.Ordinal);

    internal Task<bool> AdmitWebSendAsync(QueueItem item, WebSend send, Action? check) =>
        AdmitWithReceiptAsync(item, null, beforeAdmission: check, webSend: send);

    internal async Task<string> WebSendInstanceAsync(Action check)
    {
        using var input = entry.InputAdmission?.Invoke();
        using var mutation = entry.AdmitMutation();
        string? instance = null;
        await EnqueueOperationAsync(async () =>
        {
            check();
            instance = entry.WithState(state => SessionWait.Text(state.Meta[WebSend.Instance]));
            if (instance is not null) return;
            var staged = entry.SnapshotForPersistence();
            instance = Guid.NewGuid().ToString("N");
            staged.Meta[WebSend.Instance] = instance;
            await CommitWaitSnapshotAsync(staged, check);
            entry.WithState(state => state.Meta[WebSend.Instance] = instance);
        });
        return instance!;
    }

    // A post-rename failure published the input but did not return to ingress. The first
    // request confirming durability also owes the original runnable-work check.
    private async Task<bool> ConfirmWebSendAsync(WebSend send, Action? check)
    {
        if (!unsyncedWebSends.Contains(send.Key)) return false;
        await CommitWaitSnapshotAsync(entry.SnapshotForPersistence(), check);
        unsyncedWebSends.Remove(send.Key);
        return true;
    }

    internal async Task<(bool Accepted, bool Trigger)> CloseWebSendAsync(WebSend send, Action check)
    {
        using var input = entry.InputAdmission?.Invoke();
        using var mutation = entry.AdmitMutation();
        var result = (Accepted: false, Trigger: false);
        await EnqueueOperationAsync(async () =>
        {
            check();
            var prior = entry.WithState(state => send.Read(state.Meta));
            if (prior == 0 || prior >= send.Attempt)
            {
                var confirmed = await ConfirmWebSendAsync(send, check);
                result = (prior == 0, prior == 0 && confirmed);
                return;
            }
            var staged = entry.SnapshotForPersistence();
            send.Stage(staged.Meta, send.Attempt);
            void Publish(SessionState state) => state.Meta[WebSend.Receipts] = staged.Meta[WebSend.Receipts]!.DeepClone();
            try
            {
                await CommitWaitSnapshotAsync(staged, check);
            }
            catch (AuthorityCommittedException)
            {
                entry.WithState(Publish);
                unsyncedWebSends.Add(send.Key);
                throw;
            }
            entry.WithState(Publish);
            unsyncedWebSends.Remove(send.Key);
        });
        return result;
    }
}
