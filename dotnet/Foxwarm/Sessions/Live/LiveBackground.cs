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
        var name = meta.DisplayName ?? meta.Id;
        var history = owner.HistorySnapshot();
        if (options is null)
            return Collect(name, activity?.Text, brief, history, Redact);

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(2));
        try
        {
            using var client = ProviderHttpRequest.CreateClient(sessions.Capabilities.Egress);
            var redactor = sessions.Secrets!.TextRedactor();
            var known = redactor.KnownSnapshot();
            string MaskKnown(string text)
            {
                var masked = Redact(text);
                return TextRedactor.Apply(masked, redactor.FindKnown(known, masked, options));
            }
            // A private value can straddle the visible limit. Match known values
            // on the full field and let the detector see beyond that limit too.
            var snapshot = Collect(name, activity?.Text, brief, history, MaskKnown, lookahead: 128);
            var slots = snapshot.Where(pair => pair.Value is JsonValue).Select(pair => (Row: snapshot, pair.Key)).ToList();
            if (snapshot["recent"] is JsonArray recent)
                slots.AddRange(recent.OfType<JsonObject>().Select(message => (message, "text")));
            var texts = slots.Select(slot => slot.Row[slot.Key]!.GetValue<string>()).ToArray();
            var spans = await redactor.DetectBatchAsync(client, options, texts, timeout.Token);
            for (var i = 0; i < slots.Count; i++)
            {
                var (row, key) = slots[i];
                row[key] = Clip(key, TextRedactor.Apply(texts[i], spans[i]));
            }
            return snapshot;
        }
        catch (Exception error) when (!token.IsCancellationRequested)
        {
            if (timeout.IsCancellationRequested || error is TextRedactionException { Kind: TextRedactionFailureKind.Timeout })
                MainLog.Diagnostic("Live background redaction timed out; omitting the display name, brief and recent chat.");
            // Even an automatic title can contain a restored private value.
            return Collect(meta.Id, activity is { FromWire: true } ? activity.Text : null, null, [], Redact);
        }
    }

    internal static JsonObject Collect(string name, string? activity, string? brief,
        IReadOnlyList<HistoryMessage> history, Func<string, string> redact, int lookahead = 0)
    {
        var snapshot = new JsonObject { ["name"] = Clip("name", redact(name), lookahead) };
        if (!string.IsNullOrWhiteSpace(activity))
            snapshot["activity"] = Clip("activity", redact(activity), lookahead);
        if (!string.IsNullOrWhiteSpace(brief))
            snapshot["brief"] = Clip("brief", redact(brief), lookahead);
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
                ["text"] = Clip("text", redact(text), lookahead),
            });
        }
        if (recent.Count > 0)
            snapshot["recent"] = recent;
        return snapshot;
    }

    private static string Clip(string field, string text, int lookahead = 0) => ContextPreviewRenderer.Clip(
        LiveText.Mask(text.Trim()), lookahead + (field switch { "name" => 96, "activity" => 200, "brief" => 640, _ => 320 }));
}
