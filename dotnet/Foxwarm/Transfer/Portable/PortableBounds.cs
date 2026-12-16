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
    internal void Admit(
        PortableTag tag,
        int json,
        int payload,
        long fileLimit = FileBytes,
        string? sessionId = null
    )
    {
        var maxJson = tag is PortableTag.Header or PortableTag.Trailer ? Control : Frame;
        var maxPayload = tag switch
        {
            PortableTag.File => Math.Min(FileBytes, fileLimit),
            PortableTag.Media => AudioBytes,
            _ => 0,
        };
        if (sessionId is not null && json > maxJson)
            throw SessionRefusal.RecordLimit(sessionId);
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

    internal void ChargeAuthority(PortableTag tag, int bytes, int tokens, string? sessionId = null)
    {
        if (tag == PortableTag.Authority)
            sessionBytes = sessionTokens = 0;
        if (
            tag is PortableTag.Authority or PortableTag.History
            && ((sessionBytes += bytes) > Authority || (sessionTokens += tokens) > AuthorityTokens)
        )
            throw sessionId is null
                ? new InvalidDataException("Active Session authority exceeds a transfer limit.")
                : SessionRefusal.StateLimit(sessionId);
    }

    internal static void CheckProjectedAuthority(JsonObject root)
    {
        // Rebasing can expand aliases; normalizing an idle envelope adds fields. Charge the
        // destination value as well as the frames, without a second Session-sized buffer.
        var bounds = new PortableBounds();
        var id = (string)root["id"]!;
        var envelope = new JsonObject();
        foreach (var (key, value) in root)
            envelope[key] = key == "history" ? new JsonArray() : value?.DeepClone();
        var buffer = new System.Buffers.ArrayBufferWriter<byte>();
        using var writer = new Utf8JsonWriter(buffer, new() { Encoder = JsonData.Options.Encoder });
        void Charge(PortableTag tag, JsonNode node, int separator)
        {
            buffer.ResetWrittenCount();
            writer.Reset(buffer);
            node.WriteTo(writer, JsonData.Options);
            writer.Flush();
            bounds.ChargeAuthority(
                tag,
                buffer.WrittenCount + separator,
                CheckJson(buffer.WrittenSpan, AuthorityTokens, id),
                id
            );
        }
        Charge(PortableTag.Authority, envelope, 0);
        var separator = 0;
        foreach (var row in root["history"]!.AsArray())
        {
            Charge(PortableTag.History, row!, separator);
            separator = 1;
        }
    }

    // Validate even open JSON data (history, facts and declarative policy) before a DOM or
    // typed object exists. Decode escapes to reject unpaired surrogates, and validate
    // ordinary strings directly on their UTF-8 span without a second copy of the text.
    // Carry the token count forward when the authority spans several stored segments.
    internal static int CheckJson(
        ReadOnlySpan<byte> json,
        int limit = Tokens,
        string? sessionId = null,
        int tokens = 0
    )
    {
        var reader = new Utf8JsonReader(json, new JsonReaderOptions { MaxDepth = Depth });
        var objects = new Stack<HashSet<string>>();
        while (reader.Read())
        {
            if (++tokens > limit)
                throw sessionId is null
                    ? new InvalidDataException("Agent package JSON token limit exceeded.")
                : limit == AuthorityTokens ? SessionRefusal.StateLimit(sessionId)
                : SessionRefusal.RecordLimit(sessionId);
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
                    if (reader.ValueIsEscaped)
                        _ = reader.GetString();
                    else if (!System.Text.Unicode.Utf8.IsValid(reader.ValueSpan))
                        throw new InvalidDataException("Invalid UTF-8 in Agent package.");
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
