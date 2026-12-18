using System.Buffers.Binary;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using Foxwarm.Channels;
using Foxwarm.Sessions;
using Microsoft.AspNetCore.Http;

namespace Foxwarm.Tests;

public sealed class QQBotMediaTests
{
    private static Task Until(Func<bool> condition) => TelegramChannelTests.Until(condition);

    private static IEnumerable<string> Files(ExternalChannelFixture f) =>
        Directory.Exists(Path.Combine(f.Manager.AgentDirectory("main"), ".temp", "channel-files"))
            ? Directory.GetFiles(
                Path.Combine(f.Manager.AgentDirectory("main"), ".temp", "channel-files"),
                "*",
                SearchOption.AllDirectories
            )
            : [];

    private static string QueueText(ExternalChannelFixture f) =>
        string.Join(
            "\n",
            f.Owner.Entry.Snapshot()
                .Queue.SelectMany(item => item.Parts ?? [])
                .Select(part => SessionWait.Text(part["system"]) ?? SessionWait.Text(part["text"]))
        );

    [Theory]
    [InlineData(5242880)]
    [InlineData(10002433)]
    public async Task Exact_large_boundary_streams_ordered_parts_and_real_wire_hashes_without_upload_replay(
        int size
    )
    {
        await using var peer = await QQBotPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = peer.Config() },
            dependencies: peer.Dependencies
        );
        f.Manager.AttachChannel("qq:group:room", f.Owner);
        await QQBotChannelTests.Start(f, peer);
        peer.Push("GROUP_AT_MESSAGE_CREATE", QQBotPeer.Message("expired-media", "request"));
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        peer.Respond = call =>
            Task.FromResult<IResult?>(
                call.Path.EndsWith("/messages")
                && SessionWait.Text(call.Body["msg_id"]) == "expired-media"
                    ? Results.Json(new { code = 40034005 }, statusCode: 400)
                    : null
            );
        var path = Path.Combine(f.Work, "large.bin");
        var bytes = new byte[size];
        for (var i = 0; i < bytes.Length; i++)
            bytes[i] = (byte)(i * 31 + i / 97);
        await File.WriteAllBytesAsync(path, bytes);
        await f
            .Manager.ChannelRegistry.Get("qq")!
            .SendFile!("group:room", new(path, "large.bin", null, false), "kept caption", default);
        var prepare = Assert.Single(peer.Calls, call => call.Path.EndsWith("/upload_prepare"));
        Assert.Equal(
            Convert.ToHexStringLower(MD5.HashData(bytes)),
            SessionWait.Text(prepare.Body["md5"])
        );
        Assert.Equal(
            Convert.ToHexStringLower(SHA1.HashData(bytes)),
            SessionWait.Text(prepare.Body["sha1"])
        );
        Assert.Equal(
            Convert.ToHexStringLower(MD5.HashData(bytes.AsSpan(0, Math.Min(size, 10_002_432)))),
            SessionWait.Text(prepare.Body["md5_10m"])
        );
        var puts = peer.Calls.Where(call => call.Method == "PUT").ToArray();
        Assert.Equal(bytes, puts.SelectMany(call => call.Bytes).ToArray());
        var finishes = peer
            .Calls.Where(call => call.Path.EndsWith("/upload_part_finish"))
            .ToArray();
        Assert.Equal(puts.Length, finishes.Length);
        for (var i = 0; i < puts.Length; i++)
        {
            Assert.Equal((i + 1).ToString(), finishes[i].Body["part_index"]!.ToString());
            Assert.Equal(
                Convert.ToHexStringLower(MD5.HashData(puts[i].Bytes)),
                SessionWait.Text(finishes[i].Body["md5"])
            );
            Assert.DoesNotContain(
                puts[i].Headers.Keys,
                key =>
                    key.Equals("Authorization", StringComparison.OrdinalIgnoreCase)
                    || key.Equals("Cookie", StringComparison.OrdinalIgnoreCase)
            );
            var order = peer.Calls.ToArray();
            Assert.True(Array.IndexOf(order, puts[i]) < Array.IndexOf(order, finishes[i]));
        }
        Assert.Single(peer.Calls, call => call.Path.EndsWith("/files"));
        var finals = peer.Sent.ToArray();
        Assert.Equal(2, finals.Length);
        Assert.Equal(finals[0].Body["msg_seq"]!.ToString(), finals[1].Body["msg_seq"]!.ToString());
        Assert.Equal(
            finals[0].Body["media"]!.ToJsonString(),
            finals[1].Body["media"]!.ToJsonString()
        );
        Assert.Null(finals[1].Body["msg_id"]);
    }

    [Theory]
    [InlineData("http://qpic.cn/a")]
    [InlineData("https://qpic.cn:444/a")]
    [InlineData("https://u:p@qpic.cn/a")]
    [InlineData("https://qpic.cn.evil.invalid/a")]
    public async Task Unsafe_asset_urls_fail_before_fetch(string url)
    {
        await using var peer = await QQBotPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = peer.Config() },
            dependencies: peer.Dependencies
        );
        f.Manager.AttachChannel("qq:group:room", f.Owner);
        await QQBotChannelTests.Start(f, peer);
        var attachments = QQBotPeer.Attachment();
        attachments[0]!["url"] = url;
        peer.Push(
            "GROUP_AT_MESSAGE_CREATE",
            QQBotPeer.Message("unsafe", "unsafe", attachments: attachments)
        );
        await Until(() => f.Owner.Entry.Snapshot().Queue.Count == 1);
        Assert.Contains("invalid", QueueText(f));
        Assert.Empty(Files(f));
        Assert.DoesNotContain(peer.Calls, call => call.Path == "/a" || call.Path == "/asset");
    }

    [Fact]
    public async Task A_refused_part_upload_keeps_the_refusal_without_the_signed_url()
    {
        await using var peer = await QQBotPeer.StartAsync();
        await using var f = await ExternalChannelFixture.CreateAsync(
            new() { ["qq"] = peer.Config() },
            dependencies: peer.Dependencies with
            {
                CreateQQBotHttp = () => new HttpClient(new RefusedParts(peer.CreateHttpHandler())),
            }
        );
        f.Manager.AttachChannel("qq:group:room", f.Owner);
        await QQBotChannelTests.Start(f, peer);
        var path = Path.Combine(f.Work, "large.bin");
        await File.WriteAllBytesAsync(path, new byte[5242880]);
        var error = await Assert.ThrowsAnyAsync<Exception>(() =>
            f.Manager.ChannelRegistry.Get("qq")!
                .SendFile!("group:room", new(path, "large.bin", null, false), null, default)
        );
        Assert.True(ChannelFailure.Refused(error));
        var described = ChannelFailure.Describe(error, "QQ Bot sending");
        Assert.Contains("cos.myqcloud.com: its address is blocked by this deployment's network policy", described);
        Assert.DoesNotContain("/part/", described);
        Assert.DoesNotContain("https://", described);
    }

    // The presigned part host refused as the guarded connect callback refuses it.
    private sealed class RefusedParts(HttpMessageHandler inner) : DelegatingHandler(inner)
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken token) =>
            request.Method == HttpMethod.Put
                ? throw new HttpRequestException(
                    "Connection to " + request.RequestUri + " failed.",
                    new Foxwarm.Net.EgressDeniedException(request.RequestUri!.Host, null)
                )
                : base.SendAsync(request, token);
    }
}
