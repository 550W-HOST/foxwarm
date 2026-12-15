using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Transfer;

namespace Foxwarm.Tests;

public sealed class PortablePackageTests
{
    internal static readonly PortableHeader Header = new("1.0", "main", 4, 0, 1, []);
    internal static readonly PortableAgent Agent = new("main", "Notes", null, true, null);
    internal static readonly TransferTarget Target = new("previous", (_, _) => false, _ => true);
    private static string Golden =>
        Path.Combine(AppContext.BaseDirectory, "Transfer", "Fixtures", "v1.fwagent");

    internal static async IAsyncEnumerable<PortableEntry> Entries(IEnumerable<IPortableRecord> rows)
    {
        await Task.CompletedTask;
        foreach (var row in rows)
            yield return new(row);
    }

    internal static async Task<byte[]> Encode(
        IEnumerable<IPortableRecord> rows,
        PortableHeader? header = null
    )
    {
        using var output = new MemoryStream();
        await PortablePackage.WriteAsync(output, header ?? Header, Entries(rows));
        return output.ToArray();
    }

    internal static Task<TransferPlan> Inspect(byte[] bytes, TransferTarget? target = null) =>
        PortablePackage.InspectAsync(
            new MemoryStream(bytes),
            target ?? Target,
            TenantImageDecoder.Local
        );

    private static async IAsyncEnumerable<PortableEntry> GoldenEntries()
    {
        var message = JsonNode
            .Parse(
                """{"role":"model","parts":[{"text":"Saved."}],"__meta":{"seq":1,"timestamp":1010}}"""
            )!
            .AsObject();
        IPortableRecord[] rows =
        [
            Agent,
            new PortableMember("work", "main", ["old"], null, "Work", false, true, "Saved."),
            new PortableReservation("old", "work"),
            new PortableBranch("work", null, 0, 0, 1000, 1000),
            new PortableMessage("work", "main", 1, 1010, "model", message),
            new PortableAuthority("work", "main", 1, 1, 1010, 2, 1, null, null, null, null),
            new PortableHistory("work", 0, message),
            new PortableTask(
                "task_example",
                "Continue work",
                null,
                "active",
                null,
                "session",
                "old",
                "work",
                null,
                null,
                1010,
                1020,
                null,
                null
            ),
            new PortableNote("task_example", 0, "user", null, "Carry this forward.", 1020),
            new PortableTimer(
                "clock",
                "work",
                "Review notes.",
                1020,
                2000,
                null,
                false,
                null,
                null,
                null,
                null
            ),
            new PortableDirectory("docs"),
        ];
        await foreach (var entry in Entries(rows))
            yield return entry;
        using var stream = new MemoryStream([0, 255, 13, 10]);
        yield return new(new PortableFile("docs/raw", 4), stream);
        yield return new(new PortableNotice("secret", "example"));
    }

    [Fact]
    public async Task Reads_an_independently_framed_v1_fixture_and_writes_the_same_bytes()
    {
        var golden = await File.ReadAllBytesAsync(Golden);
        var plan = await Inspect(golden);
        Assert.Equal("previous/work", plan.Identity.Local("old"));
        Assert.Equal("previous/old", plan.Identity.Map["old"]);
        Assert.Equal(0, plan.RequiredReader);
        Assert.Contains(
            plan.Report.Preview,
            item => item == new PortableNotice("secret", "example")
        );
        using var output = new MemoryStream();
        var inventory = await PortablePackage.WriteAsync(output, Header, GoldenEntries());
        Assert.Equal(golden, output.ToArray());
        Assert.Equal(inventory.Counts, plan.Inventory.Counts);
        Assert.Equal(golden.Length, inventory.Bytes);
        Assert.Equal(inventory.PrefixSha256, plan.Inventory.PrefixSha256);
        output.Position = 0;
        var source = await PortablePackage.VerifyExportAsync(output, TenantImageDecoder.Local);
        Assert.Equal("work", source.Identity.Local("old"));
        Assert.Equal("main", source.Identity.Destination);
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
            PortablePackage.InspectAsync(
                new MemoryStream(golden),
                Target,
                TenantImageDecoder.Local,
                cancel.Token
            )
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
        var bytes = await File.ReadAllBytesAsync(Golden);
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
            var package = await Encode([Agent], unsupported);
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
        bounds.Admit(kind, json, binary, long.MaxValue);
        if (binary == 0)
            Assert.Throws<InvalidDataException>(() =>
                bounds.Admit(kind, json + 1, binary, long.MaxValue)
            );
        Assert.Throws<InvalidDataException>(() =>
            bounds.Admit(kind, json, binary + 1, long.MaxValue)
        );
    }

    [Theory]
    [InlineData(3, 2000)]
    [InlineData(13, 20000)]
    [InlineData(15, 4096)]
    [InlineData(16, 200000)]
    public void Aggregate_record_limits_are_inclusive(int tag, int count)
    {
        var bounds = new PortableBounds();
        void Admit() => bounds.Admit((PortableTag)tag, 2, 0, long.MaxValue);
        for (var i = 0; i < count; ++i)
            Admit();
        Assert.Throws<InvalidDataException>(Admit);
    }

    [Fact]
    public void Wire_and_structured_limits_charge_the_full_frame_before_reading()
    {
        var bounds = new PortableBounds();
        for (var i = 0; i < 127; ++i)
            bounds.Admit(PortableTag.Notice, 2097152, 0, 0);
        Assert.Throws<InvalidDataException>(() =>
        {
            bounds.Admit(PortableTag.Notice, 2097151, 0, 0);
            bounds.Admit(PortableTag.Notice, 2, 0, 0);
        });
        bounds = new PortableBounds();
        for (var i = 0; i < 128; ++i)
            bounds.Admit(PortableTag.Notice, 2097152, 0, 0);
        Assert.Equal(268435456, Assert.Single(bounds.Inventory).JsonBytes);
        foreach (var excess in new[] { 0, 1 })
        {
            bounds = new PortableBounds();
            for (var i = 0; i < 7; ++i)
                bounds.Admit(PortableTag.File, 2, 67108864, long.MaxValue);
            void Last() =>
                bounds.Admit(PortableTag.File, 2, 67108864 - 12 - 8 * 11 + excess, long.MaxValue);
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
