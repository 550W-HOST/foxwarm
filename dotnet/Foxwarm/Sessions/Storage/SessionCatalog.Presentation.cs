using System.Globalization;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed class SessionPresentationException(string message, string code, int status = 400)
    : InvalidOperationException(message)
{
    internal string Code { get; } = code;
    internal int Status { get; } = status;
}

internal sealed record PresentationChange(JsonObject Result, string[] ChangedIds);

internal sealed class PresentationCommittedException(PresentationChange change, Exception inner)
    : InvalidOperationException(
        "The presentation change committed, but its notification failed.",
        inner
    )
{
    internal PresentationChange Change { get; } = change;
}

internal sealed partial class SessionCatalog
{
    internal static readonly CompareInfo SidebarCollation = CultureInfo
        .GetCultureInfo("en-US")
        .CompareInfo;

    public Func<JsonObject[], IDisposable>? BeforePresentationMutation { get; set; }

    private PresentationChange CommitPresentation(
        Func<(JsonObject Result, JsonObject[] Rows)> prepare,
        [System.Runtime.CompilerServices.CallerMemberName] string operationName = ""
    )
    {
        PresentationChange result;
        using (WriteGate(operationName))
        {
            EnsureInitialized();
            Execute(db!, "BEGIN IMMEDIATE");
            try
            {
                var operation = prepare();
                using var admission = BeforePresentationMutation?.Invoke(operation.Rows);
                WriteRowsLocked(operation.Rows);
                Commit(operation.Rows.Length > 0);
                result = new(
                    operation.Result,
                    operation.Rows.Select(row => Text(row["id"])!).ToArray()
                );
            }
            catch
            {
                Execute(db!, "ROLLBACK");
                throw;
            }
        }
        if (result.ChangedIds.Length > 0)
            try
            {
                Changed?.Invoke();
            }
            catch (Exception error)
            {
                throw new PresentationCommittedException(result, error);
            }
        return result;
    }

    public PresentationChange SetLastChannel(string id, JsonObject channel) =>
        CommitPresentation(() => SessionCatalogRules.SetLastChannel(this, id, channel));

    public PresentationChange Archive(
        string requested,
        bool archived,
        bool descendants = false,
        bool singleCommand = false
    ) =>
        CommitPresentation(() =>
            SessionCatalogRules.Archive(this, requested, archived, descendants, singleCommand)
        );

    public PresentationChange ArchiveMany(IReadOnlyList<string> requested, bool archived, bool descendants = false) =>
        CommitPresentation(() => SessionCatalogRules.ArchiveMany(this, requested, archived, descendants));

    public int ArchiveDescendantCount(IReadOnlyList<string> requested)
    {
        lock (gate)
        {
            EnsureInitialized();
            return SessionCatalogRules.UnarchivedDescendants(
                this,
                requested.Select(id => Text(SessionCatalogRules.RequiredMain(this, id)["id"])!).ToArray()
            ).Length;
        }
    }

    public PresentationChange Pin(string requested, bool pinned) =>
        CommitPresentation(() => SessionCatalogRules.Pin(this, requested, pinned));

    public PresentationChange SetParent(string requested, string? parent) =>
        CommitPresentation(() => SessionCatalogRules.SetParent(this, requested, parent));

    public PresentationChange Move(string requested, JsonObject body, bool promote = false) =>
        CommitPresentation(() => SessionCatalogRules.Move(this, requested, body, promote));

    IEnumerable<(string Parent, string Id, bool Archived)> ICatalogRowView.ResolvedChildren(string[] parents)
    {
        foreach (var chunk in parents.Chunk(200))
        {
            using var command = Command(
                db!,
                SessionCatalogRules.ChildrenSql($"IN ({Parameters(chunk.Length)})"),
                chunk
            );
            using var reader = command.ExecuteReader();
            while (reader.Read())
                yield return (reader.GetString(0), reader.GetString(1), reader.GetInt64(2) == 1);
        }
    }
}
