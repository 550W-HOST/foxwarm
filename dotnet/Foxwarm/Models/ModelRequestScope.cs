using System.Security.Cryptography;
using System.Text;

namespace Foxwarm.Models;

internal enum ModelRequestScope
{
    LowLevel,
    Canonical,
    Btw,
    CompactPlan,
    BackgroundCompactPlan,
    CompactPrewarm,

    // A detached, read-only review loop on a Session snapshot (proposals). Like background
    // planning it uses its own WebSocket connection and may continue native search pauses.
    Review,
}

internal static class ProviderPromptCache
{
    internal static string Resolve(
        string provider,
        string? sessionId,
        string lineage,
        ModelRequestScope scope = ModelRequestScope.LowLevel
    ) =>
        provider == "openai-ws" && !string.IsNullOrEmpty(sessionId)
            ? Convert
                .ToHexString(
                    SHA256.HashData(
                        Encoding.UTF8.GetBytes(
                            scope == ModelRequestScope.Btw ? sessionId + "--btw" : sessionId
                        )
                    )
                )
                .ToLowerInvariant()
            : lineage;
}
