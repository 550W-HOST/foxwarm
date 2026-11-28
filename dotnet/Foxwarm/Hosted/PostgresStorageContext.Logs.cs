using Foxwarm.Channels.WebUi;
using Foxwarm.Hosted.Postgres.Logs;

namespace Foxwarm.Hosted;

internal sealed partial class PostgresStorageContext : ITenantLogStorage
{
    private readonly PgTenantLogs logs;
    WebUiLogs ITenantLogStorage.LogView => logs;
    void ITenantLogStorage.RecordLog(DateTimeOffset time, string line) => logs.Record(time, line);
}
