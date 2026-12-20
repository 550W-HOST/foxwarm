using System.Globalization;
using System.Net;
using System.Net.Sockets;

namespace Foxwarm.Nodes;

/// <summary>A TCP socket in LISTEN state that a loopback connection can reach.</summary>
internal sealed record LoopbackListener(int Port, string Family, string Address, long Inode)
{
    internal string? ProcessName { get; init; }
}

/// <summary>
/// The TCP listeners of this network namespace that accept connections on 127.0.0.1, ::1 or
/// all addresses, read from <c>/proc/net/tcp</c> and <c>/proc/net/tcp6</c>. Linux only; other
/// platforms report <see cref="Supported"/> false. A listener bound to another address is left
/// out because a loopback connection can't reach it.
/// </summary>
internal static class LoopbackListeners
{
    private const string Listen = "0A";

    // Inode scans of /proc stop after this many processes, so a crowded host bounds the work.
    private const int MaxProcesses = 4096;

    internal static bool Supported => OperatingSystem.IsLinux();

    /// <summary>Listeners of this namespace, each port and family once, by port.</summary>
    internal static IReadOnlyList<LoopbackListener> Read(bool processNames = true, string procRoot = "/proc")
    {
        if (!Supported)
            throw new PlatformNotSupportedException("Listening ports can be read only on Linux.");
        var found = new List<LoopbackListener>();
        foreach (var (file, v6) in new[] { ("tcp", false), ("tcp6", true) })
        {
            string text;
            try
            {
                text = File.ReadAllText(Path.Combine(procRoot, "net", file));
            }
            catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
            {
                continue;
            }
            found.AddRange(Parse(text, v6));
        }
        var unique = found
            .GroupBy(listener => (listener.Port, listener.Family))
            .Select(group => group.OrderBy(listener => listener.Address == "0.0.0.0" || listener.Address == "::" ? 0 : 1).First())
            .OrderBy(listener => listener.Port)
            .ThenBy(listener => listener.Family, StringComparer.Ordinal)
            .ToList();
        if (!processNames || unique.Count == 0)
            return unique;
        var owners = SocketOwners(procRoot, unique.Select(listener => listener.Inode).ToHashSet());
        return unique
            .Select(listener => owners.TryGetValue(listener.Inode, out var name) ? listener with { ProcessName = name } : listener)
            .ToList();
    }

    /// <summary>Ports on which this process itself listens (reachable over loopback).</summary>
    internal static HashSet<int> OwnPorts(string procRoot = "/proc")
    {
        var ports = new HashSet<int>();
        if (!Supported)
            return ports;
        var own = SocketInodes(Path.Combine(procRoot, "self", "fd"));
        if (own.Count == 0)
            return ports;
        foreach (var listener in Read(processNames: false, procRoot))
            if (own.Contains(listener.Inode))
                ports.Add(listener.Port);
        return ports;
    }

    internal static IEnumerable<LoopbackListener> Parse(string text, bool v6)
    {
        foreach (var line in text.Split('\n').Skip(1))
        {
            var fields = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (fields.Length < 10 || fields[3] != Listen)
                continue;
            var local = fields[1].Split(':');
            if (local.Length != 2
                || !int.TryParse(local[1], NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var port)
                || !long.TryParse(fields[9], NumberStyles.None, CultureInfo.InvariantCulture, out var inode)
                || Address(local[0], v6) is not { } address
                || !Reachable(address))
                continue;
            yield return new LoopbackListener(port, v6 ? "ipv6" : "ipv4", address.ToString(), inode);
        }
    }

    // /proc stores each 32-bit word of the address in host (little-endian) order.
    private static IPAddress? Address(string hex, bool v6)
    {
        if (hex.Length != (v6 ? 32 : 8))
            return null;
        var bytes = new byte[hex.Length / 2];
        for (var word = 0; word < bytes.Length / 4; word++)
        {
            if (!uint.TryParse(hex.AsSpan(word * 8, 8), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out var value))
                return null;
            BitConverter.TryWriteBytes(bytes.AsSpan(word * 4, 4), value);
            if (!BitConverter.IsLittleEndian)
                bytes.AsSpan(word * 4, 4).Reverse();
        }
        return new IPAddress(bytes);
    }

    private static bool Reachable(IPAddress address)
    {
        if (address.IsIPv4MappedToIPv6)
            address = address.MapToIPv4();
        return IPAddress.IsLoopback(address)
            || address.Equals(IPAddress.Any)
            || address.Equals(IPAddress.IPv6Any);
    }

    private static HashSet<long> SocketInodes(string fdDirectory)
    {
        var inodes = new HashSet<long>();
        IEnumerable<string> entries;
        try
        {
            entries = Directory.EnumerateFiles(fdDirectory);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return inodes;
        }
        try
        {
            foreach (var entry in entries)
            {
                string? target;
                try
                {
                    target = new FileInfo(entry).LinkTarget;
                }
                catch (Exception error) when (error is IOException or UnauthorizedAccessException)
                {
                    continue;
                }
                if (target is not null
                    && target.StartsWith("socket:[", StringComparison.Ordinal)
                    && target.EndsWith(']')
                    && long.TryParse(target.AsSpan(8, target.Length - 9), NumberStyles.None, CultureInfo.InvariantCulture, out var inode))
                    inodes.Add(inode);
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // A process can exit while its descriptors are listed.
        }
        return inodes;
    }

    // The process name of each wanted socket, where its owner's descriptors are readable
    // (normally the processes of this user).
    private static Dictionary<long, string> SocketOwners(string procRoot, HashSet<long> wanted)
    {
        var owners = new Dictionary<long, string>();
        IEnumerable<string> processes;
        try
        {
            processes = Directory.EnumerateDirectories(procRoot)
                .Where(path => Path.GetFileName(path).All(char.IsAsciiDigit))
                .Take(MaxProcesses)
                .ToList();
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            return owners;
        }
        foreach (var process in processes)
        {
            if (owners.Count == wanted.Count)
                break;
            var inodes = SocketInodes(Path.Combine(process, "fd"));
            if (!inodes.Overlaps(wanted))
                continue;
            string name;
            try
            {
                name = File.ReadAllText(Path.Combine(process, "comm")).Trim();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                continue;
            }
            foreach (var inode in inodes)
                if (wanted.Contains(inode))
                    owners.TryAdd(inode, name);
        }
        return owners;
    }

    /// <summary>Connects to a loopback port: IPv4 first, then IPv6.</summary>
    internal static async Task<Socket> ConnectAsync(int port, TimeSpan timeout, CancellationToken token)
    {
        SocketException? last = null;
        foreach (var address in new[] { IPAddress.Loopback, IPAddress.IPv6Loopback })
        {
            var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
            deadline.CancelAfter(timeout);
            try
            {
                await socket.ConnectAsync(new IPEndPoint(address, port), deadline.Token).ConfigureAwait(false);
                return socket;
            }
            catch (SocketException error)
            {
                last = error;
                socket.Dispose();
            }
            catch (OperationCanceledException) when (!token.IsCancellationRequested)
            {
                last = new SocketException((int)SocketError.TimedOut);
                socket.Dispose();
            }
            catch
            {
                socket.Dispose();
                throw;
            }
        }
        throw last!;
    }
}
