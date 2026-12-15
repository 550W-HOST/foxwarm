using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

internal sealed class PortableBounds
{
    internal const int MiB = 1 << 20;
    internal const int Wire = 512 * MiB;
    internal const int Structured = 256 * MiB;
    internal const int Records = 200_000;
    internal const int Members = 2_000;
    internal const int Files = 20_000;
    internal const int Media = 4_096;
    internal const int Chain = 128;
    internal const int Control = 64 * 1024;
    internal const int Frame = 2 * MiB;
    internal const int Depth = 48;
    internal const int Tokens = 100_000;
    internal const int Authority = 16 * MiB;
    internal const int AuthorityTokens = 250_000;
    internal const int FileBytes = 64 * MiB;
    internal const int ImageBytes = 32 * MiB;
    internal const int AudioBytes = 37 * MiB;
    internal const long SafeInteger = 9_007_199_254_740_991;

    private int records,
        members,
        files,
        media,
        structured,
        sessionBytes,
        sessionTokens;
    private readonly Dictionary<PortableTag, PortableCount> counts = [];
    internal long Length { get; private set; } = PortablePackage.MagicLength;
    internal PortableCount[] Inventory => counts.Values.OrderBy(item => item.Tag).ToArray();

    // Charge the declaration before allocating or reading even the JSON part of this frame.
    internal void Admit(PortableTag tag, int json, int payload, long fileLimit)
    {
        var maxJson = tag is PortableTag.Header or PortableTag.Trailer ? Control : Frame;
        var maxPayload = tag switch
        {
            PortableTag.File => Math.Min(FileBytes, fileLimit),
            PortableTag.Media => AudioBytes,
            _ => 0,
        };
        if (json is < 2 || json > maxJson || payload < 0 || payload > maxPayload)
            throw new InvalidDataException("Invalid Agent package frame length.");
        Length += PortablePackage.FrameLength + json + payload;
        structured += json;
        if (
            Length > Wire
            || structured > Structured
            || ++records > Records
            || tag == PortableTag.Member && ++members > Members
            || tag is PortableTag.Directory or PortableTag.File && ++files > Files
            || tag == PortableTag.Media && ++media > Media
        )
            throw new InvalidDataException("Agent package exceeds a transfer limit.");
        if (tag == PortableTag.Trailer)
            return;
        var old = counts.GetValueOrDefault(tag);
        counts[tag] = new(
            tag,
            (old?.Count ?? 0) + 1,
            (old?.JsonBytes ?? 0) + json,
            (old?.PayloadBytes ?? 0) + payload
        );
    }

    internal void ChargeAuthority(PortableTag tag, int bytes, int tokens)
    {
        if (tag == PortableTag.Authority)
            sessionBytes = sessionTokens = 0;
        if (
            tag is PortableTag.Authority or PortableTag.History
            && ((sessionBytes += bytes) > Authority || (sessionTokens += tokens) > AuthorityTokens)
        )
            throw new InvalidDataException("Active Session authority exceeds a transfer limit.");
    }

    internal static void CheckProjectedAuthority(JsonObject root)
    {
        // Rebasing can expand aliases; normalizing an idle envelope adds fields. Charge the
        // destination value as well as the frames, without a second Session-sized buffer.
        var bounds = new PortableBounds();
        var envelope = new JsonObject();
        foreach (var (key, value) in root)
            envelope[key] = key == "history" ? new JsonArray() : value?.DeepClone();
        var json = JsonData.SerializeToUtf8Bytes(envelope);
        bounds.ChargeAuthority(
            PortableTag.Authority,
            json.Length,
            CheckJson(json, AuthorityTokens)
        );
        var separator = 0;
        foreach (var row in root["history"]!.AsArray())
        {
            json = JsonData.SerializeToUtf8Bytes(row);
            bounds.ChargeAuthority(
                PortableTag.History,
                json.Length + separator,
                CheckJson(json, AuthorityTokens)
            );
            separator = 1;
        }
    }

    // Validate even open JSON data (history, facts and declarative policy) before a DOM or
    // typed object exists. GetString rejects invalid UTF-8 and unpaired escaped surrogates.
    internal static int CheckJson(ReadOnlySpan<byte> json, int limit = Tokens)
    {
        var reader = new Utf8JsonReader(json, new JsonReaderOptions { MaxDepth = Depth });
        var objects = new Stack<HashSet<string>>();
        var tokens = 0;
        while (reader.Read())
        {
            if (++tokens > limit)
                throw new InvalidDataException("Agent package JSON token limit exceeded.");
            switch (reader.TokenType)
            {
                case JsonTokenType.StartObject:
                    objects.Push(new(StringComparer.Ordinal));
                    break;
                case JsonTokenType.EndObject:
                    objects.Pop();
                    break;
                case JsonTokenType.PropertyName:
                    if (!objects.Peek().Add(reader.GetString()!))
                        throw new InvalidDataException("Duplicate Agent package JSON property.");
                    break;
                case JsonTokenType.String:
                    _ = reader.GetString();
                    break;
                case JsonTokenType.Number:
                    var number = reader.GetDouble();
                    if (!double.IsFinite(number) || Math.Abs(number) > SafeInteger)
                        throw new InvalidDataException("Unsafe Agent package JSON number.");
                    break;
            }
        }
        return tokens;
    }

    internal static void Component(string name)
    {
        if (name.Contains('/') || AgentFilePaths.Problem(name) is not null)
            throw new InvalidDataException("Invalid portable path component.");
        WindowsComponent(name);
    }

    private static void WindowsComponent(string name)
    {
        var stem = name.Split('.', 2)[0].TrimEnd(' ').ToUpperInvariant();
        if (
            name[^1] is '.' or ' '
            || name.IndexOfAny([':', '<', '>', '"', '|', '?', '*']) >= 0
            || stem is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$"
            || stem.Length == 4 && stem[..3] is "COM" or "LPT" && "123456789¹²³".Contains(stem[3])
        )
            throw new InvalidDataException("Non-portable Windows path component.");
    }

    internal static void FilePath(string agent, string path)
    {
        if (
            AgentFilePaths.Problem(path) is not null
            || AgentFilePaths.CompositeKeyProblem(agent, path) is not null
        )
            throw new InvalidDataException("Invalid portable Agent path.");
        var parts = path.Split('/');
        if (
            parts.Length > 32
            || parts[0].Equals("tmp", StringComparison.OrdinalIgnoreCase)
            || parts[0].Equals(".temp", StringComparison.OrdinalIgnoreCase)
        )
            throw new InvalidDataException("Excluded or too deep Agent path.");
        foreach (var part in parts)
            WindowsComponent(part);
    }
}
