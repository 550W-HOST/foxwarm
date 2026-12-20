using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Models;
using Foxwarm.Secrets;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class TextRedactionTests
{

    [Fact]
    public async Task Placeholder_collisions_fail_closed_without_replacing_the_registered_value()
    {
        // A one-character digest makes collisions easy to construct.
        var redactor = new TextRedactor(
            Key,
            digestCharacters: 1,
            knownLabels: TextRedactionKnownLabels.All
        );
        var byPlaceholder = new Dictionary<string, string>(StringComparer.Ordinal);
        string? first = null;
        string? second = null;
        for (var index = 0; first is null; index++)
        {
            var candidate = "person-" + index;
            var placeholder = redactor.Placeholder(Encoding.UTF8.GetBytes(candidate));
            if (byPlaceholder.TryGetValue(placeholder, out var earlier))
                (first, second) = (earlier, candidate);
            else
                byPlaceholder[placeholder] = candidate;
        }
        await using var detector = await TextDetectionPeer.StartAsync(first, second!);
        using var http = ProviderHttpRequest.CreateClient(Foxwarm.Net.EgressPolicy.Unguarded);
        var options = new TextRedactionOptions(detector.Endpoint, null, .5, 30000);
        var scope = redactor.Begin(http, options, default);
        var redacted = await scope.RedactAsync("to " + first);
        var failure = await Assert.ThrowsAsync<TextRedactionException>(() =>
            redactor.Begin(http, options, default).RedactAsync("to " + second)
        );
        Assert.False(failure.Retryable);
        Assert.Contains("collision", failure.Message);
        Assert.Equal("to " + first, scope.Restore(redacted));
        // The failed text was not cached as a successful detection.
        await Assert.ThrowsAsync<TextRedactionException>(() =>
            redactor.Begin(http, options, default).RedactAsync("to " + second)
        );
        Assert.Equal(3, detector.Texts.Count);
    }
}
