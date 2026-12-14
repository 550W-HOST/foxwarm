using Foxwarm.Audio;

namespace Foxwarm.Tests;

public sealed class AudioClipTests
{
    internal static string Fixture(string name) =>
        Path.Combine(AppContext.BaseDirectory, "Audio", "Fixtures", name);

    /// <summary>A PCM WAV: 8-bit mono at the given byte rate, so long clips stay small.</summary>
    internal static byte[] Wav(double seconds, int rate = 8000, int? declaredData = null)
    {
        var samples = (int)(seconds * rate);
        var bytes = new byte[44 + samples];
        Array.Fill(bytes, (byte)0x80);
        void Ascii(int at, string text) =>
            System.Text.Encoding.ASCII.GetBytes(text).CopyTo(bytes, at);
        void U32(int at, int value) => BitConverter.GetBytes(value).CopyTo(bytes, at);
        void U16(int at, short value) => BitConverter.GetBytes(value).CopyTo(bytes, at);
        Ascii(0, "RIFF");
        U32(4, 36 + samples);
        Ascii(8, "WAVEfmt ");
        U32(16, 16);
        U16(20, 1);
        U16(22, 1);
        U32(24, rate);
        U32(28, rate);
        U16(32, 1);
        U16(34, 8);
        Ascii(36, "data");
        U32(40, declaredData ?? samples);
        // A soft tone keeps real players from treating the clip as empty.
        for (var index = 0; index < samples; index++)
            bytes[44 + index] = (byte)(128 + 40 * Math.Sin(2 * Math.PI * 440 * index / rate));
        return bytes;
    }

    [Theory]
    [InlineData("tone.mp3", "audio/mpeg", 3000)]
    [InlineData("tone-cbr.mp3", "audio/mpeg", 3000)]
    [InlineData("tone-piped-vbr.mp3", "audio/mpeg", 6000)]
    [InlineData("tone.ogg", "audio/ogg", 3000)]
    [InlineData("tone-vorbis.ogg", "audio/ogg", 3000)]
    [InlineData("tone.m4a", "audio/mp4", 3000)]
    [InlineData("tone.webm", "audio/webm", 3000)]
    [InlineData("tone-live.webm", "audio/webm", 3000)]
    public void Containers_are_recognized_and_their_durations_read_from_headers(
        string name,
        string mime,
        long expectedMs
    )
    {
        var bytes = File.ReadAllBytes(Fixture(name));
        var probe = Assert.IsType<AudioClip.Probe>(AudioClip.Inspect(bytes));
        Assert.Equal(mime, probe.MimeType);
        Assert.InRange(probe.DurationMs!.Value, expectedMs - 150, expectedMs + 150);
        // A file read through its first and last windows gives the same answer.
        var window = Math.Min(bytes.Length, 2048);
        var windowed = AudioClip.Inspect(bytes[..window], bytes[^window..], bytes.Length);
        Assert.Equal(mime, windowed?.MimeType);
    }

    [Fact]
    public async Task Mp3_without_a_frame_count_is_timed_by_its_frames_through_read()
    {
        // Piped LAME VBR output: no Xing header, and the first frames are silence.
        var piped = File.ReadAllBytes(Fixture("tone-piped-vbr.mp3"));
        var minutes = Enumerable.Repeat(piped, 60).SelectMany(bytes => bytes).ToArray();
        const int window = AudioClip.WindowBytes;
        Assert.Null(
            AudioClip.Inspect(minutes[..window], minutes[^window..], minutes.Length)!.DurationMs
        );
        using var temp = new TempDirectory();
        var six = Path.Combine(temp.Path, "six.mp3");
        File.WriteAllBytes(six, minutes);
        var loaded = (await AudioRead.TryFileAsync(six, "six.mp3", default))!;
        Assert.Matches(
            @"^\[Audio loaded: six\.mp3, 6:0\d\]$",
            loaded["output"]!.GetValue<string>()
        );
        Assert.NotNull(loaded["inlineData"]);
        var twentyOne = Path.Combine(temp.Path, "long.mp3");
        File.WriteAllBytes(
            twentyOne,
            Enumerable.Repeat(piped, 210).SelectMany(bytes => bytes).ToArray()
        );
        var refused = (await AudioRead.TryFileAsync(twentyOne, "long.mp3", default))!;
        Assert.Contains(
            "over the 20-minute audio input limit",
            refused["output"]!.GetValue<string>()
        );
        Assert.Null(refused["inlineData"]);
    }

    [Fact]
    public void Audio_estimates_use_the_target_rate_and_a_virtual_entry_its_targets_highest()
    {
        var catalog = Foxwarm.Models.HostModels.Parse(
            System
                .Text.Json.Nodes.JsonNode.Parse(
                    """
                    {"providers":{
                    "a":{"providerType":"anthropic","models":["a"]},
                    "r":{"providerType":"openai-responses","models":["m"]},
                    "s":{"providerType":"openai-ws","models":["s"]},
                    "route":{"providerType":"failover","targets":["r/m","s/s"]},
                    "mixed":{"providerType":"failover","targets":["r/m","a/a"]}}}
                    """
                )!
                .AsObject(),
            new()
        );
        int Rate(string key) =>
            Foxwarm.Models.ProviderAudioParts.TokensPerSecondForModel(
                catalog,
                catalog.Resolve(key)
            );
        Assert.Equal(10, Rate("r/m"));
        Assert.Equal(32, Rate("a/a"));
        Assert.Equal(10, Rate("route"));
        Assert.Equal(32, Rate("mixed"));
    }

    [Fact]
    public void Wav_duration_follows_the_data_chunk_and_byte_rate()
    {
        Assert.Equal(new AudioClip.Probe("audio/wav", 1500), AudioClip.Inspect(Wav(1.5)));
        // Streaming writers leave the data size unset: the file length decides.
        var streamed = Wav(2, declaredData: 0);
        Assert.Equal(2000, AudioClip.Inspect(streamed)!.DurationMs);
    }

    [Theory]
    [InlineData("clip.mp4")]
    [InlineData("clip.webm")]
    public void Video_files_are_not_audio_input(string name) =>
        Assert.Null(AudioClip.Inspect(File.ReadAllBytes(Fixture(name))));

    [Fact]
    public void Other_bytes_are_not_audio()
    {
        Assert.Null(AudioClip.Inspect("plain text that is long enough"u8.ToArray()));
        Assert.Null(
            AudioClip.Inspect([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
        );
        Assert.Null(AudioClip.Inspect("RIFF\0\0\0\0WEBPVP8 "u8.ToArray()));
        // A frame sync without a following frame is not an MP3.
        var noise = new byte[4096];
        noise[0] = 0xff;
        noise[1] = 0xfb;
        noise[2] = 0x90;
        Assert.Null(AudioClip.Inspect(noise));
    }

    [Fact]
    public void Diagnostics_omit_audio_bytes_like_image_bytes()
    {
        var redactor = new Foxwarm.Models.ModelCredentialRedactor(
            new Foxwarm.Models.ResponsesClientOptions(
                new Uri("http://127.0.0.1:1"),
                "m",
                "m",
                "",
                "",
                1
            )
        );
        var data = Convert.ToBase64String(Wav(0.1));
        var safe = redactor.SafeText(
            "{\"type\":\"input_audio\",\"audio_url\":\"data:audio/wav;base64," + data + "\"}"
        );
        Assert.DoesNotContain(data, safe);
        Assert.Contains("data:audio/omitted;base64,[audio omitted from diagnostics]", safe);
    }

    [Fact]
    public void Limits_name_the_size_or_duration_that_is_too_large()
    {
        Assert.Null(AudioClip.LimitProblem(AudioClip.MaxClipBytes, AudioClip.MaxClipMs));
        Assert.Equal(
            "it is 40 MiB, over the 37 MiB audio input limit",
            AudioClip.LimitProblem(40L * 1024 * 1024, 1000)
        );
        Assert.Equal(
            "it is 25:00 long, over the 20-minute audio input limit",
            AudioClip.LimitProblem(1000, 25 * 60 * 1000)
        );
        Assert.Equal("1:05:03", AudioClip.FormatDuration(3_903_000));
        Assert.Equal(AudioClip.MaxClipMs, AudioClip.EstimateMs(long.MaxValue / 2000));
    }
}
