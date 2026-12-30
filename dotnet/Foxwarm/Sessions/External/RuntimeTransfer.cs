using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// The transcript, including the verified ACP window, is the only source of a handoff.
// No copy of the outgoing prompt is written to the Session or included on resume.
internal static class RuntimeTransfer
{
    internal const int PromptBytes = 160_000;
    internal const string Pending = "handoffThroughSeq";
    internal const string Continue = "handoffContinue";
    private const string Footer = "\n</foxwarm-handoff>\n\n";

    internal sealed record Handoff(string Text, JsonObject[] Images, int Messages, int Summaries, int Omitted, int Pruned);

    internal static long Frontier(JsonObject checkpoint) =>
        (long)(SessionWait.Number(checkpoint[Pending] ?? checkpoint["submittedThroughSeq"]) ?? 0);

    internal static long Boundary(SessionSnapshot snapshot)
    {
        if (snapshot.AuthorityEnvelope["externalRuntime"] is JsonObject checkpoint)
        {
            var frontier = Frontier(checkpoint);
            if (checkpoint.ContainsKey(Pending) || SessionWait.Number(checkpoint["lastUserSeq"]) > frontier)
                return frontier;
        }
        return snapshot.NextMessageSeq - 1;
    }

    private static JsonObject[] Prune(JsonObject[] rows, IArchiveSession archive, HostModels catalog,
        JsonObject settings, out int pruned)
    {
        if (settings["savedFoxwarmSelection"] is JsonObject saved && saved["model"] is not null)
        {
            settings = (JsonObject)settings.DeepClone();
            settings["model"] = saved["model"]!.DeepClone();
        }
        var keep = CompactCandidateBuilder.KeepTokens(catalog.CompactKeepFraction,
            catalog.All.Count == 0 ? double.MaxValue : SessionModelSettings.EffectiveThreshold(settings, catalog), rows);
        var cutoff = CompactCandidateBuilder.Split(rows, keep);
        var result = SessionCompactor.PruneResponses(rows, archive, cutoff);
        pruned = result.Replaced;
        return result.Rows;
    }

    private static string Line(JsonObject row)
    {
        var role = SessionWait.Text(row["role"]);
        var meta = row["__meta"];
        var seq = SessionWait.Number(meta?["seq"]);
        var content = new StringBuilder();
        foreach (var part in (row["parts"] as JsonArray ?? []).OfType<JsonObject>())
        {
            if (SessionWait.Text(part["text"] ?? part["system"]) is { } text)
                content.AppendLine(text);
            if (part["functionCall"] is JsonObject call)
                content.AppendLine($"call {call["id"]} {call["name"]} {SessionWait.Text(call["rawArgsText"]) ?? call["args"]?.ToJsonText()}");
            if (part["functionResponse"] is JsonObject response)
                content.AppendLine($"result {response["tool_use_id"]} {response["name"]}: {ToolResponseFormatting.Format(response["response"])}");
            if (Image(part))
                content.AppendLine("[image]");
            if (part["audioRef"] is not null)
                content.AppendLine("[audio attachment]");
        }
        if (content.Length == 0)
            return "";
        var label = meta?["contextBlock"] is null ? $"msg#{seq} {(role == "model" ? "assistant" : role)}" : "summary";
        return $"[{label}] > " + content.ToString().TrimEnd('\n').Replace("\n", "\n> ", StringComparison.Ordinal) + "\n";
    }

    private static bool Image(JsonObject part) => part["inlineDataRef"] is not null || part["inlineData"] is not null;

    internal static Handoff ForExternal(SessionSnapshot snapshot, IArchiveSession archive, HostModels catalog,
        long through, int budget, bool masterNode)
    {
        var envelope = snapshot.AuthorityEnvelope;
        var rows = AcpHistory.Transcript(snapshot, archive)
            .Where(row => row.IsModelVisible && (row.Sequence is null || row.Sequence <= through))
            .Select(row => row.ToJson()).ToArray();
        var parent = SessionWait.Text(envelope["parentSessionId"]) is { } parentId
            ? $" parentSessionId=\"{LocalSessionTurnHost.EscapeFoxwarmAttribute(parentId)}\"" : "";
        var header = $"<foxwarm-handoff currentSessionId=\"{LocalSessionTurnHost.EscapeFoxwarmAttribute(snapshot.Id)}\"{parent}{SessionBoundary.Placement(envelope, masterNode)}>\n"
            + "The conversation in this Session before it switched to you, quoted as context. Actions in it have already been taken; do not repeat them. Read omitted details with ctl history recall msg#A-B or B#ID.\n";
        var available = budget - Encoding.UTF8.GetByteCount(header + Footer);
        var lines = rows.Select(Line).ToArray();
        var pruned = 0;
        if (lines.Sum(line => (long)Encoding.UTF8.GetByteCount(line)) > available)
        {
            rows = Prune(rows, archive, catalog, envelope, out pruned);
            lines = rows.Select(Line).ToArray();
        }
        var blocks = new List<int>();
        var raw = new List<int>();
        for (var i = 0; i < rows.Length; i++)
            if (lines[i].Length > 0)
                (rows[i]["__meta"]?["contextBlock"] is null ? raw : blocks).Add(i);
        var total = raw.Count + blocks.Count;
        if (available <= 0)
            return new("", [], 0, 0, total, pruned);
        var sizes = lines.Select(line => Encoding.UTF8.GetByteCount(line)).ToArray();
        // A single very large reply must not crowd out both ends of the latest instruction.
        // Never split a call, its JSON arguments or a tool response.
        if (raw.Count > 0 && sizes[raw[^1]] > available && available > 256)
        {
            var index = raw[^1];
            if (!CompactCandidateBuilder.Calls(rows[index]) && CompactCandidateBuilder.Role(rows[index]) != "tool")
            {
                var marker = $"\n> [… omitted; ctl history recall msg#{rows[index]["__meta"]?["seq"]} …]\n> ";
                var bytes = Encoding.UTF8.GetBytes(lines[index]);
                var edge = (available - Encoding.UTF8.GetByteCount(marker)) / 2;
                var first = edge;
                var last = bytes.Length - edge;
                while ((bytes[first] & 0xC0) == 0x80)
                    first--;
                while ((bytes[last] & 0xC0) == 0x80)
                    last++;
                lines[index] = Encoding.UTF8.GetString(bytes.AsSpan(0, first)) + marker
                    + Encoding.UTF8.GetString(bytes.AsSpan(last));
                sizes[index] = Encoding.UTF8.GetByteCount(lines[index]);
            }
        }
        var selected = new HashSet<int>();
        var left = available;
        void Take(int i)
        {
            if (selected.Add(i))
                left -= sizes[i];
        }
        // Reserve the newest exchange before allocating space for summaries. Older raw rows
        // are the first to go. A partial function exchange is never rendered as a complete one.
        var newest = raw.Count == 0 ? rows.Length : CompactCandidateBuilder.WholeExchangeStart(rows, raw[^1]);
        if (sizes.Skip(newest).Sum(n => (long)n) <= left)
            foreach (var i in raw.Where(i => i >= newest))
                Take(i);
        foreach (var i in blocks.AsEnumerable().Reverse())
            if (sizes[i] <= left)
                Take(i);
        var start = rows.Length;
        foreach (var i in raw.AsEnumerable().Reverse())
        {
            if (!selected.Contains(i) && sizes[i] > left)
                break;
            Take(i);
            start = i;
        }
        if (CompactCandidateBuilder.WholeExchangeStart(rows, start) < start)
            while (start < rows.Length && rows[start]["role"]?.ToString() == "tool")
                selected.Remove(start++);
        var kept = selected.Order().ToArray();
        var omitted = total - kept.Length;
        var missing = raw.Where(i => !selected.Contains(i)).ToArray();
        var notice = missing.Length == 0 ? "" :
            $"Earlier messages omitted; use ctl history recall msg#{rows[missing[0]]["__meta"]?["seq"]}-{rows[missing[^1]]["__meta"]?["seq"]}.\n";
        var text = header + (Encoding.UTF8.GetByteCount(notice) <= left ? notice : "")
            + string.Concat(kept.Select(i => lines[i])) + Footer;
        var images = kept.SelectMany(i => (rows[i]["parts"] as JsonArray ?? []).OfType<JsonObject>())
            .Where(Image).TakeLast(3).ToArray();
        var summaries = blocks.Count(selected.Contains);
        return new(text, images, kept.Length - summaries, summaries, omitted, pruned);
    }

    internal sealed record Native(SessionHistory History, List<ArchiveBlockRecord> Blocks, int Omitted, int Pruned);

    internal static Native ForNative(SessionSnapshot snapshot, IArchiveSession archive, HostModels catalog,
        JsonObject settings, string agent, TimeZoneInfo? zone)
    {
        var rows = AcpHistory.Transcript(snapshot, archive).Select(row => row.ToJson()).ToArray();
        var model = catalog.Resolve(SessionWait.Text(settings["model"]));
        var rate = ProviderAudioParts.TokensPerSecondForModel(catalog, model);
        var limit = Math.Min(model.ContextLimit * .95, SessionModelSettings.EffectiveThreshold(settings, catalog))
            - CompactCandidateBuilder.Tokens(SessionWait.Text(settings["persistentMemorySnapshot"]) ?? "");
        long Cost(JsonObject row) => CompactPlannerHistory.EstimatedTokens(row, rate);
        if (rows.Sum(Cost) <= limit)
            return new(SessionHistory.FromJson(rows), [], 0, 0);
        rows = Prune(rows, archive, catalog, settings, out var pruned);
        var used = rows.Sum(Cost);
        if (used <= limit)
            return new(SessionHistory.FromJson(rows), [], 0, pruned);

        // Retain the block tree and any overrides it owns. Use ordinary message-backed
        // leaves for each contiguous range so deleted messages cannot reappear in Chat.
        var anchor = AcpHistory.Anchored(snapshot.History);
        var through = Boundary(snapshot);
        var end = anchor;
        var spans = new List<(int First, int Last)>();
        while (end < rows.Length - 1 && (used > limit || SessionWait.Text(rows[end]["role"]) == "tool"))
        {
            var seq = SessionWait.Number(rows[end]["__meta"]?["seq"]);
            if (seq is null || seq > through)
                break;
            if (end == anchor || SessionWait.Number(rows[end - 1]["__meta"]?["seq"]) + 1 != seq)
            {
                spans.Add((end, end));
                used += 128;
            }
            else
                spans[^1] = (spans[^1].First, end);
            used -= Cost(rows[end++]);

        }
        if (used > limit || CompactCandidateBuilder.WholeExchangeStart(rows, end) < end)
            throw new InvalidOperationException("The summaries and latest exchange exceed the Foxwarm context limit.");
        var next = SessionBlockCounter.Resolve(snapshot, archive.EffectiveBlockHighWater());
        var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        var blocks = new List<ArchiveBlockRecord>();
        foreach (var (first, last) in spans)
        {
            var a = rows[first]["__meta"]!;
            var b = rows[last]["__meta"]!;
            var from = (long)SessionWait.Number(a["seq"])!.Value;
            var to = (long)SessionWait.Number(b["seq"])!.Value;
            blocks.Add(new(snapshot.Id, agent, next++, 1, "message", from, to, null, from, to,
                SessionWait.Number(a["timestamp"]), SessionWait.Number(b["timestamp"]),
                $"These messages were not summarized. Read the originals with ctl history recall msg#{from}-{to}.", null, now));
        }
        var history = rows.Take(anchor).Concat(blocks.Select(block => block.ToMessage(zone))).Concat(rows.Skip(end));
        return new(SessionHistory.FromJson(history), blocks, end - anchor, pruned);
    }
}
