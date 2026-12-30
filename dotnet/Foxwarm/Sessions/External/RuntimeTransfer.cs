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

    private static int ToolCutoff(JsonObject[] rows, HostModels catalog, JsonObject settings)
    {
        if (settings["savedFoxwarmSelection"] is JsonObject saved && saved["model"] is not null)
        {
            settings = (JsonObject)settings.DeepClone();
            settings["model"] = saved["model"]!.DeepClone();
        }
        var keep = CompactCandidateBuilder.KeepTokens(catalog.CompactKeepFraction,
            catalog.All.Count == 0 ? double.MaxValue : SessionModelSettings.EffectiveThreshold(settings, catalog), rows);
        return CompactCandidateBuilder.Split(rows, keep);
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

    private static string Excerpt(string line, JsonObject row, int space, bool tool = false)
    {
        var reason = tool ? "historical tool response pruned" : "omitted";
        var marker = $"\n> [… {reason}; ctl history recall msg#{row["__meta"]?["seq"]} …]\n> ";
        var bytes = Encoding.UTF8.GetBytes(line);
        var edge = (space - Encoding.UTF8.GetByteCount(marker)) / 2;
        var first = edge;
        var last = bytes.Length - edge;
        while ((bytes[first] & 0xC0) == 0x80)
            first--;
        while ((bytes[last] & 0xC0) == 0x80)
            last++;
        return Encoding.UTF8.GetString(bytes.AsSpan(0, first)) + marker + Encoding.UTF8.GetString(bytes.AsSpan(last));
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
        var original = rows.Select(Line).ToArray();
        var sizes = original.Select(line => Encoding.UTF8.GetByteCount(line)).ToArray();
        var visible = Enumerable.Range(0, rows.Length).Where(i => sizes[i] > 0).ToArray();
        if (available <= 0)
            return new("", [], 0, 0, visible.Length, 0);
        bool Summary(int i) => rows[i]["__meta"]?["contextBlock"] is not null;
        Handoff Finish(string body, int[] kept, int pruned)
        {
            var images = kept.SelectMany(i => (rows[i]["parts"] as JsonArray ?? []).OfType<JsonObject>())
                .Where(Image).TakeLast(3).ToArray();
            var summaries = kept.Count(Summary);
            return new(header + body + Footer, images, kept.Length - summaries, summaries, visible.Length - kept.Length, pruned);
        }
        if (sizes.Sum(size => (long)size) <= available)
            return Finish(string.Concat(original), visible, 0);

        var lines = original.ToArray();
        var kept = new bool[rows.Length];
        var replacements = new int[rows.Length];
        var left = available;
        foreach (var i in visible.Reverse())
            if (Summary(i) && sizes[i] <= left)
            {
                kept[i] = true;
                left -= sizes[i];
            }

        bool Prose((int Start, int End) group) => group.Start == group.End
            && !CompactCandidateBuilder.Calls(rows[group.Start]) && CompactCandidateBuilder.Role(rows[group.Start]) != "tool";
        long Bytes((int Start, int End) group)
        {
            long size = 0;
            for (var i = group.Start; i <= group.End; i++)
                size += sizes[i];
            return size;
        }
        void Take((int Start, int End) group)
        {
            for (var i = group.Start; i <= group.End; i++)
            {
                kept[i] = true;
                left -= sizes[i];
            }
        }

        // Protect a contiguous suffix at original size, even within a single long turn.
        var groups = CompactCandidateBuilder.Exchanges(rows)
            .Where(group => !Summary(group.Start) && Bytes(group) > 0).ToArray();
        var half = left / 2;
        var recent = groups.Length;
        long tail = 0;
        while (recent > 0 && tail + Bytes(groups[recent - 1]) <= half)
        {
            var group = groups[--recent];
            tail += Bytes(group);
            Take(group);
        }
        var cutoff = recent == groups.Length ? rows.Length : groups[recent].Start;
        var candidates = SessionCompactor.PruneResponses(rows, archive, cutoff, replacements).Rows;
        for (var i = 0; i < cutoff; i++)
        {
            if (replacements[i] == 0)
                continue;
            var shortened = Line(candidates[i]);
            var size = Encoding.UTF8.GetByteCount(shortened);
            if (size >= sizes[i])
            {
                replacements[i] = 0;
                continue;
            }
            lines[i] = shortened;
            sizes[i] = size;
        }
        var remaining = groups.Take(recent).Sum(Bytes);
        if (recent > 0 && recent == groups.Length)
        {
            // Only the newest exchange can exceed the protected half. Share spare
            // bytes across its eligible results, allowing a lone batch to fill R.
            var last = groups[^1];
            var minimum = Bytes(last);
            remaining -= minimum;
            var limit = Math.Max(half, left - remaining);
            var spare = Math.Max(0, limit - minimum);
            long capacity = 0;
            for (var i = last.Start; i <= last.End; i++)
                if (replacements[i] > 0)
                    capacity += Encoding.UTF8.GetByteCount(original[i]) - sizes[i];
            for (var i = last.Start; i <= last.End && spare > 0; i++)
            {
                if (replacements[i] == 0)
                    continue;
                var full = Encoding.UTF8.GetByteCount(original[i]);
                var extra = full - sizes[i];
                var share = (int)Math.Min(extra, spare * extra / capacity);
                capacity -= extra;
                if (share == extra)
                {
                    lines[i] = original[i];
                    replacements[i] = 0;
                }
                else if (rows[i]["parts"] is JsonArray { Count: 1 })
                    lines[i] = Excerpt(original[i], rows[i], sizes[i] + share, tool: true);
                var bytes = Encoding.UTF8.GetByteCount(lines[i]);
                spare -= bytes - sizes[i];
                sizes[i] = bytes;
            }
            if (Prose(last) && sizes[last.Start] > limit && limit >= 256)
            {
                lines[last.Start] = Excerpt(lines[last.Start], rows[last.Start], (int)limit);
                sizes[last.Start] = Encoding.UTF8.GetByteCount(lines[last.Start]);
            }
            if (Bytes(last) <= left)
            {
                Take(last);
                recent--;
            }
            else
                remaining += Bytes(last);
        }

        // A hole needs one range notice, even when earlier human requests make the
        // selection discontinuous. Filling a hole gives its reserved bytes back.
        string Notice(long first, long last) => $"Earlier messages omitted; use ctl history recall msg#{first}-{last}.\n";
        var markerSize = Encoding.UTF8.GetByteCount(Notice(through, through));
        bool Missing(int g) => g >= 0 && g < recent && !kept[groups[g].Start];
        bool Human(int g)
        {
            var row = rows[groups[g].Start];
            return CompactCandidateBuilder.Role(row) == "user"
                && TurnInitiator.FromInput(0, row)?.Kind is "user" or "administrator" or "identity" or "channel";
        }
        var allFit = remaining <= left;
        var gaps = recent > 0 ? 1 : 0;
        foreach (var g in Enumerable.Range(0, recent).Reverse().OrderByDescending(Human))
        {
            var group = groups[g];
            var size = Bytes(group);
            remaining -= size;
            var nextGaps = gaps - 1 + (Missing(g - 1) ? 1 : 0) + (Missing(g + 1) ? 1 : 0);
            var space = allFit ? left : left - nextGaps * markerSize;
            var i = group.Start;
            var prose = Prose(group);
            if (prose && remaining + size > left)
                space = (int)Math.Min(space, Math.Max(8192, left - remaining));
            if (size > space)
            {
                if (!prose || space < 256)
                    continue;
                lines[i] = Excerpt(lines[i], rows[i], space);
                sizes[i] = Encoding.UTF8.GetByteCount(lines[i]);
            }
            Take(group);
            gaps = nextGaps;
        }

        var notices = new Dictionary<int, string>();
        for (var g = 0; g < recent; g++)
        {
            if (!Missing(g))
                continue;
            var start = groups[g].Start;
            while (Missing(g + 1))
                g++;
            if (SessionWait.Number(rows[start]["__meta"]?["seq"]) is not { } first
                || SessionWait.Number(rows[groups[g].End]["__meta"]?["seq"]) is not { } last)
                continue;
            var notice = Notice((long)first, (long)last);
            var size = Encoding.UTF8.GetByteCount(notice);
            if (size <= left)
            {
                notices[start] = notice;
                left -= size;
            }
        }
        // Restore the newest included older results that still fit, skipping large ones.
        for (var i = recent > 0 ? groups[recent - 1].End : -1; i >= 0; i--)
        {
            if (!kept[i] || replacements[i] == 0)
                continue;
            var extra = Encoding.UTF8.GetByteCount(original[i]) - sizes[i];
            if (extra > left)
                continue;
            lines[i] = original[i];
            left -= extra;
            replacements[i] = 0;
        }
        var included = visible.Where(i => kept[i]).ToArray();
        var body = new StringBuilder();
        for (var i = 0; i < rows.Length; i++)
            body.Append(kept[i] ? lines[i] : notices.GetValueOrDefault(i));
        return Finish(body.ToString(), included, included.Sum(i => replacements[i]));
    }

    internal sealed record Native(SessionHistory History, List<ArchiveBlockRecord> Blocks, int Omitted, int Pruned);

    internal static Native ForNative(SessionSnapshot snapshot, IArchiveSession archive, HostModels catalog,
        JsonObject settings, string agent, TimeZoneInfo? zone, JsonArray tools)
    {
        var rows = AcpHistory.Transcript(snapshot, archive).Select(row => row.ToJson()).ToArray();
        var model = catalog.Resolve(SessionWait.Text(settings["model"]));
        var rate = ProviderAudioParts.TokensPerSecondForModel(catalog, model);
        // Apply the planner's 5% margin to the smaller of the model and auto-compact
        // limits. The tools and instructions are part of the next native request too.
        var limit = Math.Min(model.ContextLimit, SessionModelSettings.EffectiveThreshold(settings, catalog))
            * CompactPlannerHistory.InputFraction
            - CompactCandidateBuilder.Tokens(SessionWait.Text(settings["persistentMemorySnapshot"]) ?? "")
            - CompactCandidateBuilder.Tokens(tools.ToJsonText());
        long Cost(JsonObject row) => CompactPlannerHistory.EstimatedTokens(row, rate);
        if (rows.Sum(Cost) <= limit)
            return new(SessionHistory.FromJson(rows), [], 0, 0);
        var replacements = new int[rows.Length];
        var trimmed = SessionCompactor.PruneResponses(rows, archive, ToolCutoff(rows, catalog, settings), replacements);
        rows = trimmed.Rows;
        var used = rows.Sum(Cost);
        if (used <= limit)
            return new(SessionHistory.FromJson(rows), [], 0, trimmed.Replaced);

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
        return new(SessionHistory.FromJson(history), blocks, end - anchor, trimmed.Replaced - replacements[anchor..end].Sum());
    }
}
