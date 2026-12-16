using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Transfer;

namespace Foxwarm.Tests;

public sealed partial class PortablePackageTests
{
    internal static readonly PortableHeader Header = new("1.0", "main", 4, 0, 1, []);
    internal static readonly PortableAgent Agent = new("main", "Notes", null, true, null);
    internal static string Golden =>
        Path.Combine(AppContext.BaseDirectory, "Transfer", "Fixtures", "export-v1.fwagent");

    // Frame small adversarial inputs directly. Use the declared length even when
    // intentionally withholding a body, so admission runs before the first payload read.
    internal static byte[] Encode(
        IEnumerable<IPortableRecord> rows,
        PortableHeader? header = null,
        params byte[][] payloads
    )
    {
        using var output = new MemoryStream();
        using var writer = new BinaryWriter(output);
        writer.Write("FWAGENT\n\u0001\0\0\0"u8);
        var counts = new SortedDictionary<PortableTag, PortableCount>();
        var index = 0;
        void Frame(IPortableRecord row)
        {
            var tag = Enum.GetValues<PortableTag>()
                .Single(t => PortableJson.TypeFor(t).Type == row.GetType());
            var json = JsonSerializer.SerializeToUtf8Bytes(row, PortableJson.TypeFor(tag));
            var size = row switch
            {
                PortableFile f => f.Length,
                PortableMedia m => m.Length,
                _ => 0,
            };
            writer.Write((byte)tag);
            writer.Write(json.Length);
            writer.Write(size);
            writer.Write(json);
            if (size > 0 && index < payloads.Length)
                writer.Write(payloads[index++]);
            var prior = counts.GetValueOrDefault(tag) ?? new PortableCount(tag, 0, 0, 0);
            counts[tag] = new(
                tag,
                prior.Count + 1,
                prior.JsonBytes + json.Length,
                prior.PayloadBytes + size
            );
        }
        Frame(header ?? Header);
        foreach (var row in rows)
            Frame(row);
        var digest = System.Security.Cryptography.SHA256.HashData(output.ToArray());
        Frame(
            new PortableTrailer(
                output.Length,
                counts.Values.ToArray(),
                Convert.ToHexStringLower(digest)
            )
        );
        return output.ToArray();
    }

    internal static Task<TransferPlan> Inspect(byte[] bytes, string? importAs = "previous") =>
        PortablePackage.InspectAsync(new MemoryStream(bytes), importAs);

    [Fact]
    public async Task Reads_the_exporters_v1_fixture_with_and_without_renaming()
    {
        var golden = await File.ReadAllBytesAsync(Golden);
        var plan = await Inspect(golden, null);
        Assert.Equal("previous/work", plan.Identity.Local("previous/old"));
        Assert.Equal("previous/old", plan.Identity.Map["previous/old"]);
        Assert.Equal(0, plan.RequiredReader);
        Assert.Equal(golden.Length, plan.Inventory.Bytes);
        Assert.Equal(
            2,
            plan.Inventory.Counts.Single(row => row.Tag == PortableTag.Authority).Count
        );
        Assert.Equal(1, plan.Report.Totals["node"]);
        var renamed = await Inspect(golden, "restored");
        Assert.Equal("restored/work", renamed.Identity.Local("previous/old"));
        Assert.Equal("restored/additional", renamed.Identity.Local("previous/additional"));
    }

    [Fact]
    public async Task Refuses_transport_corruption_truncation_unknown_tags_and_extra_bytes()
    {
        var golden = await File.ReadAllBytesAsync(Golden);
        foreach (var length in new[] { 0, 1, 11, 12, 16, 20, 27, golden.Length - 1 })
            await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(golden[..length]));
        foreach (
            var offset in new[]
            {
                0,
                8,
                10,
                12,
                Array.IndexOf(golden, (byte)255, 21) + 1,
                golden.Length - 4,
            }
        )
        {
            var copy = golden.ToArray();
            copy[offset] ^= 127;
            await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(copy));
        }
        await Assert.ThrowsAsync<InvalidDataException>(() => Inspect([.. golden, 0]));
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            Inspect("SQLite format 3\0"u8.ToArray())
        );
        await Assert.ThrowsAsync<InvalidDataException>(() =>
            Inspect("PK\u0003\u0004not-an-archive"u8.ToArray())
        );
        using var cancel = new CancellationTokenSource();
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            PortablePackage.InspectAsync(new MemoryStream(golden), "restored", cancel.Token)
        );
    }

    [Theory]
    [InlineData("{\"agent\":\"main\",\"\\u0061gent\":\"main\"}")]
    [InlineData("{\"a\":{\"b\":1,\"b\":2}}")]
    [InlineData("{\"a\":9007199254740992}")]
    [InlineData("{\"a\":-9007199254740992}")]
    [InlineData("{\"a\":1e500}")]
    [InlineData("{\"a\":\"\\uD800\"}")]
    public void Detects_invalid_open_data_before_materialization(string json)
    {
        var error = Record.Exception(() => PortableBounds.CheckJson(Encoding.UTF8.GetBytes(json)));
        Assert.True(error is InvalidDataException or InvalidOperationException or JsonException);
    }

    [Fact]
    public void Rejects_invalid_utf8_inside_an_unescaped_string()
    {
        Assert.Throws<InvalidDataException>(() => PortableBounds.CheckJson([34, 0xc0, 0xaf, 34]));
    }

    [Fact]
    public async Task Rejects_bad_declarations_before_body_reads_and_malformed_DTOs_before_trailer()
    {
        var bytes = Encode([Agent]);
        foreach (var offset in new[] { 13, 17 })
        {
            var prefix = bytes[..21];
            BinaryPrimitives.WriteUInt32LittleEndian(prefix.AsSpan(offset), uint.MaxValue);
            var error = await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(prefix));
            Assert.Null(error.InnerException);
        }
        var header = Encoding.UTF8.GetString(
            bytes,
            21,
            BinaryPrimitives.ReadInt32LittleEndian(bytes.AsSpan(13))
        );
        foreach (
            var bad in new[]
            {
                header.Replace("\"main\"", "false"),
                header.Replace("\"main\"", "null"),
                header.Replace("\"writer\"", "\"unknown\""),
                header.Replace("\"sourceReader\":4,", ""),
                header.Replace("\"sourceReader\":4", "\"sourceReader\":\"4\""),
                header.Replace("\"main\"", "\"main\",\"credentials\":{}"),
            }
        )
        {
            var prefix = bytes[..21];
            BinaryPrimitives.WriteInt32LittleEndian(
                prefix.AsSpan(13),
                Encoding.UTF8.GetByteCount(bad)
            );
            var error = await Assert.ThrowsAsync<InvalidDataException>(() =>
                Inspect([.. prefix, .. Encoding.UTF8.GetBytes(bad)])
            );
            Assert.IsType<JsonException>(error.InnerException);
        }
        bytes[24] = 255;
        await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(bytes));
        foreach (
            var unsupported in new[]
            {
                Header with
                {
                    RequiredFeatures = ["scripts"],
                },
                Header with
                {
                    RequiredReader = 5,
                },
                Header with
                {
                    AuthorityVersion = 2,
                },
            }
        )
        {
            var package = Encode([Agent], unsupported);
            await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(package));
        }
    }

    [Fact]
    public void Json_depth_token_and_active_authority_boundaries_are_inclusive()
    {
        static byte[] Nested(int depth) =>
            Encoding.UTF8.GetBytes(new string('[', depth) + new string(']', depth));
        PortableBounds.CheckJson(Nested(48));
        Assert.ThrowsAny<JsonException>(() => PortableBounds.CheckJson(Nested(49)));
        static byte[] ArrayOf(int count) =>
            Encoding.UTF8.GetBytes("[" + string.Join(',', Enumerable.Repeat("0", count)) + "]");
        Assert.Equal(100_000, PortableBounds.CheckJson(ArrayOf(99_998)));
        Assert.Throws<InvalidDataException>(() => PortableBounds.CheckJson(ArrayOf(99_999)));
        PortableBounds.CheckJson("[9007199254740991,-9007199254740991,1.5]"u8);
        var bounds = new PortableBounds();
        bounds.ChargeAuthority(PortableTag.Authority, 16 * 1024 * 1024, 250_000);
        Assert.Throws<InvalidDataException>(() =>
            bounds.ChargeAuthority(PortableTag.History, 1, 0)
        );
        bounds.ChargeAuthority(PortableTag.Authority, 0, 250_000);
        Assert.Throws<InvalidDataException>(() =>
            bounds.ChargeAuthority(PortableTag.History, 0, 1)
        );
    }

    [Theory]
    [InlineData(1, 65536, 0)]
    [InlineData(255, 65536, 0)]
    [InlineData(9, 2097152, 0)]
    [InlineData(14, 100, 67108864)]
    [InlineData(15, 100, 38797312)]
    public void Frame_limits_are_inclusive(int tag, int json, int binary)
    {
        var kind = (PortableTag)tag;
        var bounds = new PortableBounds();
        bounds.Admit(kind, json, binary);
        if (binary == 0)
            Assert.Throws<InvalidDataException>(() => bounds.Admit(kind, json + 1, binary));
        Assert.Throws<InvalidDataException>(() => bounds.Admit(kind, json, binary + 1));
    }

    [Theory]
    [InlineData(3, 2000)]
    [InlineData(13, 20000)]
    [InlineData(15, 4096)]
    [InlineData(16, 200000)]
    public void Aggregate_record_limits_are_inclusive(int tag, int count)
    {
        var bounds = new PortableBounds();
        void Admit() => bounds.Admit((PortableTag)tag, 2, 0);
        for (var i = 0; i < count; ++i)
            Admit();
        Assert.Throws<InvalidDataException>(Admit);
    }

    [Fact]
    public void Wire_and_structured_limits_charge_the_full_frame_before_reading()
    {
        var bounds = new PortableBounds();
        for (var i = 0; i < 127; ++i)
            bounds.Admit(PortableTag.Notice, 2097152, 0);
        Assert.Throws<InvalidDataException>(() =>
        {
            bounds.Admit(PortableTag.Notice, 2097151, 0);
            bounds.Admit(PortableTag.Notice, 2, 0);
        });
        bounds = new PortableBounds();
        for (var i = 0; i < 128; ++i)
            bounds.Admit(PortableTag.Notice, 2097152, 0);
        Assert.Equal(268435456, Assert.Single(bounds.Inventory).JsonBytes);
        foreach (var excess in new[] { 0, 1 })
        {
            bounds = new PortableBounds();
            for (var i = 0; i < 7; ++i)
                bounds.Admit(PortableTag.File, 2, 67108864);
            void Last() => bounds.Admit(PortableTag.File, 2, 67108864 - 12 - 8 * 11 + excess);
            if (excess == 0)
            {
                Last();
                Assert.Equal(536870912, bounds.Length);
            }
            else
                Assert.Throws<InvalidDataException>(Last);
        }
    }
}
