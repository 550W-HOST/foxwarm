using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Sessions;

// A one-way projection for the voice service. Keep it separate from the Session's
// request preparation, including its reversible redaction cache and reverse map.
internal static class LiveBackground
{
    internal static async Task<JsonObject> CaptureAsync(SessionManager sessions, SessionOwner owner, CancellationToken token)
    {
        var meta = owner.Metadata();
        var brief = meta.Brief is null ? null : SessionWait.Text((await sessions.ReadBriefAsync(meta.Id, token))["text"]);
        var activity = owner.Entry.Foreground.Activity;
        var options = TextRedactionView.Candidates(sessions.Models.Capture(), meta.Model).FirstOrDefault()?.Options;
        string Redact(string text) => sessions.Secrets?.Redact(text, "live", meta.Id) ?? text;
        var snapshot = Collect(meta.DisplayName ?? meta.Id, activity, brief, owner.HistorySnapshot(), Redact);
        if (options is null)
            return snapshot;

        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(1));
            using var client = ProviderHttpRequest.CreateClient(sessions.Capabilities.Egress);
            var redactor = sessions.Secrets!.TextRedactor();
            var slots = snapshot.Where(pair => pair.Value is JsonValue).Select(pair => (Row: snapshot, pair.Key)).ToList();
            if (snapshot["recent"] is JsonArray recent)
                slots.AddRange(recent.OfType<JsonObject>().Select(message => (message, "text")));
            var texts = slots.Select(slot => slot.Row[slot.Key]!.GetValue<string>()).ToArray();
            var spans = await redactor.DetectBatchAsync(client, options, texts, timeout.Token);
            var known = redactor.KnownSnapshot();
            for (var i = 0; i < slots.Count; i++)
            {
                var (row, key) = slots[i];
                var masked = TextRedactor.Apply(texts[i], spans[i]);
                row[key] = Clip(key, TextRedactor.Apply(masked, redactor.FindKnown(known, masked, options)));
            }
        }
        catch (Exception) when (!token.IsCancellationRequested)
        {
            // History and the brief can contain restored originals. Only the name
            // and a pre-restoration tool caption can survive an unavailable detector.
            snapshot.Remove("brief");
            snapshot.Remove("recent");
        }
        return snapshot;
    }

    internal static JsonObject Collect(string name, string? activity, string? brief,
        IReadOnlyList<HistoryMessage> history, Func<string, string> redact)
    {
        var snapshot = new JsonObject { ["name"] = Clip("name", redact(name)) };
        if (!string.IsNullOrWhiteSpace(activity))
            snapshot["activity"] = Clip("activity", redact(activity));
        if (!string.IsNullOrWhiteSpace(brief))
            snapshot["brief"] = Clip("brief", redact(brief));
        var recent = new JsonArray();
        for (var i = history.Count - 1; i >= Math.Max(0, history.Count - 96) && recent.Count < 6; i--)
        {
            var row = history[i];
            var text = SessionAutoTitle.DirectUserText(row) ?? SessionReplyExcerpt.CommittedText(row);
            if (string.IsNullOrWhiteSpace(text) || text.Contains("NO_ACTION"))
                continue;
            recent.Insert(0, new JsonObject
            {
                ["role"] = row.Role == "user" ? "user" : "assistant",
                ["text"] = Clip("text", redact(text)),
            });
        }
        if (recent.Count > 0)
            snapshot["recent"] = recent;
        return snapshot;
    }

    private static string Clip(string field, string text) => ContextPreviewRenderer.Clip(
        LiveText.Mask(text.Trim()), field switch { "name" => 96, "activity" => 200, "brief" => 640, _ => 320 });
}
