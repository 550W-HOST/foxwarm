using System.Net;
using System.Text;
using Foxwarm.Secrets;
using Foxwarm.Sessions;
using Foxwarm.Vector;

namespace Foxwarm.Tests;

public sealed partial class LlmFailureStateTests
{
    private const string ErrorSecret = "synthetic+quoted+value+0123456789";

    private static void AssertNoPiece(string text)
    {
        for (var start = 0; start + 6 <= ErrorSecret.Length; start++)
            Assert.DoesNotContain(ErrorSecret.Substring(start, 6), text);
    }

    private static HttpResponseMessage Quoting(int before, HttpStatusCode status) =>
        new(status) { Content = new StringContent(new string('y', before) + ErrorSecret + " end", Encoding.UTF8, "text/plain") };

    // The fixture's history doesn't mask, so this sees the reason as the request owner made it.
    [Fact]
    public async Task A_secret_in_a_provider_error_is_masked_before_the_error_is_cut()
    {
        using var temp = new TempDirectory();
        using var secrets = new InstanceSecrets(temp.Path);
        secrets.Store.Set("live-key", ErrorSecret);
        // Six attempts, each with the value at another place around the cut at 240.
        int[] before = [0, 200, 215, 222, 230, 239];
        using var fixture = new Provider(
            attempt => Quoting(before[attempt - 1], HttpStatusCode.ServiceUnavailable),
            secrets: secrets
        );
        await fixture.Enqueue("fail");
        await fixture.Run();
        Assert.Equal(before.Length, fixture.Attempts);
        var history = string.Join('\n', (await fixture.Store.LoadAsync("s"))!.History.Select(row => row.ToJson().ToJsonString()));
        Assert.Contains("503: [[FW_SECRET:live-key]] end", history);
        Assert.Contains(new string('y', 222) + "[[FW_SECRET:", history);
        AssertNoPiece(history);
    }

    [Theory]
    [InlineData(HttpStatusCode.OK)]
    [InlineData(HttpStatusCode.BadGateway)]
    public async Task A_secret_in_an_embedding_error_is_masked_before_the_error_is_cut(HttpStatusCode status)
    {
        using var temp = new TempDirectory();
        using var secrets = new InstanceSecrets(temp.Path);
        secrets.Store.Set("live-key", ErrorSecret);
        using var client = new HttpClient(new Answer(() => Quoting(485, status)));
        var config = VectorConfiguration.Capture(null) with { BaseUrl = "http://localhost" };
        var error = await Assert.ThrowsAsync<InvalidDataException>(() =>
            VectorRuntime.RequestEmbeddingAsync(client, config, text => secrets.Redact(text, "embedding"), "query", true, default)
        );
        Assert.Contains("y[[FW_SECRET:", error.Message);
        AssertNoPiece(error.Message);
    }

    private sealed class Answer(Func<HttpResponseMessage> response) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(response());
    }
}
