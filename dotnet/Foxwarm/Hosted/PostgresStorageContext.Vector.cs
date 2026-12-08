using Foxwarm.Hosted.Postgres.Vector;
using Foxwarm.Vector;
using System.Text.Json.Nodes;

namespace Foxwarm.Hosted;

internal sealed partial class PostgresStorageContext : IVectorOwnerFactory
{
    internal PlatformVectorSettings? PlatformVector { get; set; }

    public VectorConfiguration CaptureConfiguration(JsonObject? app) =>
        PlatformVector is { } platform && app?.ContainsKey("vector") != true
            ? platform.Configuration
            : VectorConfiguration.Capture(app, allowLegacyOllama: false);

    public IVectorOwner OpenVector(VectorConfiguration config, Net.EgressPolicy egress, Func<string, string>? redact) =>
        new PgVectorOwner(Database, Archive, config,
            // Only the configuration captured from this deployment gets the private client.
            PlatformVector is { } platform && ReferenceEquals(config, platform.Configuration)
                ? platform.OpenClient(egress) : VectorRuntime.EmbeddingsClient(egress), redact);
}
