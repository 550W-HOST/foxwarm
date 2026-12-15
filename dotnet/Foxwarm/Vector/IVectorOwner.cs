using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Vector;

internal interface IVectorOwner : IAsyncDisposable
{
    Task StartAsync(CancellationToken token);
    Task WaitForStartupAsync();
    void Schedule(string id, long seq, int tokens, long block);
    JsonObject Status(string id);
    Task<long> ForceAsync(string id, long seq, long block);
    Task<int> IndexFactsAsync(ArchiveBlockRecord block);
    Task<VectorSearchResult> SearchAsync(string query, int limit, VectorSearchOptions? options, CancellationToken cancellationToken = default);
    Task RenameAsync(string oldId, string newId);
    Task ForkAsync(string id);
    Task ResetAsync(string id);
}

internal interface IVectorOwnerFactory
{
    VectorConfiguration CaptureConfiguration(JsonObject? app);
    IVectorOwner OpenVector(VectorConfiguration config, Net.EgressPolicy egress, Func<string, string>? redact);
}
