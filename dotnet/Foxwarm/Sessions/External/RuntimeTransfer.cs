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

    // Use /compact --tools eligibility and Archive checks, then apply candidates oldest
    // first. A final parallel batch shares the reduction in proportion to what each
    // result can spare. The call and all its results still travel together.
    private static long TrimTools(JsonObject[] rows, IArchiveSession archive, string[] lines, int[] sizes,
        int[] replacements, int lastStart, long remaining, int available)
    {
        var candidates = SessionCompactor.PruneResponses(rows, archive, rows.Length, replacements).Rows;
        long spare = 0;
        for (var i = lastStart; i < rows.Length; i++)
            if (replacements[i] > 0)
                spare += Math.Max(0, sizes[i] - Encoding.UTF8.GetByteCount(Line(candidates[i])));
        for (var i = 0; i < rows.Length; i++)
        {
            if (remaining <= available)
            {
                Array.Clear(replacements, i, rows.Length - i);
                break;
            }
            if (replacements[i] == 0)
                continue;
            var shorter = Line(candidates[i]);
            var bytes = Encoding.UTF8.GetByteCount(shorter);
            var saving = sizes[i] - bytes;
            if (saving <= 0)
            {
                replacements[i] = 0;
                continue;
            }
            if (i >= lastStart)
            {
                // Only expand single-result rows; other parts can be exempt.
                if (spare > remaining - available && rows[i]["parts"] is JsonArray { Count: 1 })
                {
                    var reduction = (int)Math.Ceiling((remaining - available) * (double)saving / spare);
                    shorter = Excerpt(lines[i], rows[i], sizes[i] - reduction, tool: true);
                    bytes = Encoding.UTF8.GetByteCount(shorter);
                }
                spare -= saving;
            }
            remaining -= sizes[i] - bytes;
            lines[i] = shorter;
            sizes[i] = bytes;
        }
        return remaining;
    }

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
        var groups = CompactCandidateBuilder.Exchanges(rows).ToArray();
        var sizes = lines.Select(line => Encoding.UTF8.GetByteCount(line)).ToArray();
        var replacements = new int[rows.Length];
        long Bytes((int Start, int End) group)
        {
            long size = 0;
            for (var i = group.Start; i <= group.End; i++)
                size += sizes[i];
            return size;
        }
        var total = sizes.Count(size => size > 0);
        if (available <= 0)
            return new("", [], 0, 0, total, 0);
        bool Summary(int i) => rows[i]["__meta"]?["contextBlock"] is not null;
        var raw = Enumerable.Range(0, rows.Length).Where(i => sizes[i] > 0 && !Summary(i)).ToArray();
        var newest = raw.Length == 0 ? -1 : raw[^1];
        var remaining = sizes.Sum(size => (long)size);
        if (remaining > available)
        {
            var lastStart = newest < 0 ? rows.Length : groups.Last(group => group.Start <= newest).Start;
            remaining = TrimTools(rows, archive, lines, sizes, replacements, lastStart, remaining, available);
        }

        // Reserve summaries, then a contiguous recent suffix regardless of role.
        // Prefer a turn boundary when it falls within the half-budget suffix.
        var recentSpace = Math.Max(0, available - groups.Where(g => Summary(g.Start)).Sum(Bytes)) / 2;
        var recent = rows.Length;
        var turn = rows.Length;
        foreach (var group in groups.Reverse())
        {
            if (Summary(group.Start) || (recentSpace -= Bytes(group)) < 0)
                break;
            recent = group.Start;
            if (CompactCandidateBuilder.Role(rows[recent]) == "user")
                turn = recent;
        }
        if (turn < rows.Length)
            recent = turn;
        int Priority((int Start, int End) group)
        {
            var row = rows[group.Start];
            if (Summary(group.Start))
                return 0;
            if (group.Start >= recent || group.Start <= newest && newest <= group.End)
                return 1;
            return CompactCandidateBuilder.Role(row) == "user"
                && TurnInitiator.FromInput(0, row)?.Kind is "user" or "administrator" or "identity" or "channel" ? 2 : 3;
        }
        var selected = new HashSet<int>();
        var left = available;
        foreach (var group in groups.Reverse().OrderBy(Priority))
        {
            var size = Bytes(group);
            remaining -= size;
            var index = group.Start;
            var prose = index == group.End && !Summary(index) && !CompactCandidateBuilder.Calls(rows[index])
                && CompactCandidateBuilder.Role(rows[index]) != "tool";
            // Use spare room for both ends of long text. Under contention, keep
            // an 8 KiB excerpt so one reply cannot displace all older requests.
            var space = prose && (size > left || index < recent)
                ? (int)Math.Min(left, Math.Max(8192, left - remaining)) : left;
            if (size > space)
            {
                if (!prose || space < 256)
                    continue;
                lines[index] = Excerpt(lines[index], rows[index], space);
                sizes[index] = Encoding.UTF8.GetByteCount(lines[index]);
            }
            for (var i = group.Start; i <= group.End; i++)
                if (sizes[i] > 0)
                {
                    selected.Add(i);
                    left -= sizes[i];
                }
        }
        var kept = selected.Order().ToArray();
        var omitted = total - kept.Length;
        var missing = raw.Where(i => !selected.Contains(i)).ToArray();
        var notice = missing.Length == 0 ? "" :
            $"Earlier messages omitted; use ctl history recall msg#{rows[missing[0]]["__meta"]?["seq"]}-{rows[missing[^1]]["__meta"]?["seq"]}.\n";
        var text = header + (Encoding.UTF8.GetByteCount(notice) <= left ? notice : "")
            + string.Concat(kept.Select(i => lines[i])) + Footer;
        var images = kept.SelectMany(i => (rows[i]["parts"] as JsonArray ?? []).OfType<JsonObject>())
            .Where(Image).TakeLast(3).ToArray();
        var summaries = kept.Count(Summary);
        return new(text, images, kept.Length - summaries, summaries, omitted, kept.Sum(i => replacements[i]));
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
