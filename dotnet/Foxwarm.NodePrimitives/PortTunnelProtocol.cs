namespace Foxwarm.Nodes;

/// <summary>
/// Shared limits of the <c>port-tunnel</c> v1 Node service. Main and the Node both enforce
/// them: a data frame carries at most <see cref="Chunk"/> bytes before base64 encoding, and a
/// sender may have at most <see cref="Window"/> bytes of a stream unacknowledged in one
/// direction, so neither side buffers more than the window per stream.
/// </summary>
internal static class PortTunnelProtocol
{
    internal const string Service = "port-tunnel";
    internal const int Version = 1;
    internal const int Chunk = 64 * 1024;
    internal const int Window = 256 * 1024;

    /// <summary>Open streams per Main connection on the Node.</summary>
    internal const int MaxStreams = 64;

    /// <summary>The Node's own upper bound on an idle stream; Main normally closes it sooner.</summary>
    internal static readonly TimeSpan NodeIdle = TimeSpan.FromMinutes(30);

    internal static bool ValidStreamId(string? id) =>
        id is { Length: > 0 and <= 64 } && id.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_');
}
