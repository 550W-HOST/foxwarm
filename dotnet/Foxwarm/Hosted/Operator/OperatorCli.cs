using System.Net.Http.Headers;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Hosted.Lease;
using Foxwarm.Hosted.Postgres;
using Foxwarm.Hosted.Schema;
using Foxwarm.Net;

namespace Foxwarm.Hosted.Operator;

internal static class OperatorCli
{
    internal const string Usage = """
        Usage: foxwarm operator serve
               foxwarm operator token create
               foxwarm operator --url ORIGIN --token-file FILE COMMAND
        Commands:
          tenants | placement | deletions
          applications list [pending|approved|rejected] | applications approve ID | applications reject ID
          tenant create SLUG PROFILE HOSTNAME | tenant get SLUG | tenant rotate SLUG | tenant set SLUG JSON-FILE
          tenant rotate-dek SLUG | tenant suspend SLUG | tenant resume SLUG | tenant delete SLUG
          tenant collect-blobs SLUG [--mark-only]
          replica drain BOOT | tenant move SLUG TENANT-ID BOOT EPOCH | tenant release SLUG TENANT-ID BOOT EPOCH
          domains list SLUG | domains add SLUG HOSTNAME | domains verify SLUG HOSTNAME | domains remove SLUG HOSTNAME
          grants list SLUG | grants set SLUG PROVIDER QUOTAS-FILE | grants remove SLUG PROVIDER
          ceiling get PROFILE | ceiling set PROFILE JSON-FILE
        """;

    internal static async Task<int> RunAsync(string[] args, TextWriter output, TextWriter error, CancellationToken token = default)
    {
        try
        {
            if (args is ["operator", "serve"])
            {
                await OperatorServer.ServeAsync(HostedBootstrap.FromEnvironment(), token);
                return 0;
            }
            if (args is ["operator", "token", "create"])
            {
                var settings = HostedBootstrap.FromEnvironment();
                await using var owner = new PgDatabase(settings.MigrateDatabaseUrl ?? throw new HostedBootstrapException("Set FOXWARM_MIGRATE_DATABASE_URL or FOXWARM_MIGRATE_DATABASE_URL_FILE."), "foxwarm-operator-token");
                await SchemaMigrator.RequireCompatibleAsync(owner, token: token);
                await output.WriteLineAsync(await OperatorStore.IssueAsync(owner, token));
                return 0;
            }
            if (args is not ["operator", "--url", var url, "--token-file", var credential, ..var command])
                throw new ArgumentException(Usage);
            if (!Uri.TryCreate(url, UriKind.Absolute, out var origin) || origin.Scheme is not ("https" or "http")
                || origin.AbsolutePath != "/" || origin.Query.Length > 0 || origin.UserInfo.Length > 0 || origin.Fragment.Length > 0)
                throw new ArgumentException("--url must be the operator's HTTP or HTTPS origin.");
            var (method, path, body) = await RequestAsync(command, token);
            using var client = EgressHttp.Client(EgressPolicy.Unguarded, EgressPurpose.Deployment,
                new EgressHandlerOptions { UseCookies = false, AllowAutoRedirect = false });
            using var request = new HttpRequestMessage(method, new Uri(origin, OperatorServer.Path + path));
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", (await File.ReadAllTextAsync(credential, token)).Trim());
            if (body is not null) request.Content = new StringContent(body, Encoding.UTF8, "application/json");
            using var response = await client.SendAsync(request, token);
            await (response.IsSuccessStatusCode ? output : error).WriteLineAsync(await response.Content.ReadAsStringAsync(token));
            return response.IsSuccessStatusCode ? 0 : 1;
        }
        catch (Exception failure) when (failure is ArgumentException or HostedBootstrapException or SchemaIncompatibleException or IOException or HttpRequestException or Npgsql.NpgsqlException or UnauthorizedAccessException)
        {
            await error.WriteLineAsync(failure is Npgsql.NpgsqlException ? "Operator database operation failed." : failure.Message);
            return failure is ArgumentException ? 2 : failure is HostedBootstrapException or SchemaIncompatibleException ? 78 : 1;
        }
    }

    private static async Task<(HttpMethod, string, string?)> RequestAsync(string[] args, CancellationToken token)
    {
        static string Tenant(string slug) => TenantSlugs.IsValid(slug) ? "/tenants/" + slug : throw new ArgumentException("Tenant slug must be " + TenantSlugs.Rule + ".");
        static string Ceiling(string profile) => profile is "hosted" or "operator" ? "/profiles/" + profile + "/ceiling" : throw new ArgumentException("The profile must be hosted or operator.");
        static string Domain(string name)
        {
            try { return OperatorStore.DomainName(name); }
            catch (OperatorProblem problem) { throw new ArgumentException(problem.Message); }
        }
        return args switch
        {
            ["applications", "list"] => (HttpMethod.Get, "/applications", null),
            ["applications", "list", "pending" or "approved" or "rejected"] => (HttpMethod.Get, "/applications?state=" + args[2], null),
            ["applications", "approve" or "reject", var application] when Guid.TryParseExact(application, "D", out _) =>
                (HttpMethod.Post, "/applications/" + application + "/" + args[1], null),
            ["tenants"] => (HttpMethod.Get, "/tenants", null),
            ["tenant", "get", var slug] => (HttpMethod.Get, Tenant(slug), null),
            ["tenant", "create", var slug, var profile, var hostname] => (HttpMethod.Post, "/tenants", new JsonObject { ["slug"] = slug, ["profile"] = profile, ["primaryHostname"] = hostname }.ToJsonString()),
            ["tenant", "set", var slug, var file] => (HttpMethod.Patch, Tenant(slug), await File.ReadAllTextAsync(file, token)),
            ["tenant", "collect-blobs", var slug] => (HttpMethod.Post, Tenant(slug) + "/collect-blobs", null),
            ["tenant", "collect-blobs", var slug, "--mark-only"] => (HttpMethod.Post, Tenant(slug) + "/collect-blobs?markOnly=true", null),
            ["tenant", "rotate-dek", var slug] => (HttpMethod.Post, Tenant(slug) + "/rotate-dek", null),
            ["tenant", "rotate", var slug] => (HttpMethod.Post, Tenant(slug) + "/rotate", null),
            ["tenant", "suspend", var slug] => (HttpMethod.Post, Tenant(slug) + "/suspend", null),
            ["tenant", "resume", var slug] => (HttpMethod.Post, Tenant(slug) + "/resume", null),
            ["tenant", "delete", var slug] => (HttpMethod.Delete, Tenant(slug), null),
            ["replica", "drain", var boot] => (HttpMethod.Post, "/replicas/drain", new JsonObject { ["boot"] = boot }.ToJsonString()),
            ["tenant", "move" or "release", var slug, var idText, var boot, var epochText] =>
                int.TryParse(idText, System.Globalization.NumberStyles.None, null, out var id) && id > 0
                && long.TryParse(epochText, System.Globalization.NumberStyles.None, null, out var epoch) && epoch > 0
                    ? (HttpMethod.Post, Tenant(slug) + "/" + args[1], new JsonObject { ["tenantId"] = id, ["owner"] = boot, ["epoch"] = epoch }.ToJsonString())
                    : throw new ArgumentException("The tenant ID and epoch must be positive whole numbers."),
            ["deletions"] => (HttpMethod.Get, "/deletions", null),
            ["domains", "list", var slug] => (HttpMethod.Get, Tenant(slug) + "/domains", null),
            ["domains", "add", var slug, var host] => (HttpMethod.Post, Tenant(slug) + "/domains", new JsonObject { ["hostname"] = Domain(host) }.ToJsonString()),
            ["domains", "verify", var slug, var host] => (HttpMethod.Post, Tenant(slug) + "/domains/" + Domain(host) + "/verify", null),
            ["domains", "remove", var slug, var host] => (HttpMethod.Delete, Tenant(slug) + "/domains/" + Domain(host), null),
            ["grants", "list", var slug] => (HttpMethod.Get, Tenant(slug) + "/provider-grants", null),
            ["grants", "set", var slug, var id, var file] => (HttpMethod.Put, Tenant(slug) + "/provider-grants?providerId=" + Uri.EscapeDataString(id), await File.ReadAllTextAsync(file, token)),
            ["grants", "remove", var slug, var id] => (HttpMethod.Delete, Tenant(slug) + "/provider-grants?providerId=" + Uri.EscapeDataString(id), null),
            ["placement"] => (HttpMethod.Get, "/placement", null),
            ["ceiling", "get", var profile] => (HttpMethod.Get, Ceiling(profile), null),
            ["ceiling", "set", var profile, var file] => (HttpMethod.Put, Ceiling(profile), await File.ReadAllTextAsync(file, token)),
            _ => throw new ArgumentException(Usage),
        };
    }
}
