using Foxwarm.Sessions;
using Microsoft.Data.Sqlite;

namespace Foxwarm.Proposals;

internal sealed class SqliteProposalDatabase(string root) : ProposalDatabase
{
    private readonly string path = Path.Combine(root, "state", "proposals.sqlite");
    private readonly object gate = new();
    private SqliteConnection? connection;

    private SqliteConnection Open()
    {
        if (connection is not null)
            return connection;
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(path)!);
        connection = new SqliteConnection(
            new SqliteConnectionStringBuilder
            {
                DataSource = path,
                Cache = SqliteCacheMode.Shared,
                Pooling = false,
            }.ToString()
        );
        connection.Open();
        connection.ExecuteNonQuery(
            "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; "
                + "CREATE TABLE IF NOT EXISTS proposals(id TEXT PRIMARY KEY,target_agent TEXT NOT NULL,status TEXT NOT NULL,source TEXT NOT NULL,target_key TEXT NOT NULL,rule_key TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,payload TEXT NOT NULL); "
                + "CREATE INDEX IF NOT EXISTS proposals_agent ON proposals(target_agent,status); "
                + "CREATE TABLE IF NOT EXISTS review_runs(id TEXT PRIMARY KEY,kind TEXT NOT NULL,agent TEXT NOT NULL,session_id TEXT,started_at INTEGER NOT NULL,finished_at INTEGER,status TEXT NOT NULL,detail TEXT,proposals INTEGER NOT NULL DEFAULT 0); "
                + "CREATE INDEX IF NOT EXISTS review_runs_agent ON review_runs(agent,kind,started_at); "
                + "CREATE TABLE IF NOT EXISTS review_watermarks(session_id TEXT PRIMARY KEY,reviewed_through INTEGER NOT NULL,updated_at INTEGER NOT NULL); "
                + "CREATE TABLE IF NOT EXISTS fact_ledger(session_id TEXT NOT NULL,block_id INTEGER NOT NULL,hash TEXT NOT NULL,agent TEXT NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,context TEXT,attributed_to TEXT NOT NULL,created_at INTEGER NOT NULL,state TEXT NOT NULL,state_ref TEXT,updated_at INTEGER NOT NULL,PRIMARY KEY(session_id,block_id,hash)); "
                + "CREATE INDEX IF NOT EXISTS fact_ledger_hash ON fact_ledger(hash);"
        );
        return connection;
    }

    internal override T Run<T>(bool write, Func<ProposalRows, T> body)
    {
        lock (gate)
        {
            var db = Open();
            using var tx = db.BeginTransaction(deferred: !write);
            var rows = new ProposalRows(
                (sql, values) =>
                {
                    var command = db.CreateCommand();
                    command.Transaction = tx;
                    command.CommandText = sql;
                    for (var i = 0; i < values.Length; i++)
                        command.Parameters.AddWithValue("$" + (i + 1), values[i] ?? DBNull.Value);
                    return command;
                }
            );
            var result = body(rows);
            tx.Commit();
            return result;
        }
    }

    public override void Dispose()
    {
        lock (gate)
        {
            connection?.Dispose();
            connection = null;
        }
    }
}
