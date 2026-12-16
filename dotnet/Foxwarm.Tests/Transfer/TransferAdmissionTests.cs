using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Transfer;
using static Foxwarm.Tests.PortablePackageTests;

namespace Foxwarm.Tests;

public sealed class TransferAdmissionTests
{
    [Theory]
    [InlineData("/absolute")]
    [InlineData("a//b")]
    [InlineData("../escape")]
    [InlineData("a/./b")]
    [InlineData("a/../b")]
    [InlineData("a\\b")]
    [InlineData("\\\\host\\share")]
    [InlineData("x:a")]
    [InlineData("a/file:stream")]
    [InlineData("a/aux.txt")]
    [InlineData("a/COM1")]
    [InlineData("a/Lpt¹.ext")]
    [InlineData(".temp/sent-files/x")]
    [InlineData("TMP/file")]
    [InlineData("control\u0000")]
    [InlineData("bad\nname")]
    [InlineData("a/end.")]
    [InlineData("end ")]
    [InlineData("e\u0301")]
    public void Non_portable_components_and_temporary_trees_are_excluded(string path)
    {
        Assert.Throws<InvalidDataException>(() => PortableBounds.FilePath("main", path));
    }

    [Fact]
    public async Task Refuses_aliasing_missing_parents_and_file_directory_collisions()
    {
        foreach (
            var path in new[]
            {
                "Docs",
                "docs",
                "Docs/New",
                "docs/data",
                "docs/Data",
                "docs/data/child",
                "absent/item",
            }
        )
        {
            var bytes = Encode([
                Agent,
                new PortableDirectory("docs"),
                new PortableFile("docs/data", 0),
                new PortableDirectory(path),
            ]);
            await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(bytes));
        }
    }

    [Fact]
    public void Path_limits_count_utf8_components_and_the_destination_key()
    {
        var segment = new string('é', 127) + 'a';
        PortableBounds.FilePath("main", segment);
        Assert.Throws<InvalidDataException>(() => PortableBounds.FilePath("main", segment + 'b'));
        var path = string.Join('/', Enumerable.Repeat("a", 32));
        PortableBounds.FilePath("main", path);
        Assert.Throws<InvalidDataException>(() => PortableBounds.FilePath("main", path + "/b"));
        var key = string.Join('/', Enumerable.Repeat(segment, 9)) + "/" + new string('x', 252);
        Assert.Equal(2556, Encoding.UTF8.GetByteCount(key));
        PortableBounds.FilePath("main", key);
        Assert.Throws<InvalidDataException>(() => PortableBounds.FilePath("main", key + 'x'));
        Assert.Throws<InvalidDataException>(() => PortableBounds.FilePath("renamed", key));
        var full =
            string.Join('/', Enumerable.Repeat(segment, 15)) + "/" + new string('x', 254) + "/a";
        Assert.Equal(4096, Encoding.UTF8.GetByteCount(full));
        Assert.Null(AgentFilePaths.Problem(full));
        Assert.NotNull(AgentFilePaths.Problem(full + 'x'));
        var identity = new TransferIdentity("main", "previous", new());
        var member = new PortableMember(
            new string('x', 250),
            "main",
            [],
            null,
            null,
            false,
            false,
            null
        );
        identity.Add(member);
        Assert.Throws<InvalidDataException>(() =>
            identity.Add(member with { Id = member.Id + "x" })
        );
    }

    [Fact]
    public async Task Raw_authority_checks_binding_version_and_settlement_before_normalization()
    {
        static Task<JsonObject> Read(JsonObject raw) =>
            TransferSelection.ReadAuthorityAsync(
                new MemoryStream(Encoding.UTF8.GetBytes(raw.ToJsonText())),
                "writer/main",
                "writer",
                new TransferReport()
            );
        var good = JsonNode
            .Parse(
                """
                {"agent":"writer","id":"writer/main","sessionStateVersion":1,"busy":false,"history":[],"queue":[]}
                """
            )!
            .AsObject();
        var normalized = await Read(good);
        Assert.Equal(1, SessionWait.Number(normalized["nextMessageSeq"]));
        foreach (
            var change in new JsonObject[]
            {
                new() { ["agent"] = "main" },
                new() { ["id"] = "other" },
                new() { ["busy"] = true },
                new() { ["stopping"] = true },
                new() { ["queue"] = new JsonArray(new JsonObject()) },
                new() { ["sessionStateVersion"] = 2 },
                new() { ["runtime"] = "acp" },
            }
        )
        {
            var raw = good.DeepClone().AsObject();
            var (key, value) = change.Single();
            raw[key] = value!.DeepClone();
            await Assert.ThrowsAsync<InvalidDataException>(() => Read(raw));
        }
    }

    [Theory]
    [InlineData("image/png", 33554432)]
    [InlineData("audio/wav", 38797312)]
    public async Task Media_admission_checks_the_declared_type_before_reading_payload(
        string mime,
        int limit
    )
    {
        var bad = Encode([Agent, new PortableMedia("original", mime, limit + 1)]);
        var error = await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(bad));
        Assert.Null(error.InnerException);
    }

    [Fact]
    public void Alias_selection_is_closed_and_repeated_targets_are_resolved_once()
    {
        var identity = new TransferIdentity("writer", "previous", new());
        identity.Add(
            new PortableMember(
                "writer/live",
                "writer",
                ["writer/first", "writer/second"],
                null,
                null,
                false,
                false,
                null
            )
        );
        var ledger = new Dictionary<string, string>
        {
            ["writer/first"] = "writer/middle",
            ["writer/middle"] = "writer/live",
            ["writer/second"] = "writer/middle",
        };
        foreach (var (name, owner) in ledger)
            identity.Add(new PortableReservation(name, owner));
        identity.Seal();
        Assert.Equal("previous/live", identity.Local("writer/first"));
        Assert.Equal("previous/live", identity.Local("writer/second"));
        Assert.Equal("previous/middle", identity.Map["writer/middle"]);
    }

    [Fact]
    public async Task Historical_literals_survive_and_live_download_and_provider_handles_do_not()
    {
        var report = new TransferReport();
        var history = new TransferHistory(report);
        var request = JsonNode
            .Parse(
                """
                {"role":"model","parts":[{"functionCall":{"id":"c","name":"add_secret","args":{"value":"literal from history"}},
                 "providerMeta":{"signature":"old","sourceModelId":"old-model"}}]}
                """
            )!
            .AsObject();
        var requestRow = history.Project(request);
        Assert.Equal(
            "literal from history",
            (string?)requestRow["parts"]![0]!["functionCall"]!["args"]!["value"]
        );
        Assert.Null(requestRow["parts"]![0]!["providerMeta"]!["signature"]);
        Assert.Equal(
            "old-model",
            (string?)requestRow["parts"]![0]!["providerMeta"]!["sourceModelId"]
        );
        var delivery = JsonNode
            .Parse(
                """
                {"role":"tool","parts":[{"functionResponse":{"tool_use_id":"x","name":"send_file","response":{
                  "fullPath":"/old/file","webuiDownload":{"url":"expired"},
                  "fileDelivery":{"fileName":"notes.txt","downloadPath":"old","location":{"kind":"agent","agent":"main","path":"docs/notes"}},
                  "nested":[{"fileDelivery":{"fileName":"nested.txt","downloadPath":"old"}}]
                }}}]}
                """
            )!
            .AsObject();
        var result = history.Project(delivery)["parts"]![0]!["functionResponse"]!["response"]!;
        Assert.Equal("notes.txt", (string?)result["fileDelivery"]!["fileName"]);
        Assert.Null(result["fileDelivery"]!["location"]);
        Assert.Null(result["nested"]![0]!["fileDelivery"]!["downloadPath"]);
        Assert.Null(result["fullPath"]);
        Assert.Null(result["webuiDownload"]);
        Assert.Equal(2, report.Totals["fileDelivery"]);
        var bytes = Encode([
            Agent,
            new PortableMember("a", "main", [], null, null, false, false, null),
            new PortableAuthority("a", "main", 1, 1, 0, 1, 1, null, null, null, null),
            new PortableHistory("a", 0, requestRow),
        ]);
        await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(bytes));
    }

    [Fact]
    public async Task Local_rules_require_an_unchanged_name_and_contained_Agent_roots()
    {
        var escaping = JsonNode
            .Parse(
                """[{"action":"allow","tool":"read","path":{"allWithin":"${agent.dir}/../other"}}]"""
            )!
            .AsArray();
        var invalid = Encode(
            [Agent with { Name = "writer", Rules = escaping }],
            Header with
            {
                Agent = "writer",
            }
        );
        await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(invalid, null));
        var rules = JsonNode
            .Parse("""[{"id":"hold","action":"deny","match":{"tool":"exec"}}]""")!
            .AsArray();
        var package = Encode(
            [Agent with { Name = "writer", Rules = rules }],
            Header with
            {
                Agent = "writer",
            }
        );
        await Assert.ThrowsAsync<InvalidDataException>(() => Inspect(package));
        var plan = await Inspect(package, null);
        Assert.True(JsonNode.DeepEquals(rules, plan.Metadata["rules"]));
    }

    [Fact]
    public async Task Payloads_are_read_in_bounded_chunks_from_a_forward_only_stream()
    {
        var bytes = new byte[256 * 1024];
        bytes[0] = 0xff;
        var encoded = Encode([Agent, new PortableFile("opaque", bytes.Length)], null, bytes);
        await PortablePackage.InspectAsync(new ChunkedStream(encoded), "previous");
    }

    private sealed class ChunkedStream(byte[] bytes) : MemoryStream(bytes)
    {
        public override bool CanSeek => false;

        public override ValueTask<int> ReadAsync(
            Memory<byte> buffer,
            CancellationToken cancellationToken = default
        )
        {
            Assert.InRange(buffer.Length, 1, 65536);
            return base.ReadAsync(buffer[..Math.Min(109, buffer.Length)], cancellationToken);
        }
    }
}
