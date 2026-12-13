namespace Foxwarm.Sessions;

/// <summary>
/// Refusal of new work because the Main server is stopping (Session admission is closed).
/// It stays an <see cref="InvalidOperationException"/> for existing callers; the WebUI HTTP
/// error mapping answers it with a retryable 503.
/// </summary>
internal sealed class HostShuttingDownException()
    : InvalidOperationException("Host is shutting down.");
