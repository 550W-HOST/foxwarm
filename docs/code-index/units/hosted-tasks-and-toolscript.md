# Unit: Hosted Task rows and ToolScript run records

Files: `dotnet/Foxwarm/Hosted/Postgres/Tasks/PgTaskRowStore.cs`, `dotnet/Foxwarm/Hosted/Postgres/ToolScriptRuns/PgToolScriptRunStore.cs`, `dotnet/Foxwarm/Hosted/PostgresStorageContext.Tasks.cs`, `dotnet/Foxwarm/Hosted/PostgresStorageContext.ToolScriptRuns.cs`, `dotnet/Foxwarm/Hosted/Schema/Migrations/0400_tasks.sql`, `dotnet/Foxwarm/Hosted/Schema/Migrations/0401_toolscript_runs.sql`, `dotnet/Foxwarm/Hosted/Schema/Migrations/0403_granted_runs.sql`, `dotnet/Foxwarm/Hosted/Schema/Migrations/1308_toolscript_retention.sql`, `dotnet/Foxwarm.Tests/Storage/PostgresTaskRowStoreTests.cs`, `dotnet/Foxwarm.Tests/ToolScript/PostgresToolScriptRunStoreTests.cs`

## Task rows

`PgTaskRowStore` selects Tasks attached to or owned by the requested Sessions for Simple mode. The shared projection gives attachment precedence, then the newest owned Task. Owner interruption selects open and active Tasks by the canonical owner and its aliases; the shared notification path delivers the failure or Stop to the original creator without changing the Task.

`PgTaskRowStore` implements `ITaskRowStore`; `TaskStore` still owns validation, status and assignment rules, notifications and reminder progress. The Postgres schema keeps the row contract's column names and value types. Tenant-composite references constrain task parents and notes to the current tenant; a tenant-unique legacy-goal reference preserves migration idempotency.

- `Write` takes the tenant's Task advisory transaction lock at the start of a `READ COMMITTED` transaction. The lock excludes writers even across separate store objects and covers the entire callback.
- `Read` uses `REPEATABLE READ READ ONLY`, so an assembled detail or list and its counts see the same snapshot.
- `Direct` gives each row operation its own transaction. Each write takes the same lock; a later statement's failure cannot roll it back.
- Task tool and HTTP transactions await the `TaskStore` semaphore and the tenant transaction slot separately. PostgreSQL uses the same row rules, snapshot isolation and transaction verification as synchronous callers; SQLite executes the transaction directly after entering the store gate. Actor, assignment target and scoped Agent lookups await catalog admission; owner and creator authorization facts come from one admitted Task row. Read-only actions need no authority reminder anchor.
- Lists and lookup tie-breakers use SQLite's byte ordering and explicit null placement. Task pages apply the offset after filtering and ordering; the total counts all matches in that snapshot. The note identity preserves insertion order, independent of the note time.

## ToolScript run records

`PgToolScriptRunStore` implements `IToolScriptRunStore`. Each run keeps one opaque UTF-8 JSON `bytea`; owner, status and update time are extracted for listing. Lists filter by execution owner or grant requester and optional effective status and sort by update time descending, then by run ID in byte order. The run lane stays in process. Reads use the same budget accounting and number materialization as the file backend. Bounded serialization stages the bytes through an ephemeral file so sending a large record does not require another full in-process buffer.

Migration 0403 adds the grant runner, requester, deadline and tenant-led indexes to the same RLS-protected table. The requester is the full identity from the grant, including the context for inbound MCP. Filtering applies the deadline to running and waiting rows before ordering and limiting; the projection uses the same instant. The record holds the grant, invocation and continuation. Policy declarations stay in the tenant authorization document. [Granted skill entries](./skills.md#runnable-skills) come from the runner Agent’s own files.

An earlier owner could continue a granted snapshot as an ordinary runner-owned script. The database uses the file backend’s `grants/` key prefix, outside the public run ID grammar, and leaves `owner` null. Earlier lookups and owner lists therefore cannot return grants; an earlier exporter refuses the slash in the key. Current import, verification and export map these keys to `state/toolscript-runs/grants`. The additive migration has schema floor 1 and leaves tenant reader levels unchanged.

Both stores are built by [the hosted storage context](./hosted-runtime.md#d-hosted-storage-context) and write behind the [tenant epoch fence](./hosted-database.md#d-hosted-write-fence). A ToolScript replacement can verify a lost commit by comparing the saved bytes. Task callbacks verify the PostgreSQL transaction ID, so a lost reply never causes the callback to replay.

Migration 1308 grants tenant-fenced deletes and adds nullable `finished_at` for [run retention](./toolscript-retention.md). `PgToolScriptRunStore.SweepAsync` pages through terminal and expiring grant candidates. It uses the bytea record to recheck the end time under the run lane and backfills retained legacy records during the sweep. A missing or unusable end time is marked with positive infinity to keep the row without reading its payload every hour; `NULL` means unchecked. The migration leaves older readers and import/export record formats unchanged.

[Listening runs](./toolscript-receive.md) retain reservations in the parent Session authority and checkpoint acknowledgements in the run record. The same file-mode ordering applies to Postgres. `RuntimeWakeups.NextDueAsync` includes receive deadlines in the tenant hand-back.

## Tests

The Task contract reuses the same action sequence as the SQLite and in-memory stores. It also checks transaction boundaries, ordering and stale-epoch rejections for inserts, updates, notification settlement and note appends. The ToolScript contract checks reopened records, filtered ordering and stale-epoch rejection for both inserting and replacing a run. Backend-neutral runtime tests exercise the Task and ToolScript callers with real Postgres stores; file-stage and old SQLite schema tests stay file-only.
