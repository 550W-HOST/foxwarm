using System.Text.Json.Nodes;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Schema;
using Npgsql;
using Xunit;

namespace Foxwarm.Tests.Hosted;

// Cluster tables of P2 (migration 0003): who may write them, the slug and state rules, and the
// lease-checked wake-up functions the runtime role writes its own row through.
[Trait("Backend", "postgres")]
public sealed class ClusterSchemaTests
{
    private static async Task<PostgresException> RefusedAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        return await Assert.ThrowsAsync<PostgresException>(() => command.ExecuteNonQueryAsync());
    }

    private static async Task<object?> RunAsync(string connectionString, string sql)
    {
        await using var connection = new NpgsqlConnection(connectionString);
        await connection.OpenAsync();
        await using var command = new NpgsqlCommand(sql, connection);
        return await command.ExecuteScalarAsync();
    }

    [Fact]
    public async Task PlatformSpendIsScopedFencedAndIdempotentAcrossPeriods()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await db.TenantIdAsync();
        var epoch = await db.TakeLeaseAsync(id);
        await RunAsync(db.OperatorConnectionString, "INSERT INTO tenants(name) VALUES('sibling')");
        var app = db.AppConnectionString;
        var bind = $"SELECT set_config('foxwarm.tenant','{id}',true),set_config('foxwarm.epoch','{epoch}',true);";
        string Add(string offset, decimal cost, Guid batch) => bind +
            $"SELECT foxwarm_add_platform_spend(created_at+interval '{offset}',{cost.ToString(System.Globalization.CultureInfo.InvariantCulture)},'{batch}') FROM tenants WHERE tenant_id={id}";
        const string projection = "SELECT spent_usd FROM tenant_platform_spend WHERE tenant_id=";
        var first = Add("0 hours", .25m, Guid.NewGuid());
        await RunAsync(app, first);
        await RunAsync(app, first);
        Assert.Equal(.25m, await RunAsync(db.OperatorConnectionString, projection + id));
        Assert.Equal(1L, await RunAsync(app, $"SET foxwarm.tenant='{id}'; SELECT count(*) FROM foxwarm_platform_spend()"));
        Assert.Equal("42501", (await RefusedAsync(app, projection + id)).SqlState);
        Assert.Equal("42501", (await RefusedAsync(app, "UPDATE tenant_platform_spend SET spent_usd=0")).SqlState);
        await RunAsync(app, Add("168 hours", .125m, Guid.NewGuid()));
        await RunAsync(app, first);
        Assert.Equal(.125m, await RunAsync(db.OperatorConnectionString, projection + id));
        await db.TakeLeaseAsync(id, "successor");
        Assert.Equal("FW001", (await RefusedAsync(app, first)).SqlState);
    }

    [Fact]
    public async Task TheRuntimeRoleOnlyReadsClusterTablesAndTheOperatorRoleWritesThem()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        var app = database.AppConnectionString;
        var tenant = await database.TenantIdAsync();
        foreach (var sql in new[]
        {
            "INSERT INTO tenants (name) VALUES ('intruder')",
            "UPDATE tenants SET state = 'suspended'",
            "UPDATE tenants SET settings = '{\"journal\": false}'",
            "DELETE FROM tenants",
            $"INSERT INTO tenant_hostnames (hostname, tenant_id, kind) VALUES ('evil.test', {tenant}, 'custom')",
            "UPDATE tenant_hostnames SET tenant_id = 0",
            "DELETE FROM tenant_hostnames",
            $"INSERT INTO tenant_wakeups (tenant_id, due_at) VALUES ({tenant}, now())",
            $"INSERT INTO provider_grants (tenant_id, provider_id) VALUES ({tenant}, 'p')",
            "INSERT INTO operator_documents (scope, name, text) VALUES ('global', 'ceiling', '')",
            "SELECT count(*) FROM operator_credentials",
        })
            Assert.Equal("42501", (await RefusedAsync(app, sql)).SqlState);
        Assert.Equal(0L, await RunAsync(app, "SELECT count(*) FROM tenant_hostnames"));

        var operatorRole = database.OperatorConnectionString;
        var created = (int)(await RunAsync(operatorRole, "INSERT INTO tenants (name) VALUES ('beta') RETURNING tenant_id"))!;
        await RunAsync(operatorRole, $"INSERT INTO tenant_leases (tenant_id) VALUES ({created})");
        await RunAsync(operatorRole, $"INSERT INTO tenant_hostnames (hostname, tenant_id, kind) VALUES ('beta.example.test', {created}, 'primary')");
        await RunAsync(operatorRole, $"UPDATE tenants SET state = 'suspended', limits = '{{\"sessions\": 10}}' WHERE tenant_id = {created}");
        Assert.Equal("42501", (await RefusedAsync(operatorRole, "INSERT INTO operator_credentials (id, hash) VALUES ('op1', 'h')")).SqlState);
        Assert.Equal(1L, await RunAsync(app, "SELECT count(*) FROM tenant_hostnames"));
        // The operator role reaches no tenant data directly.
        Assert.Equal(
            "42501",
            (await RefusedAsync(
                operatorRole,
                $"SELECT set_config('foxwarm.tenant', '{tenant}', false); SELECT count(*) FROM state_documents"
            )).SqlState
        );
    }

    [Fact]
    public async Task AppCanUpdateOnlyLeaseLifecycleColumnsDirectly()
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var writable = (string[])(await database.ScalarAsync("""
            SELECT array_agg(attname::text ORDER BY attname)
            FROM pg_attribute CROSS JOIN schema_info WHERE attrelid='tenant_leases'::regclass
              AND attnum>0 AND NOT attisdropped AND has_column_privilege(app_role, attrelid, attnum, 'UPDATE')
            """))!;
        Assert.Equal(["acquired_at", "draining_since", "epoch", "expires_at", "owner_replica", "requested_action", "state"], writable);
        foreach (var column in new[] { "requires_crypto_reader", "dek_due_at", "min_reader_version" })
        {
            var denied = await RefusedAsync(database.AppConnectionString, $"UPDATE tenant_leases SET {column}={column} WHERE false");
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, denied.SqlState);
        }
    }

    [Fact]
    public async Task ProviderNamespaceRegistrationAndRetirementHaveSeparateDatabaseRights()
    {
        await using var database = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var id = await database.TenantIdAsync();
        var epoch = await database.TakeLeaseAsync(id);
        var app = database.AppConnectionString;
        var op = database.OperatorConnectionString;
        var insert = $"INSERT INTO operator_provider_namespaces(tenant_id,provider_id,resource_namespace) VALUES ({id},'pool','store')";
        const string read = "SELECT tenant_id FROM operator_provider_namespaces";
        const string recordRetry = "UPDATE operator_provider_namespaces SET last_problem='pending', retry_after=now()";
        const string retire = "DELETE FROM operator_provider_namespaces";
        foreach (var sql in new[] { read, insert, recordRetry, retire })
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, (await RefusedAsync(app, sql)).SqlState);

        // The helper takes the tenant from the transaction, not from the caller's arguments.
        // Call it under the runtime role without TenantDb's preflight to exercise its own fence.
        var register = $"SELECT set_config('foxwarm.tenant','{id}',true),set_config('foxwarm.epoch','{epoch}',true); "
            + "SELECT foxwarm_register_provider_namespace('pool','store')";
        await RunAsync(app, register);
        Assert.Equal(id, await RunAsync(op, read));
        await database.TakeLeaseAsync(id, "successor");
        Assert.Equal("FW001", (await RefusedAsync(app, register)).SqlState);

        // An operator can record a retry or retire this obligation, not create one or
        // redirect it. These are column-level UPDATE grants, which table privilege lint omits.
        foreach (var sql in new[] { insert, "UPDATE operator_provider_namespaces SET resource_namespace='different'" })
            Assert.Equal(PostgresErrorCodes.InsufficientPrivilege, (await RefusedAsync(op, sql)).SqlState);
        Assert.Equal("pending", await RunAsync(op, recordRetry + " RETURNING last_problem"));
        Assert.Equal(id, await RunAsync(op, retire + " RETURNING tenant_id"));
        Assert.Null(await RunAsync(op, read));
    }

    [Fact]
    public async Task SlugsAreImmutableDnsLabelsAndHostnamesHaveOnePrimary()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        var owner = database.OwnerConnectionString;
        Assert.Equal("FW002", (await RefusedAsync(owner, "UPDATE tenants SET name = 'renamed'")).SqlState);
        Assert.Equal("23514", (await RefusedAsync(owner, "INSERT INTO tenants (name) VALUES ('Not_A_Label')")).SqlState);
        await RunAsync(owner, "UPDATE tenants SET state = 'deleting'");
        var tenant = await database.TenantIdAsync();
        Assert.Equal(
            "23514",
            (await RefusedAsync(owner, $"INSERT INTO tenant_hostnames VALUES ('Upper.test', {tenant}, 'primary')")).SqlState
        );
        await RunAsync(owner, $"INSERT INTO tenant_hostnames VALUES ('a.test', {tenant}, 'primary')");
        Assert.Equal(
            "23505",
            (await RefusedAsync(owner, $"INSERT INTO tenant_hostnames VALUES ('b.test', {tenant}, 'primary')")).SqlState
        );
        await RunAsync(owner, $"INSERT INTO tenant_hostnames VALUES ('b.test', {tenant}, 'custom')");
    }

    [Fact]
    public async Task HostnameAndTenantChangesSignalTheReplicas()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        await using var listener = new NpgsqlConnection(database.AppConnectionString);
        await listener.OpenAsync();
        var received = new List<string>();
        listener.Notification += (_, args) => received.Add(args.Channel);
        await using (var listen = new NpgsqlCommand("LISTEN foxwarm_tenants; LISTEN foxwarm_operator", listener))
            await listen.ExecuteNonQueryAsync();
        var tenant = await database.TenantIdAsync();
        await RunAsync(database.OperatorConnectionString, $"INSERT INTO tenant_hostnames VALUES ('a.test', {tenant}, 'primary')");
        await RunAsync(database.OperatorConnectionString, "INSERT INTO operator_documents (scope, name, text) VALUES ('global', 'ceiling', '')");
        while (received.Count < 2)
            Assert.True(await listener.WaitAsync(TimeSpan.FromSeconds(5)), "no notification");
        Assert.Equal(["foxwarm_tenants", "foxwarm_operator"], received);
    }

    [Fact]
    public async Task TheWakeupRowIsWrittenOnlyUnderTheCurrentLeaseAndKeptThroughActivation()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        var app = database.OpenApp();
        var lease = new TenantLease(app, PostgresServer.Tenant, 2);
        var tenant = await database.TenantIdAsync();
        // Without the lease the function refuses.
        var refused = await RefusedAsync(
            database.AppConnectionString,
            $"SELECT set_config('foxwarm.tenant', '{tenant}', false), set_config('foxwarm.epoch', '0', false);"
                + " SELECT foxwarm_set_wakeup(now(), NULL)"
        );
        Assert.Equal("FW001", refused.SqlState);

        var occurrence = new JsonObject { ["timer"] = "daily", ["generation"] = 3, ["at"] = "2026-11-28T09:00:00Z" };
        var due = new DateTimeOffset(2026, 11, 28, 8, 58, 0, TimeSpan.Zero);
        await database.RegisterBootsAsync("r1/0001");
        var first = (await Acquire(lease))!;
        Assert.True(await lease.ReleaseWithWakeupAsync(first, new WakeupDue(due, occurrence), default));
        Assert.Equal("released", await database.ScalarAsync("SELECT state FROM tenant_leases"));
        var row = (await lease.ReadWakeupAsync(tenant, default))!;
        Assert.Equal(due, row.DueAt);
        Assert.True(JsonNode.DeepEquals(occurrence, row.Occurrence));

        // A stale grant writes nothing.
        Assert.False(await lease.ReleaseWithWakeupAsync(first, null, default));
        Assert.NotNull(await lease.ReadWakeupAsync(tenant, default));

        // Activation keeps the row; a failed start backs off and keeps its due occurrence.
        var second = (await Acquire(lease))!;
        Assert.NotNull(await lease.ReadWakeupAsync(tenant, default));
        Assert.True(await lease.ReleaseAfterFailedStartAsync(second, TimeSpan.FromMinutes(1), create: false, default));
        row = (await lease.ReadWakeupAsync(tenant, default))!;
        Assert.Equal(due, row.DueAt);
        Assert.True(JsonNode.DeepEquals(occurrence, row.Occurrence));
        Assert.Equal(1, row.Attempts);
        Assert.InRange(row.NextAttemptAt!.Value, DateTimeOffset.UtcNow.AddSeconds(30), DateTimeOffset.UtcNow.AddSeconds(90));
        Assert.Equal("released", await database.ScalarAsync("SELECT state FROM tenant_leases"));

        // A release with nothing due removes the row; a failed start without one creates it on request.
        var third = (await Acquire(lease))!;
        Assert.True(await lease.ReleaseWithWakeupAsync(third, null, default));
        Assert.Null(await lease.ReadWakeupAsync(tenant, default));
        var fourth = (await Acquire(lease))!;
        Assert.True(await lease.ReleaseAfterFailedStartAsync(fourth, TimeSpan.FromSeconds(5), create: false, default));
        Assert.Null(await lease.ReadWakeupAsync(tenant, default));
        var fifth = (await Acquire(lease))!;
        Assert.True(await lease.ReleaseAfterFailedStartAsync(fifth, TimeSpan.FromSeconds(5), create: true, default));
        Assert.Equal(1, (await lease.ReadWakeupAsync(tenant, default))!.Attempts);
    }

    private static Task<LeaseGrant?> Acquire(TenantLease lease) =>
        lease.TryAcquireAsync("r1/0001", TimeSpan.FromSeconds(30), TimeSpan.FromSeconds(5), default);

    [Fact]
    public async Task TheLintReportsClusterTablesWithRowSecurityOrRuntimeWrites()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        await database.ExecuteOwnerAsync(
            $"GRANT INSERT ON tenant_hostnames TO {PostgresServer.AppRole};"
                + $" GRANT SELECT ON operator_credentials TO {PostgresServer.AppRole};"
                + " ALTER TABLE provider_grants ENABLE ROW LEVEL SECURITY"
        );
        var problems = await SchemaLint.ProblemsAsync(database.OwnerConnectionString);
        Assert.Contains("tenant_hostnames: the runtime role has INSERT", problems);
        Assert.Contains("operator_credentials: the runtime role has SELECT", problems);
        Assert.Contains("provider_grants: cluster tables have no row-level security", problems);
    }

    [Fact]
    public async Task AccountsRoleAndTenantLeaseSeparateSignInFromTenantAdministration()
    {
        await using var db = await (await PostgresServer.SharedAsync()).CreateDatabaseAsync();
        var service = db.AccountsConnectionString;
        Assert.Equal(PostgresServer.AccountsRole, await RunAsync(service, "SELECT accounts_role FROM schema_info"));
        await RunAsync(service, "SELECT tenant_id,name,state FROM tenants");
        foreach (var sql in new[] { "SELECT settings FROM tenants", "SELECT * FROM operator_credentials", "SELECT * FROM tenant_login_tokens",
            "SELECT * FROM tenant_member_scopes", "SELECT * FROM foxwarm_member_access(gen_random_uuid())",
            "SELECT * FROM tenant_auth", "SELECT * FROM config_documents", "UPDATE account_applications SET state='approved'",
            "INSERT INTO tenant_members DEFAULT VALUES", "SELECT foxwarm_members()" })
            Assert.Equal("42501", (await RefusedAsync(service, "SET foxwarm.tenant='1'; " + sql)).SqlState);
        foreach (var name in new[] { "account_sessions", "account_signin_grants", "account_oauth_flows" })
            Assert.Equal("42501", (await RefusedAsync(db.OperatorConnectionString, "SELECT * FROM " + name)).SqlState);
        foreach (var sql in new[] { "SELECT * FROM accounts", "SELECT * FROM tenant_members", "SELECT * FROM account_signin_grants", "SELECT foxwarm_account_info(gen_random_uuid())" })
            Assert.Equal("42501", (await RefusedAsync(db.AppConnectionString, sql)).SqlState);
        var tenant = await db.TenantIdAsync();
        var epoch = await db.TakeLeaseAsync(tenant);
        var bind = $"SET foxwarm.tenant='{tenant}'; SET foxwarm.epoch='{epoch}'; ";
        await RunAsync(db.AppConnectionString, bind + "SELECT foxwarm_members()");
        await db.TakeLeaseAsync(tenant, "successor");
        foreach (var fn in new[] { "members()", "redeem_signin('x','x')", "invite_member('github','test',NULL)",
            "cancel_invite(gen_random_uuid())", "remove_member(gen_random_uuid())", "member_role(gen_random_uuid())" })
            Assert.Equal("FW001", (await RefusedAsync(db.AppConnectionString, bind + "SELECT foxwarm_" + fn)).SqlState);
        await Assert.ThrowsAsync<SchemaIncompatibleException>(() => SchemaMigrator.MigrateAsync(db.OpenOwner(), PostgresServer.AppRole, PostgresServer.OperatorRole, PostgresServer.AppRole));
        await Assert.ThrowsAsync<SchemaIncompatibleException>(() => SchemaMigrator.MigrateAsync(db.OpenOwner(), PostgresServer.AppRole, PostgresServer.OperatorRole, PostgresServer.OwnerRole));
        await db.ExecuteOwnerAsync($"GRANT SELECT ON tenant_auth TO {PostgresServer.AccountsRole}");
        Assert.Contains("tenant_auth: unexpected accounts role privileges", await SchemaLint.ProblemsAsync(db.OwnerConnectionString));
    }

    [Fact]
    public async Task MigrateRecordsTheOperatorRoleOnceAndRefusesAnother()
    {
        var server = await PostgresServer.SharedAsync();
        await using var database = await server.CreateDatabaseAsync();
        var same = await Assert.ThrowsAsync<SchemaIncompatibleException>(() =>
            SchemaMigrator.MigrateAsync(database.OpenOwner(), PostgresServer.AppRole, PostgresServer.AppRole, PostgresServer.AccountsRole)
        );
        Assert.Contains("different", same.Message);
        var other = await Assert.ThrowsAsync<SchemaIncompatibleException>(() =>
            SchemaMigrator.MigrateAsync(database.OpenOwner(), PostgresServer.AppRole, PostgresServer.OwnerRole, PostgresServer.AccountsRole)
        );
        Assert.Contains(PostgresServer.OperatorRole, other.Message);
        // A database from before each additional role records it at its next migration.
        await database.ExecuteOwnerAsync("UPDATE schema_info SET operator_role = NULL, accounts_role = NULL");
        await SchemaMigrator.MigrateAsync(database.OpenOwner(), PostgresServer.AppRole, PostgresServer.OperatorRole, PostgresServer.AccountsRole);
        Assert.Equal(PostgresServer.OperatorRole, await database.ScalarAsync("SELECT operator_role FROM schema_info"));
        Assert.Equal(PostgresServer.AccountsRole, await database.ScalarAsync("SELECT accounts_role FROM schema_info"));
    }
}
