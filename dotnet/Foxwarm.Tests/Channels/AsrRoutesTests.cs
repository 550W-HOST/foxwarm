using System.Net;
using Foxwarm.Asr;

namespace Foxwarm.Tests;

public sealed partial class AsrRoutesTests
{
    [Fact]
    public async Task Final_POST_forwards_real_multipart_fields_with_inclusive_limit_and_no_private_output()
    {
        await using var f = await Fixture.Create();
        var context = new string('c', 2500) + "LATEST-DRAFT-TAIL-SENTINEL";
        using var audio = f.Audio((int)AsrProxy.AudioLimit, "  " + context + "  ");
        audio.Add(new StringContent(" English "), "language");
        audio.Add(new StringContent(" 10 "), "segmentSeconds");
        var response = await f.Client.PostAsync("/api/asr/transcribe", audio);
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        var result = await Json(response);
        Assert.Equal("scripted final", result["text"]!.ToString());
        Assert.Equal(AsrProxy.AudioLimit, f.AudioLength);
        Assert.Equal(context, f.Metadata["context"]!.ToString());
        Assert.Equal("English", f.Metadata["language"]!.ToString());
        Assert.Equal("10", f.Metadata["segmentSeconds"]!.ToString());
        Assert.DoesNotContain(Fixture.Key, result.ToJsonString());
        Assert.Null(result["privatePath"]);
        Assert.Null(result["credential"]);
        using var oversized = f.Audio((int)AsrProxy.AudioLimit + 1);
        Assert.Equal(
            HttpStatusCode.RequestEntityTooLarge,
            (await f.Client.PostAsync("/api/asr/transcribe", oversized)).StatusCode
        );
        Assert.Equal(1, f.Uploads);
    }
}
