using System.Text.Json.Nodes;
using Foxwarm.Images;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using SkiaSharp;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests;

public sealed partial class TransferInspectionTests
{
    [Theory]
    [InlineData("image/png")]
    [InlineData("image/tiff")]
    public async Task Stored_originals_above_the_model_pixel_budget_still_transfer(string mime)
    {
        const int side = 8200;
        var bytes = mime == "image/png" ? GrayPng() : TiffDirectory();
        using var temp = new TempDirectory();
        var store = new ImageBlobStore(temp.Path);
        var reference = await store.PutAsync(bytes, mime, "large");
        Assert.True(await ImageInputPolicy.IsOversizedAsync(store.Decoder, bytes, mime));
        var media = new PortableMedia((string)reference["blobId"]!, mime, bytes.Length);
        var message = new JsonObject
        {
            ["role"] = "user",
            ["parts"] = new JsonArray(new JsonObject { ["inlineDataRef"] = reference }),
        };
        async IAsyncEnumerable<PortableEntry> Rows()
        {
            await foreach (
                var entry in Entries([
                    Agent,
                    Member("work"),
                    Authority("work", 1),
                    new PortableHistory("work", 0, message),
                ])
            )
                yield return entry;
            using var stream = new MemoryStream(bytes);
            yield return new(media, stream);
        }
        using var package = new MemoryStream();
        await PortablePackage.WriteAsync(package, Header, Rows());
        package.Position = 0;
        await PortablePackage.VerifyExportAsync(package, store.Decoder);
        await Inspect(package.ToArray());

        static byte[] GrayPng()
        {
            using var bitmap = new SKBitmap(side, side, SKColorType.Gray8, SKAlphaType.Opaque);
            bitmap.Erase(SKColors.Black);
            using var image = SKImage.FromBitmap(bitmap);
            using var data = image.Encode(SKEncodedImageFormat.Png, 90);
            return data.ToArray();
        }

        static byte[] TiffDirectory()
        {
            // The TIFF probe reads only first-directory dimensions and strip metadata.
            using var output = new MemoryStream();
            using var writer = new BinaryWriter(output);
            writer.Write("II"u8);
            writer.Write((ushort)42);
            writer.Write(8);
            writer.Write((ushort)4);
            foreach (var (tag, value) in new[] { (256, side), (257, side), (273, 62), (279, 1) })
            {
                writer.Write((ushort)tag);
                writer.Write((ushort)4);
                writer.Write(1);
                writer.Write(value);
            }
            writer.Write(0);
            writer.Write((byte)0);
            return output.ToArray();
        }
    }

    [Fact]
    public async Task A_converted_Session_can_leave_both_Agents_without_reserving_the_other_namespace()
    {
        var from = new TransferReport();
        var ledger = new Dictionary<string, string> { ["research"] = "writer/main" };
        Assert.Empty(TransferSelection.Reservations("main", ledger, from));
        Assert.Equal("writer/main", from.DroppedIdentities["research"]);
        var remaining = await Inspect(
            await Encode([Agent, Member("other"), Authority("other"), .. from.Preview])
        );
        Assert.Equal("writer/main", remaining.Report.DroppedIdentities["research"]);
        Assert.DoesNotContain("research", remaining.Identity.Map.Keys);

        var report = new TransferReport();
        ledger.Add("writer/old", "writer/main");
        var selected = TransferSelection.Reservations("writer", ledger, report);
        var row = Parse(
            """
            {"id":"writer/main","agent":"writer","aliases":["research","writer/old"],
             "sessionStateVersion":1,"busy":false,"queue":[],"history":[],"nextMessageSeq":2,"nextBlockId":2}
            """
        );
        var member = TransferSelection.Member("writer", row, report)!;
        var source = await TransferSelection.ReadAuthorityAsync(
            StreamOf(row),
            "writer/main",
            "writer",
            report
        );
        Assert.Equal(["writer/old"], member.Aliases);
        Assert.Equal("writer/old", (string?)Assert.Single(source["aliases"]!.AsArray()));
        Assert.Single(report.DroppedIdentities);
        var history = new TransferHistory(report);
        // A move rewrites session_id but retains agent on the older physical Archive rows.
        var original = ArchiveMessageRecord.FromStored(
            "writer/main",
            "main",
            1,
            1,
            "user",
            """{"role":"user","parts":[{"text":"Originally research"}]}"""
        );
        var message = TransferSelection.Message(original, history);
        var block = TransferSelection.Block(
            new(
                "writer/main",
                "main",
                1,
                1,
                "message",
                1,
                1,
                null,
                1,
                1,
                null,
                null,
                "Research summary",
                null,
                2
            )
        );
        Assert.Equal("Originally research", (string?)message.Message["parts"]![0]!["text"]);
        var encoded = await Encode(
            [
                Agent with
                {
                    Name = "writer",
                },
                member,
                .. selected,
                message,
                block,
                .. TransferSelection.Authority("writer/main", source, history, report),
                .. report.Preview,
            ],
            Header with
            {
                Agent = "writer",
            }
        );
        await PortablePackage.VerifyExportAsync(
            new MemoryStream(encoded),
            TenantImageDecoder.Local
        );
        var plan = await Inspect(encoded, Target with { Conflict = (_, id) => id == "research" });
        Assert.Equal("writer/main", plan.Report.DroppedIdentities["research"]);
        Assert.Equal("previous/main", plan.Identity.Local("writer/old"));
        Assert.DoesNotContain("research", plan.Identity.Map.Keys);
        Assert.Equal(
            "previous/old",
            (string?)Assert.Single(plan.Identity.Context("writer/main")["aliases"]!.AsArray())
        );
    }

    [Fact]
    public async Task Reader_drops_unprojected_cross_namespace_aliases_and_edges_in_both_directions()
    {
        var bytes = await Encode([
            Agent,
            Member("a", null, "writer/old", "former", "earlier"),
            new PortableReservation("earlier", "former"),
            new PortableReservation("writer/old", "a"),
            new PortableReservation("former", "writer/old"),
            new PortableReservation("gone", "other/live"),
            Authority("a"),
        ]);
        var plan = await Inspect(
            bytes,
            Target with
            {
                Conflict = (kind, id) => kind == TransferKey.Session && id != "previous/a",
            }
        );
        Assert.Single(plan.Identity.Map);
        Assert.Null(plan.Identity.Context("a")["aliases"]);
        Assert.Equal("a", plan.Report.DroppedIdentities["writer/old"]);
        Assert.Equal("writer/old", plan.Report.DroppedIdentities["former"]);
        Assert.Equal("writer/old", plan.Report.DroppedIdentities["earlier"]);
        Assert.Equal("other/live", plan.Report.DroppedIdentities["gone"]);
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task Case_only_collisions_name_both_the_current_and_conflicting_IDs(bool alias)
    {
        IPortableRecord[] rows = alias
            ?
            [
                Agent,
                Member("Work", null, "work"),
                new PortableReservation("work", "Work"),
                Authority("Work"),
            ]
            : [Agent, Member("Work"), Member("work"), Authority("Work"), Authority("work")];
        var package = await Encode(rows);
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(package));
        Assert.Contains("Work", error.Message);
        Assert.Contains("work", error.Message);
    }

    [Fact]
    public void Planner_messages_lose_source_account_continuations_but_keep_their_text()
    {
        var marker = Parse(
            """
            {"role":"model","parts":[{"text":"Compacted"}],"compaction":{"planner":{"messages":[
              {"role":"model","providerMeta":{"providerSpecificFields":{"reasoning_signature":"account"}},
               "parts":[{"text":"A summary","providerMeta":{"signature":"opaque","encryptedThinking":"opaque",
                 "openaiResponses":{"outputItem":{"encrypted_content":"opaque"},"sourceModelId":"original"}}},
                 {"functionCall":{"args":{"providerMeta":{"signature":"literal argument"}}}}]}
            ]}}}
            """
        );
        var projected = new TransferHistory(new()).Project(marker);
        var nested = projected["compaction"]!["planner"]!["messages"]![0]!;
        Assert.Null(nested["providerMeta"]);
        var part = nested["parts"]![0]!;
        Assert.Equal("A summary", (string?)part["text"]);
        Assert.Equal("original", (string?)part["providerMeta"]!["sourceModelId"]);
        Assert.Null(part["providerMeta"]!["signature"]);
        Assert.Null(part["providerMeta"]!["encryptedThinking"]);
        Assert.Null(part["providerMeta"]!["openaiResponses"]);
        Assert.Equal(
            "literal argument",
            (string?)nested["parts"]![1]!["functionCall"]!["args"]!["providerMeta"]!["signature"]
        );
    }
}
