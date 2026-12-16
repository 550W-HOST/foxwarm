namespace Foxwarm.Transfer;

internal sealed partial class FileTransferSource
{
    private IEnumerable<IPortableRecord> Tasks(TransferIdentity identity)
    {
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in TaskRows())
        {
            if (
                identity.Resolve(row.CreatedBySessionId) == null
                && identity.Resolve(row.OwnerSessionId) == null
            )
                continue;
            if (
                TransferSelection.IncludeTask(
                    row,
                    Notes(row.Id).Select(n => n.SessionId),
                    identity,
                    report
                )
            )
            {
                ids.Add(row.Id);
                if (ids.Count > PortableBounds.Records)
                    throw new InvalidDataException("Too many Agent Tasks.");
            }
        }
        if (ids.Count == 0)
            yield break;
        foreach (var row in TaskRows())
            if (ids.Contains(row.Id))
                yield return TransferSelection.DetachParent(row, ids, report);
        foreach (var id in ids.Order(StringComparer.Ordinal))
        foreach (var row in Notes(id))
            yield return row;
    }

    private IEnumerable<PortableTask> TaskRows()
    {
        var after = "";
        while (true)
        {
            var page = Query(
                Store.Tasks,
                """
                SELECT id,title,description,status,"parentTaskId","createdByKind","createdBySessionId","ownerSessionId","attachedSessionId",result,"createdAt","updatedAt","completedAt","cancelledAt"
                FROM tasks WHERE id>$1 ORDER BY id LIMIT 128
                """,
                r => new PortableTask(
                    r.GetString(0),
                    r.GetString(1),
                    Text(r, 2),
                    r.GetString(3),
                    Text(r, 4),
                    r.GetString(5),
                    Text(r, 6),
                    Text(r, 7),
                    Text(r, 8),
                    Text(r, 9),
                    r.GetInt64(10),
                    r.GetInt64(11),
                    Time(r, 12),
                    Time(r, 13)
                ),
                after
            );
            if (page.Count == 0)
                yield break;
            foreach (var row in page)
                yield return row;
            after = page[^1].Id;
        }
    }

    private IEnumerable<PortableNote> Notes(string taskId)
    {
        long after = 0;
        int index = 0;
        while (true)
        {
            var page = Query(
                Store.Tasks,
                """
                SELECT id,"authorKind","sessionId",text,"createdAt" FROM task_notes WHERE "taskId"=$1 AND id>$2 ORDER BY id LIMIT 128
                """,
                r =>
                    (
                        id: r.GetInt64(0),
                        note: new PortableNote(
                            taskId,
                            index++,
                            r.GetString(1),
                            Text(r, 2),
                            r.GetString(3),
                            r.GetInt64(4)
                        )
                    ),
                taskId,
                after
            );
            if (page.Count == 0)
                yield break;
            foreach (var row in page)
                yield return row.note;
            after = page[^1].id;
        }
    }
}
