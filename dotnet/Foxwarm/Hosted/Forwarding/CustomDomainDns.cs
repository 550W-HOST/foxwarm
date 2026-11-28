using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;

namespace Foxwarm.Hosted.Forwarding;

internal interface IDnsTxtResolver
{
    Task<bool> ContainsAsync(string name, string value, CancellationToken token);
}

/// <summary>Queries only the operator's recursive nameservers, with an absolute name and no search suffix.</summary>
internal sealed class CustomDomainDns(IReadOnlyList<IPEndPoint>? servers = null) : IDnsTxtResolver
{
    private static IEnumerable<IPEndPoint> SystemServers()
    {
        foreach (var line in File.ReadLines("/etc/resolv.conf"))
        {
            var parts = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (parts is ["nameserver", var address, ..] && IPAddress.TryParse(address, out var ip))
                yield return new IPEndPoint(ip, 53);
        }
    }

    public async Task<bool> ContainsAsync(string name, string value, CancellationToken token)
    {
        var expected = Encoding.ASCII.GetBytes(value);
        foreach (var server in (servers ?? SystemServers()).Take(3))
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(2));
            var ct = timeout.Token;
            try
            {
                var query = Query(name);
                using var udp = new UdpClient(server.AddressFamily);
                udp.Connect(server);
                await udp.SendAsync(query, ct);
                var response = await udp.ReceiveAsync(ct);
                var result = Answer(response.Buffer, query, expected);
                if (result.HasValue) return result.Value;

                using var tcp = new TcpClient(server.AddressFamily);
                await tcp.ConnectAsync(server.Address, server.Port, ct);
                using var stream = tcp.GetStream();
                var length = new byte[2];
                BinaryPrimitives.WriteUInt16BigEndian(length, (ushort)query.Length);
                await stream.WriteAsync(length, ct);
                await stream.WriteAsync(query, ct);
                await stream.ReadExactlyAsync(length, ct);
                var packet = new byte[BinaryPrimitives.ReadUInt16BigEndian(length)];
                await stream.ReadExactlyAsync(packet, ct);
                return Answer(packet, query, expected) ?? throw Invalid();
            }
            catch (OperationCanceledException) when (!token.IsCancellationRequested) { }
            catch (Exception ex) when (ex is SocketException or IOException) { }
        }
        token.ThrowIfCancellationRequested();
        throw new IOException("No DNS nameserver returned a usable answer.");
    }

    private static byte[] Query(string name)
    {
        // The operator validator supplies an ASCII name <= 253 characters with labels <= 63.
        var packet = new byte[12 + name.Length + 2 + 4];
        RandomNumberGenerator.Fill(packet.AsSpan(0, 2));
        packet[2] = 1; // recursion desired
        packet[5] = 1; // one question
        var pos = 12;
        foreach (var label in name.Split('.'))
        {
            packet[pos++] = checked((byte)label.Length);
            pos += Encoding.ASCII.GetBytes(label, packet.AsSpan(pos));
        }
        packet[^3] = 16; // TXT
        packet[^1] = 1; // IN
        return packet;
    }

    private static IOException Invalid() => new("Invalid DNS response.");

    // Null requests TCP fallback. Ignore authority and additional records; only a TXT RR
    // whose owner is the exact requested name is proof (no CNAME chasing or sibling TXT).
    private static bool? Answer(ReadOnlySpan<byte> packet, ReadOnlySpan<byte> query, ReadOnlySpan<byte> expected)
    {
        if (packet.Length < 12 || !packet[..2].SequenceEqual(query[..2])) throw Invalid();
        var flags = BinaryPrimitives.ReadUInt16BigEndian(packet[2..]);
        if ((flags & 0xf840) != 0x8000 || BinaryPrimitives.ReadUInt16BigEndian(packet[4..]) != 1) throw Invalid();
        var pos = 12;
        var qname = query[12..^4];
        if (!NameMatches(packet, ref pos, qname) || pos + 4 > packet.Length || !packet.Slice(pos, 4).SequenceEqual(query[^4..])) throw Invalid();
        pos += 4;
        if ((flags & 0x0200) != 0) return null;
        if ((flags & 15) == 3) return false; // NXDOMAIN
        if ((flags & 15) != 0) throw Invalid();

        var answers = BinaryPrimitives.ReadUInt16BigEndian(packet[6..]);
        var found = false;
        for (var i = 0; i < answers; i++)
        {
            var sameName = NameMatches(packet, ref pos, qname);
            if (pos + 10 > packet.Length) throw Invalid();
            var txt = BinaryPrimitives.ReadUInt32BigEndian(packet[pos..]) == 0x00100001; // TYPE and CLASS
            var length = BinaryPrimitives.ReadUInt16BigEndian(packet[(pos + 8)..]);
            pos += 10;
            if (pos + length > packet.Length) throw Invalid();
            if (txt && sameName && TxtMatches(packet.Slice(pos, length), expected)) found = true;
            pos += length;
        }
        return found;
    }

    private static bool NameMatches(ReadOnlySpan<byte> packet, ref int pos, ReadOnlySpan<byte> expected)
    {
        var cursor = pos;
        var pointerLimit = cursor;
        var jumped = false;
        var matches = true;
        var expanded = 0;
        while (cursor < packet.Length)
        {
            var size = packet[cursor++];
            if ((size & 0xc0) == 0xc0)
            {
                if (cursor == packet.Length) throw Invalid();
                var target = ((size & 63) << 8) | packet[cursor++];
                if (target < 12 || target >= pointerLimit) throw Invalid();
                if (!jumped) pos = cursor;
                jumped = true;
                cursor = pointerLimit = target;
                continue;
            }
            if (size > 63 || cursor + size > packet.Length || expanded + size + 1 > 255) throw Invalid();
            if (matches)
            {
                matches = expanded < expected.Length && expected[expanded] == size
                    && Ascii.EqualsIgnoreCase(packet.Slice(cursor, size), expected.Slice(expanded + 1, size));
            }
            expanded += size + 1;
            cursor += size;
            if (size == 0)
            {
                if (!jumped) pos = cursor;
                return matches && expanded == expected.Length;
            }
        }
        throw Invalid();
    }

    private static bool TxtMatches(ReadOnlySpan<byte> data, ReadOnlySpan<byte> expected)
    {
        var matches = true;
        var offset = 0;
        while (!data.IsEmpty)
        {
            var size = data[0];
            if (data.Length <= size) throw Invalid();
            matches &= offset + size <= expected.Length && data.Slice(1, size).SequenceEqual(expected.Slice(offset, size));
            offset += size;
            data = data[(size + 1)..];
        }
        return matches && offset == expected.Length;
    }
}
