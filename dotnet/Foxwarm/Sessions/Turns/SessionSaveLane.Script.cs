using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// The sender supplies this only after resolving and authorizing the real source and target.
// The parent save lane decides whether the binding is still live at admission.
internal sealed record ScriptCandidate(string Child, IReadOnlyList<string> Aliases, JsonObject Event)
{
    internal string? ReservedFor { get; set; }
    internal bool ScriptOnly { get; init; }
}

public sealed partial class SessionSaveLane
{
    internal const string Listeners = "scriptListeners";

    internal Task BindScriptAsync(string id, string? child = null) =>
        MutateQueueAsync((_, meta, _) =>
        {
            var listeners = (JsonObject)(meta[Listeners] ??= new JsonObject());
            if (child is null)
                listeners[id] = new JsonObject();
            else if (listeners[id] is JsonObject children)
                children[child] = false;
            else
                throw new InvalidOperationException("The listening script is no longer running.");
            return id;
        });

    internal Task ExpectScriptReportAsync(string child, IReadOnlyList<string> aliases) =>
        MutateQueueAsync((_, meta, _) =>
        {
            if (meta[Listeners] is JsonObject listeners)
                foreach (var (id, value) in listeners)
                {
                    if (value is not JsonObject children)
                        continue;
                    var key = children.ContainsKey(child) ? child : aliases.FirstOrDefault(children.ContainsKey);
                    if (key is null || children[key]?.GetValue<bool>() != true)
                        continue;
                    children[key] = false;
                    return id;
                }
            return null;
        });

    private QueueItem? ReserveForScript(JsonObject meta, QueueItem item, ScriptCandidate candidate)
    {
        if (meta[Listeners] is JsonObject listeners)
            foreach (var (id, value) in listeners)
            {
                if (value is not JsonObject children)
                    continue;
                var key = children.ContainsKey(candidate.Child) ? candidate.Child
                    : candidate.Aliases.FirstOrDefault(children.ContainsKey);
                if (key is null)
                    continue;
                var kind = SessionWait.Text(candidate.Event["event"]);
                if (kind == "idle" && children[key]?.GetValue<bool>() == true)
                    return null;
                if (kind == "deleted")
                    children.Remove(key);
                else
                    children[key] = true;
                candidate.ReservedFor = id;
                var fields = new JsonObject
                {
                    ["scriptRunId"] = id,
                    ["scriptEvent"] = entry.State.RedactForHistory(candidate.Event, "input").DeepClone(),
                    ["scriptTrigger"] = item.Trigger,
                    ["scriptOnly"] = candidate.ScriptOnly,
                };
                return item with { OpenFields = fields, Trigger = false };
            }
        return candidate.ScriptOnly ? null : item;
    }

    // The run has already committed its next snapshot or outcome. A crash between the two
    // commits leaves the same ID in both places; repeating this operation is harmless.
    internal Task SettleScriptAsync(string id, string? acknowledged, bool close) =>
        MutateQueueAsync((state, meta, queue) =>
        {
            if (meta[Listeners] is not JsonObject listeners || !listeners.ContainsKey(id))
                return null;
            if (close)
            {
                listeners.Remove(id);
                if (listeners.Count == 0)
                    meta.Remove(Listeners);
            }
            var changed = close;
            var original = queue.ToArray();
            queue.Clear();
            foreach (var item in original)
            {
                if (item.ScriptRunId != id)
                    queue.Add(item);
                else if (acknowledged is not null && SessionWait.Text(item.ScriptEvent?["id"]) == acknowledged)
                    changed = true;
                else if (!close)
                    queue.Add(item);
                else if (item.OpenFields?["scriptOnly"]?.GetValue<bool>() != true)
                {
                    var released = item with
                    {
                        OpenFields = null,
                        Trigger = item.OpenFields!["scriptTrigger"]!.GetValue<bool>(),
                    };
                    released = ShapeDelivery(state, meta, released, null);
                    queue.AddRange(SessionWait.Apply(meta, released, state.Clock.Zone));
                }
            }
            return changed ? id : null;
        });
}
