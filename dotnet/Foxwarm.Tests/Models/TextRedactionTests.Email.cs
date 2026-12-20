using System.Text;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed partial class TextRedactionTests
{
    // Detected email ranges cover the address only, whatever enclosing characters the
    // detector included; other labels keep the detector's range.
    [Theory]
    [InlineData("Fox Bot <a.b@example.com>", "<a.b@example.com", "private_email", "Fox Bot <{0}>")]
    [InlineData("Fox Bot <a.b@example.com>", "<a.b@example.com>", "private_email", "Fox Bot <{0}>")]
    [InlineData("mail (a.b@example.com) now", " (a.b@example.com) ", "private_email", "mail ({0}) now")]
    [InlineData("to: \"a.b@example.com\"", "\"a.b@example.com\"", "private_email", "to: \"{0}\"")]
    [InlineData("to: “a.b@example.com”", "“a.b@example.com”", "private_email", "to: “{0}”")]
    [InlineData("to: <\"a b\"@example.com>", "<\"a b\"@example.com>", "private_email", "to: <{0}>")]
    [InlineData("Fox Bot <a.b@example.com>", "<a.b@example.com", "secret", "Fox Bot {1}>")]
    public async Task Email_ranges_exclude_enclosing_characters(
        string text,
        string detected,
        string label,
        string expected
    )
    {
        await using var detector = await TextDetectionPeer.StartAsync(detected);
        detector.Labels[detected] = label;
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var options = new TextRedactionOptions(detector.Endpoint, null, .5, 30000);
        var redactor = new TextRedactor(Key);
        var scope = redactor.Begin(http, options, default);
        var result = await scope.RedactAsync(text);
        var address = detected.Trim(' ', '<', '>', '(', ')', '"', '“', '”');
        if (address.StartsWith("a b", StringComparison.Ordinal))
            address = "\"" + address;
        Assert.Equal(
            string.Format(
                expected,
                redactor.Placeholder(Encoding.UTF8.GetBytes(address)),
                redactor.Placeholder(Encoding.UTF8.GetBytes(detected))
            ),
            result
        );
        Assert.Equal(text, scope.Restore(result));
    }

    [Fact]
    public async Task An_email_range_of_only_enclosing_characters_is_dropped()
    {
        await using var detector = await TextDetectionPeer.StartAsync("<>");
        detector.Labels["<>"] = "private_email";
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var options = new TextRedactionOptions(detector.Endpoint, null, .5, 30000);
        var scope = new TextRedactor(Key).Begin(http, options, default);
        Assert.Equal("empty <> here", await scope.RedactAsync("empty <> here"));
    }
}
