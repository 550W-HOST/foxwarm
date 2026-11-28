using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Text;
using Foxwarm.Hosted.Forwarding;

namespace Foxwarm.Tests.Hosted;

public sealed class CustomDomainDnsTests
{
    private static readonly byte[] OwnerPointer = [0xc0, 12];
    private static readonly byte[] TxtData = [3, (byte)'o', (byte)'n', (byte)'e', 3, (byte)'t', (byte)'w', (byte)'o'];

    private static byte[] Reply(byte[] query, byte[] owner, ushort type = 16, ushort rrClass = 1, byte[]? rdata = null)
    {
        rdata ??= TxtData;
        var answer = new byte[query.Length + owner.Length + 10 + rdata.Length];
        query.CopyTo(answer, 0);
        answer[2] = 0x81;
        answer[3] = 0x80;
        answer[7] = 1;
        owner.CopyTo(answer, query.Length);
        var fields = answer.AsSpan(query.Length + owner.Length);
        BinaryPrimitives.WriteUInt16BigEndian(fields, type);
        BinaryPrimitives.WriteUInt16BigEndian(fields[2..], rrClass);
        BinaryPrimitives.WriteUInt16BigEndian(fields[8..], (ushort)rdata.Length);
        rdata.CopyTo(fields[10..]);
        return answer;
    }

    [Theory]
    [InlineData("match", true)]
    [InlineData("unrelated owner", false)]
    [InlineData("different value", false)]
    [InlineData("different class", false)]
    [InlineData("different type", false)]
    [InlineData("nonexistent", false)]
    [InlineData("wrong question", null)]
    [InlineData("wrong id", null)]
    [InlineData("bad text length", null)]
    [InlineData("bad pointer", null)]
    [InlineData("incomplete response", null)]
    [InlineData("server failure", null)]
    public async Task OnlyTheExactTxtAnswerAuthenticates(string variant, bool? expected)
    {
        using var server = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var lookup = new CustomDomainDns([(IPEndPoint)server.Client.LocalEndPoint!]).ContainsAsync("_foxwarm.brand.test", "onetwo", stop.Token);
        var (query, sender) = await ReceiveQuery(server, stop.Token);
        byte[] answer = variant switch
        {
            "unrelated owner" => Reply(query, [0xc0, 21]), // brand.test
            "different type" => Reply(query, OwnerPointer, type: 10),
            "different class" => Reply(query, OwnerPointer, rrClass: 3),
            "different value" => Reply(query, OwnerPointer, rdata: [3, 1, 2, 3]),
            "bad text length" => Reply(query, OwnerPointer, rdata: [3, 1]),
            "bad pointer" => Reply(query, [0xc0, (byte)query.Length]),
            _ => Reply(query, OwnerPointer),
        };
        switch (variant)
        {
            case "wrong id": answer[0] ^= 1; break;
            case "wrong question": answer[14] = (byte)'z'; break;
            case "nonexistent": case "server failure":
                answer = answer[..query.Length];
                answer[3] |= (byte)(variant == "nonexistent" ? 3 : 2);
                answer[7] = 0;
                break;
            case "incomplete response": answer = answer[..^2]; break;
        }
        await server.SendAsync(answer, sender, stop.Token);
        if (expected.HasValue) Assert.Equal(expected.Value, await lookup);
        else await Assert.ThrowsAsync<IOException>(() => lookup);
    }

    [Fact]
    public async Task CallerCancellationStopsAnUnansweredQuery()
    {
        using var server = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var lookup = new CustomDomainDns([(IPEndPoint)server.Client.LocalEndPoint!]).ContainsAsync("_foxwarm.brand.test", "onetwo", stop.Token);
        await ReceiveQuery(server, stop.Token);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => lookup);
    }

    [Fact]
    public async Task TruncatedUdpRetriesOverTcpAtTheSameNameserver()
    {
        using var tcp = new TcpListener(IPAddress.Loopback, 0);
        tcp.Start();
        var endpoint = (IPEndPoint)tcp.LocalEndpoint;
        using var udp = new UdpClient(endpoint);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var lookup = new CustomDomainDns([endpoint]).ContainsAsync("_foxwarm.brand.test", "onetwo", stop.Token);
        var (query, sender) = await ReceiveQuery(udp, stop.Token);
        var truncated = query.ToArray();
        truncated[2] = 0x83;
        await udp.SendAsync(truncated, sender, stop.Token);
        using var stream = (await tcp.AcceptTcpClientAsync(stop.Token)).GetStream();
        var length = new byte[2];
        await stream.ReadExactlyAsync(length, stop.Token);
        var retry = new byte[BinaryPrimitives.ReadUInt16BigEndian(length)];
        await stream.ReadExactlyAsync(retry, stop.Token);
        Assert.Equal(query, retry);
        var answer = Reply(retry, OwnerPointer);
        BinaryPrimitives.WriteUInt16BigEndian(length, (ushort)answer.Length);
        await stream.WriteAsync(length, stop.Token);
        await stream.WriteAsync(answer, stop.Token);
        Assert.True(await lookup);
    }

    private static async Task<(byte[], IPEndPoint)> ReceiveQuery(UdpClient server, CancellationToken ct)
    {
        var result = await server.ReceiveAsync(ct);
        var packet = result.Buffer;
        Assert.Equal((byte)1, packet[2]);
        Assert.Equal((byte)1, packet[5]);
        Assert.Equal("\b_foxwarm\u0005brand\u0004test\0", Encoding.ASCII.GetString(packet.AsSpan(12..^4)));
        Assert.Equal(new byte[] { 0, 16, 0, 1 }, packet[^4..]);
        return (packet, result.RemoteEndPoint);
    }
}
