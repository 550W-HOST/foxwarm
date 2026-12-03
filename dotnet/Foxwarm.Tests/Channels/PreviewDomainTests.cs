using System.Text.Json.Nodes;
using Foxwarm.Previews;

namespace Foxwarm.Tests;

public sealed class PreviewDomainTests
{
    private static PreviewDomain Read(string domain, string? url = null) =>
        PreviewDomain.Read(new JsonObject { ["previewDomain"] = domain, ["url"] = url })!;

    [Fact]
    public void Hostnames_carry_the_ID_and_in_hosted_mode_the_tenant_slug()
    {
        var domain = Read("Preview.Example.Test");
        Assert.Equal("abcdefghij.preview.example.test", domain.Host("abcdefghij", null));
        Assert.Equal("abcdefghij--alpha.preview.example.test", domain.Host("abcdefghij", "alpha"));
        Assert.Equal(("abcdefghij", (string?)null), domain.Parse("ABCDEFGHIJ.preview.example.test.", hosted: false));
        Assert.Equal(("abcdefghij", "alpha"), domain.Parse("abcdefghij--alpha.preview.example.test", hosted: true));
        // A slug may itself contain `--`; the ID has a fixed width.
        Assert.Equal(("abcdefghij", "team--a"), domain.Parse("abcdefghij--team--a.preview.example.test", hosted: true));
        foreach (var host in new[] { "abcdefghij--alpha.preview.example.test", "abcdefghi1.preview.example.test", "x.abcdefghij.preview.example.test", "preview.example.test", "abcdefghij.example.test" })
            Assert.Null(domain.Parse(host, hosted: false));
        Assert.Null(domain.Parse("abcdefghij.preview.example.test", hosted: true));
        // Every name under the suffix is reserved, valid or not.
        Assert.True(domain.Contains("anything.preview.example.test"));
        Assert.True(domain.Contains("PREVIEW.example.test."));
        Assert.False(domain.Contains("xpreview.example.test"));
        // A DNS label is at most 63 characters: ID, `--` and a slug of at most 51.
        Assert.Equal(63, domain.Host("abcdefghij", new string('s', 51)).Split('.')[0].Length);
        var long_ = Assert.Throws<InvalidOperationException>(() => domain.Host("abcdefghij", new string('s', 52)));
        Assert.Contains("51", long_.Message);
    }

    [Fact]
    public void The_setting_is_validated_and_never_covers_the_WebUI()
    {
        Assert.Null(PreviewDomain.Read(new JsonObject()));
        foreach (var bad in new JsonNode?[] { "", "-a.example", "a..example", "*.example.test", "example.test/x", 3 })
            Assert.Throws<InvalidDataException>(() => PreviewDomain.Read(new JsonObject { ["previewDomain"] = bad?.DeepClone() }));
        Assert.Throws<InvalidDataException>(() => Read("example.test", "https://app.example.test/"));
        Assert.Throws<InvalidDataException>(() => Read("example.test", "https://example.test/"));
        Assert.NotNull(Read("preview.example.test", "https://app.example.test/"));
    }
}
