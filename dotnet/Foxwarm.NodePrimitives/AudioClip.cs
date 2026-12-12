using System.Buffers.Binary;
using System.Text;

namespace Foxwarm.Audio;

/// <summary>
/// Recognizes the audio containers models accept (WAV, MP3, Ogg Opus/Vorbis, M4A/MP4 and WebM)
/// and reads a clip's duration from its headers. Nothing is decoded or transcoded. Callers pass
/// the first and last bytes of a file (up to <see cref="WindowBytes"/> each), or the whole file
/// as both windows.
/// </summary>
internal static class AudioClip
{
    /// <summary>Raw bytes that fit the 50 MiB data-URL ceiling once base64-encoded.</summary>
    internal const long MaxClipBytes = 37L * 1024 * 1024;
    internal const long MaxClipMs = 20L * 60 * 1000;

    /// <summary>The per-request listening budget across all clips.</summary>
    internal const long RequestBudgetMs = 20L * 60 * 1000;

    /// <summary>Bytes needed to tell an audio container from other files.</summary>
    internal const int HeaderBytes = 12;
    internal const int WindowBytes = 1024 * 1024;

    // Unknown durations assume a low voice bitrate so the budget errs toward omission.
    private const long EstimateBytesPerSecond = 4000;

    internal static readonly string[] Formats = ["wav", "mp3", "m4a", "webm", "ogg"];

    internal sealed record Probe(string MimeType, long? DurationMs);

    /// <summary>Whether the first bytes could start a supported audio container.</summary>
    internal static bool MaybeAudio(ReadOnlySpan<byte> header) =>
        header.Length >= 12
            && header[..4].SequenceEqual("RIFF"u8)
            && header[8..12].SequenceEqual("WAVE"u8)
        || header.Length >= 3 && header[..3].SequenceEqual("ID3"u8)
        || header.Length >= 4 && IsMp3Frame(header, 0)
        || header.Length >= 4 && header[..4].SequenceEqual("OggS"u8)
        || header.Length >= 8 && header[4..8].SequenceEqual("ftyp"u8)
        || header.Length >= 4 && header[..4].SequenceEqual(new byte[] { 0x1a, 0x45, 0xdf, 0xa3 });

    internal static Probe? Inspect(byte[] bytes) => Inspect(bytes, bytes, bytes.LongLength);

    /// <summary>Returns the canonical MIME type and container duration, or null when the bytes
    /// are not a supported audio container (including video files).</summary>
    internal static Probe? Inspect(ReadOnlySpan<byte> head, ReadOnlySpan<byte> tail, long length)
    {
        try
        {
            if (!MaybeAudio(head))
                return null;
            if (head[..4].SequenceEqual("RIFF"u8))
                return new("audio/wav", Wav(head, length));
            if (head[..4].SequenceEqual("OggS"u8))
                return Ogg(head, tail, length);
            if (head.Length >= 8 && head[4..8].SequenceEqual("ftyp"u8))
                return Mp4(head, tail, length);
            if (head[..4].SequenceEqual(new byte[] { 0x1a, 0x45, 0xdf, 0xa3 }))
                return WebM(head, tail, length);
            return Mp3(head, tail, length);
        }
        catch (Exception error)
            when (error
                    is ArgumentOutOfRangeException
                        or IndexOutOfRangeException
                        or OverflowException
            )
        {
            return null;
        }
    }

    internal static long EstimateMs(long size) =>
        Math.Min(MaxClipMs, Math.Max(1000, size * 1000 / EstimateBytesPerSecond));

    /// <summary>Why a clip can't be sent as audio, or null when it is within the per-clip limits.</summary>
    internal static string? LimitProblem(long size, long? durationMs) =>
        size > MaxClipBytes
            ? $"it is {FormatSize(size)}, over the {FormatSize(MaxClipBytes)} audio input limit"
        : durationMs > MaxClipMs
            ? $"it is {FormatDuration(durationMs.Value)} long, over the 20-minute audio input limit"
        : null;

    internal static string FormatDuration(long ms)
    {
        // Whole seconds, as players show them.
        var seconds = Math.Max(0, ms / 1000);
        return seconds >= 3600
            ? $"{seconds / 3600}:{seconds / 60 % 60:00}:{seconds % 60:00}"
            : $"{seconds / 60}:{seconds % 60:00}";
    }

    internal static string FormatSize(long bytes) =>
        bytes >= 1024 * 1024
            ? (bytes / (1024.0 * 1024)).ToString(
                "0.#",
                System.Globalization.CultureInfo.InvariantCulture
            ) + " MiB"
            : (bytes / 1024.0).ToString("0.#", System.Globalization.CultureInfo.InvariantCulture)
                + " KiB";

    private static long? Wav(ReadOnlySpan<byte> head, long length)
    {
        long pos = 12;
        uint byteRate = 0;
        while (pos + 8 <= head.Length)
        {
            var id = head.Slice((int)pos, 4);
            var size = BinaryPrimitives.ReadUInt32LittleEndian(head.Slice((int)pos + 4, 4));
            if (id.SequenceEqual("fmt "u8) && pos + 20 <= head.Length)
                byteRate = BinaryPrimitives.ReadUInt32LittleEndian(head.Slice((int)pos + 16, 4));
            if (id.SequenceEqual("data"u8))
            {
                var start = pos + 8;
                var data =
                    size == 0 || size == uint.MaxValue || start + size > length
                        ? length - start
                        : size;
                return byteRate > 0 ? data * 1000 / byteRate : null;
            }
            pos += 8 + size + (size & 1);
        }
        return null;
    }

    private static readonly int[] Mpeg1Bitrates =
    [
        0,
        32,
        40,
        48,
        56,
        64,
        80,
        96,
        112,
        128,
        160,
        192,
        224,
        256,
        320,
    ];
    private static readonly int[] Mpeg2Bitrates =
    [
        0,
        8,
        16,
        24,
        32,
        40,
        48,
        56,
        64,
        80,
        96,
        112,
        128,
        144,
        160,
    ];

    private static bool IsMp3Frame(ReadOnlySpan<byte> bytes, int at) =>
        at + 4 <= bytes.Length
        && bytes[at] == 0xff
        && (bytes[at + 1] & 0xe0) == 0xe0
        && (bytes[at + 1] >> 3 & 3) != 1
        && (bytes[at + 1] >> 1 & 3) == 1
        && bytes[at + 2] >> 4 is > 0 and < 15
        && (bytes[at + 2] >> 2 & 3) != 3;

    private static (
        int Bitrate,
        int SampleRate,
        int Samples,
        int Length,
        bool Mpeg1,
        bool Mono
    ) Mp3Frame(ReadOnlySpan<byte> bytes, int at)
    {
        var version = bytes[at + 1] >> 3 & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
        var mpeg1 = version == 3;
        var bitrate = (mpeg1 ? Mpeg1Bitrates : Mpeg2Bitrates)[bytes[at + 2] >> 4];
        int[] rates = version switch
        {
            3 => [44100, 48000, 32000],
            2 => [22050, 24000, 16000],
            _ => [11025, 12000, 8000],
        };
        var rate = rates[bytes[at + 2] >> 2 & 3];
        var padding = bytes[at + 2] >> 1 & 1;
        var samples = mpeg1 ? 1152 : 576;
        var frame = samples / 8 * bitrate * 1000 / rate + padding;
        return (bitrate, rate, samples, frame, mpeg1, bytes[at + 3] >> 6 == 3);
    }

    private static Probe? Mp3(ReadOnlySpan<byte> head, ReadOnlySpan<byte> tail, long length)
    {
        var at = 0;
        var tagged = head.Length >= 10 && head[..3].SequenceEqual("ID3"u8);
        if (tagged)
        {
            at =
                (head[6] & 0x7f) << 21
                | (head[7] & 0x7f) << 14
                | (head[8] & 0x7f) << 7
                | head[9] & 0x7f;
            at += (head[5] & 0x10) != 0 ? 20 : 10;
            // Encoders may pad between the tag and the first frame.
            var limit = Math.Min(head.Length - 4, at + 64 * 1024);
            while (at <= limit && !IsMp3Frame(head, at))
                at++;
            if (at > limit)
                return at >= head.Length && length > head.Length ? new("audio/mpeg", null) : null;
        }
        if (!IsMp3Frame(head, at))
            return null;
        var frame = Mp3Frame(head, at);
        // Without a tag, a second frame header guards against binary data that merely starts with a sync.
        if (!tagged && at + frame.Length + 4 <= head.Length && !IsMp3Frame(head, at + frame.Length))
            return null;
        var xing = at + (frame.Mpeg1 ? (frame.Mono ? 21 : 36) : (frame.Mono ? 13 : 21));
        if (
            xing + 12 <= head.Length
            && (
                head.Slice(xing, 4).SequenceEqual("Xing"u8)
                || head.Slice(xing, 4).SequenceEqual("Info"u8)
            )
        )
        {
            var flags = BinaryPrimitives.ReadUInt32BigEndian(head.Slice(xing + 4, 4));
            if ((flags & 1) != 0)
            {
                var frames = BinaryPrimitives.ReadUInt32BigEndian(head.Slice(xing + 8, 4));
                return new("audio/mpeg", (long)frames * frame.Samples * 1000 / frame.SampleRate);
            }
        }
        var vbri = at + 36;
        if (vbri + 18 <= head.Length && head.Slice(vbri, 4).SequenceEqual("VBRI"u8))
        {
            var frames = BinaryPrimitives.ReadUInt32BigEndian(head.Slice(vbri + 14, 4));
            return new("audio/mpeg", (long)frames * frame.Samples * 1000 / frame.SampleRate);
        }
        // Without a frame count (streamed or piped VBR output), the first frame's bitrate says
        // little about the rest; count every frame. Windows that don't cover the file leave it
        // unknown, and the caller rereads the whole clip.
        return new("audio/mpeg", head.Length >= length ? Mp3FrameMs(head, at) : null);
    }

    private static long Mp3FrameMs(ReadOnlySpan<byte> bytes, int at)
    {
        double ms = 0;
        while (true)
        {
            // Joined files carry their own ID3v2 tags between frames.
            while (at + 10 <= bytes.Length && bytes.Slice(at, 3).SequenceEqual("ID3"u8))
                at +=
                    (
                        (bytes[at + 6] & 0x7f) << 21
                        | (bytes[at + 7] & 0x7f) << 14
                        | (bytes[at + 8] & 0x7f) << 7
                        | bytes[at + 9] & 0x7f
                    ) + ((bytes[at + 5] & 0x10) != 0 ? 20 : 10);
            if (!IsMp3Frame(bytes, at))
                break;
            var frame = Mp3Frame(bytes, at);
            ms += frame.Samples * 1000.0 / frame.SampleRate;
            at += frame.Length;
        }
        return (long)ms;
    }

    private static Probe? Ogg(ReadOnlySpan<byte> head, ReadOnlySpan<byte> tail, long length)
    {
        if (head.Length < 28)
            return null;
        var segments = head[26];
        var payload = 27 + segments;
        if (payload + 19 > head.Length)
            return null;
        var serial = BinaryPrimitives.ReadUInt32LittleEndian(head.Slice(14, 4));
        long rate;
        long skip = 0;
        if (head.Slice(payload, 8).SequenceEqual("OpusHead"u8))
        {
            rate = 48000;
            skip = BinaryPrimitives.ReadUInt16LittleEndian(head.Slice(payload + 10, 2));
        }
        else if (head[payload] == 1 && head.Slice(payload + 1, 6).SequenceEqual("vorbis"u8))
            rate = BinaryPrimitives.ReadUInt32LittleEndian(head.Slice(payload + 12, 4));
        else
            return null;
        if (rate <= 0)
            return new("audio/ogg", null);
        for (var index = tail.Length - 27; index >= 0; index--)
        {
            if (!tail.Slice(index, 4).SequenceEqual("OggS"u8) || tail[index + 4] != 0)
                continue;
            if (BinaryPrimitives.ReadUInt32LittleEndian(tail.Slice(index + 14, 4)) != serial)
                continue;
            var granule = BinaryPrimitives.ReadInt64LittleEndian(tail.Slice(index + 6, 8));
            if (granule < 0)
                continue;
            return new("audio/ogg", Math.Max(0, granule - skip) * 1000 / rate);
        }
        return new("audio/ogg", null);
    }

    private static readonly string[] AudioBrands = ["M4A ", "M4B ", "M4P ", "F4A ", "F4B "];

    private static Probe? Mp4(ReadOnlySpan<byte> head, ReadOnlySpan<byte> tail, long length)
    {
        var brand = Encoding.ASCII.GetString(head.Slice(8, 4));
        long pos = 0;
        var tailStart = length - tail.Length;
        while (pos + 8 <= length)
        {
            var inHead = pos + 8 <= head.Length;
            if (!inHead && pos < tailStart)
                break;
            var window = inHead ? head : tail;
            var local = (int)(inHead ? pos : pos - tailStart);
            long size = BinaryPrimitives.ReadUInt32BigEndian(window.Slice(local, 4));
            var type = window.Slice(local + 4, 4);
            var header = 8;
            if (size == 1)
            {
                if (local + 16 > window.Length)
                    break;
                size = (long)BinaryPrimitives.ReadUInt64BigEndian(window.Slice(local + 8, 8));
                header = 16;
            }
            else if (size == 0)
                size = length - pos;
            if (size < header)
                break;
            if (type.SequenceEqual("moov"u8))
            {
                if (local + size > window.Length)
                {
                    if (pos < tailStart || pos + size > length)
                        break;
                    window = tail;
                    local = (int)(pos - tailStart);
                }
                var moov = window.Slice(local + header, (int)size - header);
                long? duration = null;
                var video = false;
                var audio = false;
                ScanMovie(moov, ref duration, ref video, ref audio);
                return audio && !video ? new("audio/mp4", duration) : null;
            }
            pos += size;
        }
        // The movie box was out of reach: only an audio brand identifies the file.
        return AudioBrands.Contains(brand) ? new("audio/mp4", null) : null;
    }

    private static void ScanMovie(
        ReadOnlySpan<byte> box,
        ref long? duration,
        ref bool video,
        ref bool audio
    )
    {
        var pos = 0;
        while (pos + 8 <= box.Length)
        {
            long size = BinaryPrimitives.ReadUInt32BigEndian(box.Slice(pos, 4));
            var type = box.Slice(pos + 4, 4);
            var header = 8;
            if (size == 1 && pos + 16 <= box.Length)
            {
                size = (long)BinaryPrimitives.ReadUInt64BigEndian(box.Slice(pos + 8, 8));
                header = 16;
            }
            else if (size == 0)
                size = box.Length - pos;
            if (size < header || pos + size > box.Length)
                return;
            var content = box.Slice(pos + header, (int)size - header);
            if (type.SequenceEqual("mvhd"u8) && content.Length >= 20)
            {
                var v1 = content[0] == 1;
                var scale = BinaryPrimitives.ReadUInt32BigEndian(content.Slice(v1 ? 20 : 12, 4));
                var length = v1
                    ? content.Length >= 32
                        ? BinaryPrimitives.ReadUInt64BigEndian(content.Slice(24, 8))
                        : 0
                    : BinaryPrimitives.ReadUInt32BigEndian(content.Slice(16, 4));
                if (scale > 0 && length > 0 && length != uint.MaxValue && length != ulong.MaxValue)
                    duration = (long)(length * 1000 / scale);
            }
            else if (type.SequenceEqual("hdlr"u8) && content.Length >= 12)
            {
                var handler = content.Slice(8, 4);
                video |= handler.SequenceEqual("vide"u8);
                audio |= handler.SequenceEqual("soun"u8);
            }
            else if (type.SequenceEqual("trak"u8) || type.SequenceEqual("mdia"u8))
                ScanMovie(content, ref duration, ref video, ref audio);
            pos += (int)size;
        }
    }

    private static (long Value, int Length)? VarInt(
        ReadOnlySpan<byte> bytes,
        int at,
        bool keepMarker
    )
    {
        if (at >= bytes.Length || bytes[at] == 0)
            return null;
        var length = System.Numerics.BitOperations.LeadingZeroCount((uint)bytes[at]) - 23;
        if (at + length > bytes.Length)
            return null;
        long value = keepMarker ? bytes[at] : bytes[at] & (0xff >> length);
        for (var index = 1; index < length; index++)
            value = value << 8 | bytes[at + index];
        if (!keepMarker && value == (1L << (7 * length)) - 1)
            value = -1; // Unknown size.
        return (value, length);
    }

    private static ulong Unsigned(ReadOnlySpan<byte> bytes)
    {
        ulong value = 0;
        foreach (var item in bytes)
            value = value << 8 | item;
        return value;
    }

    private static Probe? WebM(ReadOnlySpan<byte> head, ReadOnlySpan<byte> tail, long length)
    {
        var headerSize = VarInt(head, 4, false) ?? throw new OverflowException();
        var body = 4 + headerSize.Length;
        var end = (int)Math.Min(head.Length, body + headerSize.Value);
        string? docType = null;
        for (var pos = body; pos < end; )
        {
            var id = VarInt(head, pos, true) ?? throw new OverflowException();
            var size = VarInt(head, pos + id.Length, false) ?? throw new OverflowException();
            var content = pos + id.Length + size.Length;
            if (id.Value == 0x4282)
                docType = Encoding
                    .ASCII.GetString(head.Slice(content, (int)size.Value))
                    .TrimEnd('\0');
            pos = content + (int)size.Value;
        }
        if (docType != "webm")
            return null;
        var segment = VarInt(head, end, true);
        if (segment?.Value != 0x18538067)
            return null;
        var segmentSize =
            VarInt(head, end + segment.Value.Length, false) ?? throw new OverflowException();
        var position = end + segment.Value.Length + segmentSize.Length;
        double? duration = null;
        ulong scale = 1_000_000;
        var video = false;
        var audio = false;
        var tracksSeen = false;
        while (position < head.Length)
        {
            var id = VarInt(head, position, true);
            var size = id is null ? null : VarInt(head, position + id.Value.Length, false);
            if (id is null || size is null)
                break;
            var content = position + id.Value.Length + size.Value.Length;
            if (
                id.Value.Value == 0x1F43B675
                || size.Value.Value < 0
                || content + size.Value.Value > head.Length
            )
                break; // Clusters follow the headers we need.
            var element = head.Slice(content, (int)size.Value.Value);
            if (id.Value.Value == 0x1549A966)
                WebMInfo(element, ref duration, ref scale);
            else if (id.Value.Value == 0x1654AE6B)
            {
                tracksSeen = true;
                WebMTracks(element, ref video, ref audio);
            }
            position = content + (int)size.Value.Value;
        }
        if (!tracksSeen || !audio || video)
            return null;
        var ms = duration is > 0
            ? (long)(duration.Value * scale / 1_000_000)
            : WebMLastCluster(tail, scale);
        return new("audio/webm", ms);
    }

    private static void WebMInfo(ReadOnlySpan<byte> info, ref double? duration, ref ulong scale)
    {
        for (var pos = 0; pos < info.Length; )
        {
            var id = VarInt(info, pos, true) ?? throw new OverflowException();
            var size = VarInt(info, pos + id.Length, false) ?? throw new OverflowException();
            var content = info.Slice(pos + id.Length + size.Length, (int)size.Value);
            if (id.Value == 0x2AD7B1 && content.Length is > 0 and <= 8)
                scale = Unsigned(content);
            else if (id.Value == 0x4489)
                duration = content.Length switch
                {
                    4 => BinaryPrimitives.ReadSingleBigEndian(content),
                    8 => BinaryPrimitives.ReadDoubleBigEndian(content),
                    _ => null,
                };
            pos += id.Length + size.Length + (int)size.Value;
        }
    }

    private static void WebMTracks(ReadOnlySpan<byte> tracks, ref bool video, ref bool audio)
    {
        for (var pos = 0; pos < tracks.Length; )
        {
            var id = VarInt(tracks, pos, true) ?? throw new OverflowException();
            var size = VarInt(tracks, pos + id.Length, false) ?? throw new OverflowException();
            var content = tracks.Slice(pos + id.Length + size.Length, (int)size.Value);
            if (id.Value == 0xAE)
                for (var inner = 0; inner < content.Length; )
                {
                    var childId = VarInt(content, inner, true) ?? throw new OverflowException();
                    var childSize =
                        VarInt(content, inner + childId.Length, false)
                        ?? throw new OverflowException();
                    var value = content.Slice(
                        inner + childId.Length + childSize.Length,
                        (int)childSize.Value
                    );
                    if (childId.Value == 0x83)
                    {
                        var kind = Unsigned(value);
                        video |= kind == 1;
                        audio |= kind == 2;
                    }
                    inner += childId.Length + childSize.Length + (int)childSize.Value;
                }
            pos += id.Length + size.Length + (int)size.Value;
        }
    }

    // Recordings written live (browser MediaRecorder) carry no Duration: use the last cluster.
    private static long? WebMLastCluster(ReadOnlySpan<byte> tail, ulong scale)
    {
        for (var start = tail.Length - 4; start >= 0; start--)
        {
            if (
                tail[start] != 0x1f
                || tail[start + 1] != 0x43
                || tail[start + 2] != 0xb6
                || tail[start + 3] != 0x75
            )
                continue;
            try
            {
                var size = VarInt(tail, start + 4, false);
                if (size is null)
                    continue;
                var pos = start + 4 + size.Value.Length;
                var end =
                    size.Value.Value < 0
                        ? tail.Length
                        : (int)Math.Min(tail.Length, pos + size.Value.Value);
                ulong? timecode = null;
                long latest = 0;
                while (pos < end)
                {
                    var id = VarInt(tail, pos, true);
                    var length = id is null ? null : VarInt(tail, pos + id.Value.Length, false);
                    if (id is null || length is null || length.Value.Value < 0)
                        break;
                    var content = pos + id.Value.Length + length.Value.Length;
                    if (content + length.Value.Value > tail.Length)
                        break;
                    var element = tail.Slice(content, (int)length.Value.Value);
                    if (id.Value.Value == 0xE7)
                        timecode = Unsigned(element);
                    else if (id.Value.Value is 0xA3 or 0xA0)
                    {
                        var block = id.Value.Value == 0xA0 ? BlockInGroup(element) : element;
                        var track = block.Length > 0 ? VarInt(block, 0, false) : null;
                        if (track is not null && block.Length >= track.Value.Length + 2)
                            latest = Math.Max(
                                latest,
                                BinaryPrimitives.ReadInt16BigEndian(
                                    block.Slice(track.Value.Length, 2)
                                )
                            );
                    }
                    pos = content + (int)length.Value.Value;
                }
                if (timecode is not null)
                    return (long)((timecode.Value + (ulong)latest) * scale / 1_000_000);
            }
            catch (Exception error) when (error is ArgumentOutOfRangeException or OverflowException)
            { }
        }
        return null;
    }

    private static ReadOnlySpan<byte> BlockInGroup(ReadOnlySpan<byte> group)
    {
        for (var pos = 0; pos < group.Length; )
        {
            var id = VarInt(group, pos, true);
            var size = id is null ? null : VarInt(group, pos + id.Value.Length, false);
            if (id is null || size is null || size.Value.Value < 0)
                break;
            var content = pos + id.Value.Length + size.Value.Length;
            if (id.Value.Value == 0xA1)
                return group.Slice(
                    content,
                    (int)Math.Min(size.Value.Value, group.Length - content)
                );
            pos = content + (int)size.Value.Value;
        }
        return [];
    }
}
